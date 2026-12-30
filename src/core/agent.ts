import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { agentFilesSummary, discoverAgentFiles, selectAgentFiles, type SelectedAgentFiles } from './agentFiles';
import { toPosix } from './paths';
import { CheckpointStore, type RevertReport } from './checkpoints';
import { CompactionCancelled, compactHistory, contextBreakdown, contextBreakdownTotal, estimateMessagesTokens, estimateRequestTokens, estimateTokens } from './compaction';
import { isRetryableProviderError, retryDelayMs } from './providers/errors';
import { buildSystemPromptParts, summarizeDiagnostics } from './prompt';
import type { AgentStage } from './types';
import {
  CONTINUE_AFTER_TRUNCATION,
  CANCELLED_TOOL_RESULT,
  subagentTaskPrompt,
  AUTOMATIC_SUBAGENT_TASK,
  SUBAGENT_SKIPPED_NOTICE,
  SUBAGENT_STARTED_NOTICE,
  subagentFailedMessage,
  subagentIncompleteMessage,
  SUBAGENT_DISABLED,
  SUBAGENT_NO_READ_TOOLS,
  COMPACTION_FAILED_NOTICE,
} from './prompts';
import { createDefaultTools, ToolRegistry } from './tools';
import { walkFiles } from './tools/walk';
import { TaskListStore, type TaskItem } from './taskList';
import { resolveAgentToolPolicy } from './toolPolicy';
import { repairToolMessages } from './transcript';
import {
  DEFAULT_CONFIG,
  type ApprovalDecision,
  type ApprovalRequest,
  type ChatMessage,
  type ChatRequest,
  type CompactionProgress,
  type CompactionTraceEvent,
  type HarnessConfig,
  type HarnessEvent,
  type HarnessHost,
  type ImageAttachment,
  type Provider,
  type ProviderResponse,
  type TaskOutcome,
  type TaskResult,
  type ToolCall,
  type ToolContext,
  type ToolResult,
  type ToolSpec,
  type Usage,
  type WorkspaceContext,
  sortToolSpecs,
} from './types';

/** Extra input for a single task, beyond the prompt text. */
export interface TaskOptions {
  /** Images the user attached to this turn (pasted or dropped into the panel). */
  images?: ImageAttachment[];
  /** Initial prompt text for the first stage (used by runStages). */
  prompt?: string;
}

export interface AgentDeps {
  host: HarnessHost;
  config: HarnessConfig;
  provider: Provider;
  registry?: ToolRegistry;
  /** Replace the tool set entirely (used by tests and embedders). */
  tools?: ToolRegistry;
  checkpoints?: CheckpointStore;
  /**
   * Pin which instruction files are sent: display paths (or absolute paths) of
   * the files the user chose. `undefined`/`null` sends everything discovered.
   */
  agentSelection?: readonly string[] | null;
  /** Internal delegation state: preserve the parent's policy and selected instructions. */
  delegated?: { selected: SelectedAgentFiles; policySpecs: readonly ToolSpec[]; allowed: ReadonlySet<string> };
}

const DELEGATE_TOOL: ToolSpec = {
  name: 'delegate_task',
  description: 'Delegate a focused read-only investigation to a separate agent. Supply only relevant context; the result is an unverified handoff, not the child transcript. The child cannot edit, run commands, use MCP, or delegate further.',
  parameters: { type: 'object', properties: {
    task: { type: 'string', description: 'A focused investigation or review question.' },
    context: { type: 'string', description: 'Relevant background or constraints to pass to the subagent; parent chat history is not included.' },
  }, required: ['task'] },
};
const SUBAGENT_READ_TOOLS = new Set(['list_files', 'read_file', 'search_text', 'get_diagnostics']);

/**
 * Proven prompt frameworks the user can choose when refining a request.
 * Each framework gives the refined prompt a distinct, effective structure
 * (role-based, context-rich, results-first, scenario-based, …) instead of
 * a free-form rewrite. Based on widely used frameworks such as APE, RACE,
 * CARE, RISE, ROSES, SPARK, CREATE, TRACE, ERA and TAG.
 */
export interface PromptFramework {
  id: string;
  name: string;
  /** Short description shown in the framework picker. */
  description: string;
  /** Guidance the refinement model follows to shape the output prompt. */
  structure: string;
}

/** All available frameworks; the first is the default when none is chosen. */
export const PROMPT_FRAMEWORKS: PromptFramework[] = [
  {
    id: 'ape',
    name: 'APE',
    description: 'Action, Purpose, Expectation — Simple 3-step framework for clear instructions',
    structure: 'Structure the refined prompt with: Action (what to do), Purpose (why it matters), Expectation (what success looks like). Keep it short and direct.',
  },
  {
    id: 'tag',
    name: 'TAG',
    description: 'Task, Action, Goal — Goal-focused framework for task completion',
    structure: 'Structure the refined prompt with: Task (what needs doing), Action (concrete steps to take), Goal (the desired outcome).',
  },
  {
    id: 'race',
    name: 'RACE',
    description: 'Role, Action, Context, Expectation — Role-based framework with detailed context',
    structure: 'Structure the refined prompt with: Role (who the agent is / what persona to adopt), Action (the task to perform), Context (relevant background, files, constraints), Expectation (what a good result looks like).',
  },
  {
    id: 'care',
    name: 'CARE',
    description: 'Context, Action, Result, Example — Context-rich framework with practical examples',
    structure: 'Structure the refined prompt with: Context (background and constraints), Action (what to do), Result (expected output), Example (a concrete example of the desired result, if helpful).',
  },
  {
    id: 'rise',
    name: 'RISE',
    description: 'Role, Input, Steps, Expectation — Step-by-step process framework with clear inputs',
    structure: 'Structure the refined prompt with: Role (the agent role), Input (what the agent starts with), Steps (ordered steps to follow), Expectation (what completion means).',
  },
  {
    id: 'era',
    name: 'ERA',
    description: 'Expectation, Role, Action — Results-first framework with clear expectations',
    structure: 'Structure the refined prompt with: Expectation (the desired end result first), Role (who should do the work), Action (the steps to get there).',
  },
  {
    id: 'create',
    name: 'CREATE',
    description: 'Character, Request, Examples, Additions, Type, Expectation — Advanced framework for creative projects',
    structure: 'Structure the refined prompt with: Character (persona), Request (what is being asked), Examples (samples to follow), Additions (extra constraints), Type (output format), Expectation (success criteria).',
  },
  {
    id: 'trace',
    name: 'TRACE',
    description: 'Task, Request, Action, Context, Expectation — Comprehensive framework for complex projects',
    structure: 'Structure the refined prompt with: Task (the overall task), Request (specific ask), Action (steps to take), Context (background and constraints), Expectation (what success looks like).',
  },
  {
    id: 'roses',
    name: 'ROSES',
    description: 'Role, Objective, Situation, Expected Solution, Success criteria — Scenario-based framework for complex situations',
    structure: 'Structure the refined prompt with: Role (persona), Objective (goal), Situation (current state and constraints), Expected Solution (what to produce), Success criteria (how to verify it is correct).',
  },
  {
    id: 'spark',
    name: 'SPARK',
    description: 'Situation, Problem, Action, Result, Keep — Strategic framework for problem-solving',
    structure: 'Structure the refined prompt with: Situation (current state), Problem (what is wrong or missing), Action (what to do about it), Result (desired outcome), Keep (what to preserve or avoid changing).',
  },
];

/** The framework used when the user does not pick one. */
export const DEFAULT_PROMPT_FRAMEWORK = PROMPT_FRAMEWORKS[0];

/** Returns the structure guidance for a framework, or the default when unknown. */
export function frameworkStructure(frameworkId?: string | null): string {
  const framework = PROMPT_FRAMEWORKS.find((f) => f.id === frameworkId);
  return framework ? framework.structure : DEFAULT_PROMPT_FRAMEWORK.structure;
}

/** Include the reserved delegation name for policy parsing, even when disabled. */
export function withDelegationSpec(specs: readonly ToolSpec[]): ToolSpec[] {
  return sortToolSpecs([...specs.filter((spec) => spec.name !== DELEGATE_TOOL.name), DELEGATE_TOOL]);
}

const MAX_THINKING_DISPLAY_CHARS = 12_000;
/**
 * Attempts per model call. Transient failures (429, 5xx, a dropped connection)
 * are retried with backoff instead of ending the task where it stands.
 */
const MAX_PROVIDER_ATTEMPTS = 3;

/**
 * Drives one conversation: builds the prompt, calls the model, executes the
 * tools it asks for (with approval + checkpointing), feeds the results back and
 * repeats until the model finishes or the task is cancelled.
 *
 * History is kept across tasks so a follow-up like "also add a test for that"
 * has context, and so the user can answer a question the agent asked.
 */
export class HarnessSession {
  readonly checkpoints: CheckpointStore;
  private readonly registry: ToolRegistry;
  private history: ChatMessage[] = [];
  /** Original, uncompacted messages; never sent to the model automatically. */
  private originalHistory: ChatMessage[] = [];
  private pendingOriginal?: ChatMessage[];
  private originalHistoryComplete = true;
  /** The current task is normally committed only when it ends. Keep a view of
   * it as well so a restart can recover a partially completed conversation. */
  private pendingMessages?: ChatMessage[];
  private pendingAssistantText = '';
  private subagentSequence = 0;
  private controller?: AbortController;
  private busy = false;
  private cumulativeUsage: Usage = {};
  private inputCalibration = 1;
  private lastSystemPrompt = '';
  /**
   * Stable prompt-cache routing key for this conversation (OpenAI-compatible
   * `prompt_cache_key`). Generated once per session \u2014 identical on every
   * step/task so equivalent requests hit the same provider cache shard \u2014 and
   * regenerated only by `reset()`, which starts a new conversation.
   */
  private promptCacheKey = randomUUID();
  /**
   * Tool-definition order for this conversation, in first-exposed order.
   * New tools are appended at the end (never inserted mid-array) so the
   * serialized definitions stay prefix-stable as the tool set evolves;
   * see `orderToolsForSession`.
   */
  private toolOrder: string[] = [];
  /** Most recently resolved task policy; undefined means the estimate is provisional. */
  private lastAllowedTools?: ToolSpec[];
  /** Per-task in-memory task list, exposed to tools via ToolContext.taskList. */
  private taskList?: TaskListStore;
  /** Task list restored from a saved chat, seeded into the next task's store. */
  private pendingTaskList?: TaskItem[];
  /** How many times the provider rejected context as too large this task (server-side compaction). */
  private serverSideCompactionCount = 0;
  /** Whether the task list has been approved by the user this task run. */
  private taskListApproved = false;
  /** Snapshot of the task list at approval time, used to detect changes across task runs. */
  private taskListApprovedSnapshot: TaskItem[] | undefined = undefined;
  /** Resolver for the pending task-list approval promise. */
  private taskListApprovalResolve?: (decision: 'approve' | 'reject' | 'edit') => void;
  /** Rejector for the pending task-list approval promise (used on timeout/abort). */
  private taskListApprovalReject?: (err: Error) => void;
  /** Timer handle for the task-list approval timeout (cleared on resolve). */
  private taskListApprovalTimer?: ReturnType<typeof setTimeout>;
  /** The onEvent callback active during the current runTask call. */
  private currentOnEvent?: (event: HarnessEvent) => void;

  constructor(private deps: AgentDeps) {
    this.registry = deps.registry ?? deps.tools ?? new ToolRegistry(createDefaultTools());
    this.checkpoints = deps.checkpoints ?? new CheckpointStore(true);
  }

  get toolNames(): string[] {
    return this.registry.names();
  }

  /** Known schemas for resolving policy in the context preview. */
  get toolSpecs(): ToolSpec[] {
    return withDelegationSpec(this.registry.specs());
  }

  get isRunning(): boolean {
    return this.busy;
  }

  get transcript(): readonly ChatMessage[] {
    return this.history;
  }

  get usage(): Usage {
    return { ...this.cumulativeUsage };
  }

  /** A provider-safe snapshot, including the current task if one is running. */
  get conversationSnapshot(): ChatMessage[] {
    const pending = [...(this.pendingMessages ?? [])];
    if (this.pendingMessages && this.pendingAssistantText) {
      pending.push({ role: 'assistant', content: this.pendingAssistantText });
    }
    // Repair the in-flight task separately. Providers may reuse a tool ID in
    // a later task; an unanswered new call must not erase an older, completed
    // call and result with the same ID from the committed history.
    return [...this.history, ...repairToolMessages(pending)];
  }

  /** Original model-visible messages, including in-flight unanswered tool calls. */
  get originalConversationSnapshot(): ChatMessage[] {
    const pending = [...(this.pendingOriginal ?? [])];
    if (this.pendingOriginal && this.pendingAssistantText) pending.push({ role: 'assistant', content: this.pendingAssistantText });
    return [...this.originalHistory, ...pending];
  }

  get isOriginalConversationComplete(): boolean { return this.originalHistoryComplete; }

  /** Restore model history without restoring file checkpoints or live work. */
  restoreConversation(messages: readonly ChatMessage[], usage: Usage = {}, original?: readonly ChatMessage[], complete?: boolean): void {
    if (this.busy) throw new Error('Cannot replace a conversation while a task is running.');
    this.history = repairToolMessages([...messages]);
    this.originalHistory = [...(original ?? messages)];
    // Older archives may already have been compacted or truncated.
    this.originalHistoryComplete = complete ?? (messages.length === 0);
    this.pendingOriginal = undefined;
    this.lastSystemPrompt = '';
    this.lastAllowedTools = undefined;
    this.cumulativeUsage = { ...usage };
  }

  /** Restore task-list items from a saved chat; seeded into the next task's store. */
  restoreTaskList(items: readonly TaskItem[]): void {
    this.pendingTaskList = [...items];
  }

  /** Current task-list items, or empty when no task is running / none stored. */
  get taskListItems(): TaskItem[] {
    return this.taskList ? this.taskList.list() : [];
  }

  /** The underlying task list store, or undefined when none exists. */
  get taskListStore(): import('./taskList').TaskListStore | undefined {
    return this.taskList;
  }

  /** Replace the task list with the given items (used when the session is
   *  recreated, e.g. when the tool registry changes, so task items survive
   *  across session boundaries). */
  replaceTaskList(items: readonly TaskItem[]): void {
    if (!this.taskList) {
      this.taskList = new TaskListStore();
    }
    this.taskList.restore(items);
  }

  /** The active harness configuration. */
  get config(): HarnessConfig {
    return this.deps.config;
  }

  /** Whether the task list has been approved by the user this task run. */
  get taskListApprovedFlag(): boolean {
    return this.taskListApproved;
  }

  /** Set the task list approval state (used when session is recreated). */
  setTaskListApprovedFlag(approved: boolean): void {
    this.taskListApproved = approved;
    if (approved) {
      this.taskListApprovedSnapshot = [...(this.taskList?.list() ?? [])];
    } else {
      this.taskListApprovedSnapshot = undefined;
    }
  }

  updateConfig(config: HarnessConfig): void {
    if (config.model !== this.deps.config.model || config.provider !== this.deps.config.provider || config.baseUrl !== this.deps.config.baseUrl) this.inputCalibration = 1;
    this.deps.config = config;
  }

  /** Swap the model backend (settings changed, or a different key was added). */
  setProvider(provider: Provider): void {
    this.deps.provider = provider;
  }

  /** Pin the instruction files for the next task; `null`/`undefined` means all. */
  setAgentSelection(selection: readonly string[] | null | undefined): void {
    this.deps.agentSelection = selection ?? undefined;
    this.lastAllowedTools = undefined;
  }

  /**
   * Refine a user's initial request into a clear, effective prompt for the
   * coding agent. When useRepoFiles is true, workspace context (open files,
   * folder structure, environment) is included so the refined prompt can
   * reference specific files and project details. When framework is set, the
   * refined prompt follows that framework's structure (APE, RACE, CARE, …).
   * No tools are executed — this only returns refined prompt text.
   */
  async refinePrompt(
    prompt: string,
    useRepoFiles: boolean,
    framework?: string | null,
  ): Promise<string> {
    const provider = this.deps.provider;
    const config = this.deps.config;
    const host = this.deps.host;

    let context = '';
    if (useRepoFiles) {
      const workspace = await host.getWorkspaceContext?.();
      if (workspace) {
        const folders = workspace.folders?.length ? workspace.folders.join(', ') : '(none)';
        const openFiles = workspace.openFiles?.length
          ? workspace.openFiles.map((f) => `${f.path} (${f.languageId})`).join(', ')
          : '(none)';
        const activeFile = workspace.activeFile
          ? `${workspace.activeFile.path} (${workspace.activeFile.languageId})`
          : '(none)';
        const editorName = workspace.editor?.name ?? '(unknown)';
        const editorVersion = workspace.editor?.version ?? '(unknown)';
        context = `
Workspace folders: ${folders}
Active file: ${activeFile}
Open files: ${openFiles}
Editor: ${editorName} ${editorVersion}
Environment: ${Object.entries(workspace.environment ?? {}).map(([k, v]) => `${k}: ${v}`).join(', ') || '(none)'}`;
      }
    }

    const structure = frameworkStructure(framework);
    const systemPrompt = `You are a prompt refinement assistant for a coding agent. Your job is to take the user's initial request and rewrite it into a clear, detailed, effective prompt that a coding agent can execute.

Framework to follow:
${structure}

Guidelines:
- Make the request specific, actionable, and well-structured
- Include expected outputs and success criteria
- Break complex tasks into clear steps
- Preserve the user's intent - do not change what they want done
- Reference specific files mentioned in the workspace context when relevant
- Do NOT execute any tasks, write any code, or call any tools - just refine the prompt text
- Output ONLY the refined prompt, no preamble or explanation`;

    const userMessage = useRepoFiles && context
      ? `Initial request:\n${prompt}\n\nWorkspace context:${context}\n\nPlease refine the initial request into a clear coding task prompt that accounts for the workspace context above.`
      : `Please refine this into a clear coding task prompt:\n\n${prompt}`;

    const response = await provider.chat({
      model: config.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
      tools: [],
    });

    return response.text.trim();
  }

  /** Set the event callback used when `decomposeProject` is called directly
   *  (e.g. from /create_tasks) instead of through `runTask`. Required so the
   *  task-list approval modal can be shown to the user. */
  setOnEvent(onEvent: (event: import('./types').HarnessEvent) => void): void {
    this.currentOnEvent = onEvent;
  }

  /**
   * Emits a task-list approval request and waits for the user to approve,
   * reject, or edit the proposed task list.
   */
  async waitForTaskListApproval(items: TaskItem[], timeoutMs = 300_000): Promise<'approve' | 'reject' | 'edit'> {
    this.currentOnEvent?.({ type: 'task-list-approval', action: 'request', items });
    return new Promise<'approve' | 'reject' | 'edit'>((resolve, reject) => {
      this.taskListApprovalResolve = resolve;
      this.taskListApprovalReject = reject;
      this.taskListApprovalTimer = setTimeout(() => {
        this.taskListApprovalResolve = undefined;
        this.taskListApprovalReject = undefined;
        this.taskListApprovalTimer = undefined;
        reject(new Error('Task list approval timed out.'));
      }, timeoutMs);
    });
  }

  /**
   * Called by the controller when the user responds to a task-list approval
   * request. Resolves the pending promise so runTask can continue.
   */
  respondToTaskListApproval(
    decision: 'approve' | 'reject' | 'edit',
    items?: TaskItem[],
  ): void {
    const resolve = this.taskListApprovalResolve;
    if (!resolve) return;
    this.taskListApprovalResolve = undefined;
    this.taskListApprovalReject = undefined;
    if (this.taskListApprovalTimer) {
      clearTimeout(this.taskListApprovalTimer);
      this.taskListApprovalTimer = undefined;
    }
    if (items) {
      this.taskList = new TaskListStore();
      this.taskList.restore(items);
    }
    resolve(decision);
    this.currentOnEvent?.({
      type: 'task-list-approval',
      action: 'resolved',
      decision,
      items: items ?? this.taskList?.list() ?? [],
    });
  }

  /**
   * Walk the workspace and split source files into context-sized task slices.
   * Each slice becomes a task_list item the model works through in order.
   * Files are grouped so each slice's estimated token count stays within the
   * configured context window (reserving room for system prompt, tool schemas,
   * and conversation history).
   */
  async decomposeProject(prompt?: string): Promise<void> {
    if (!prompt || !prompt.trim()) return;

    const host = this.deps.host;
    const root = host.workspaceRoot;
    const contextWindow = this.deps.config.compaction.contextWindowTokens;
    // Reserve 60% of the window for slices; the rest is for system prompt,
    // tool schemas, images, and conversation history.
    const sliceBudget = Math.floor(contextWindow * 0.6);
    if (sliceBudget < 1000) return; // too small to be useful

    const signal = this.controller?.signal;
    if (signal?.aborted) return;

    // Source file extensions considered for decomposition.
    const sourceExts = new Set([
      '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
      '.py', '.go', '.java', '.kt', '.rs', '.rb', '.php', '.cs', '.cpp', '.c', '.h', '.hpp',
      '.swift', '.scala', '.clj', '.hs', '.ml', '.fs', '.vb',
      '.html', '.css', '.scss', '.sass', '.less', '.vue', '.svelte',
      '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
      '.md', '.mdx', '.txt', '.rst',
      '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
      '.sql', '.graphql', '.gql',
      '.dockerfile', '.tf',
    ]);
    const skipNames = new Set([
      'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'poetry.lock',
      'Cargo.lock', 'composer.lock', 'Gemfile.lock', 'Pipfile.lock',
    ]);

    // Collect files relevant to the prompt — no full workspace scan.
    const relevantFiles = new Set<string>();

    // 1. Files explicitly mentioned by path in the prompt (e.g. "src/foo.ts").
    const pathRe = /[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rs|rb|php|cs|cpp|c|h|hpp|swift|scala|clj|hs|ml|fs|vb|html|css|scss|sass|less|vue|svelte|json|yaml|yml|toml|ini|cfg|conf|md|mdx|txt|rst|sh|bash|zsh|fish|ps1|bat|cmd|sql|graphql|gql|tf)\b/gi;
    for (const m of prompt.matchAll(pathRe)) {
      const file = m[0];
      try {
        const abs = path.resolve(root, file);
        const stat = fs.statSync(abs);
        if (stat.isFile()) {
          const ext = path.extname(file.toLowerCase());
          if (sourceExts.has(ext) && !skipNames.has(file.toLowerCase())) {
            relevantFiles.add(file);
          }
        }
      } catch {
        // Mentioned file doesn't exist: skip.
      }
    }

    if (signal?.aborted) return;

    // 2. Files matching prompt keywords via bounded glob matches.
    const stopWords = new Set([
      'the','and','for','with','from','that','this','have','has','had','but','not','you','are','was','were','been','will','would','could','should','may','might','must','can','about','into','over','under','after','before','between','through','during','without','within','what','which','when','where','who','whom','whose','why','how','all','any','each','every','some','such','no','nor','only','own','same','so','than','too','very','just','now','then','here','there','also','even','still','much','more','most','less','least','few','many','several','both','either','neither','another','other','others','please','help','need','want','make','take','get','set','put','run','use','see','look','show','tell','ask','say','call','try','work','way','time','year','day','week','month','project','code','file','files','thing','things','stuff','issue','bug','fix','add','remove','change','update','create','delete','build','test','run','start','stop','restart','deploy','config','settings','setup','install','upgrade','merge','rebase','commit','push','pull','clone','fork','branch','tag','release','version','new','old','first','last','next','previous','current','recent','later','soon','today','tomorrow','yesterday'
    ]);
    const keywords = prompt
      .split(/[^\w]+/)
      .filter((w) => w.length >= 4 && !stopWords.has(w.toLowerCase()))
      .map((w) => w.toLowerCase());

    for (const keyword of keywords) {
      if (signal?.aborted) return;
      const glob = `**/*${keyword}*`;
      try {
        const result = walkFiles({
          root,
          glob,
          maxDepth: 8,
          maxEntries: 30,
          maxFileBytes: 256 * 1024,
          signal,
        });
        for (const entry of result.files) {
          const name = entry.rel.toLowerCase();
          const ext = path.extname(name);
          if (sourceExts.has(ext) && !skipNames.has(name)) {
            relevantFiles.add(entry.rel);
          }
        }
      } catch {
        // Glob walk failed: continue with other keywords.
      }
    }

    if (signal?.aborted) return;
    if (relevantFiles.size === 0) return;

    // Deterministic ordering.
    const files = Array.from(relevantFiles)
      .map((rel) => {
        const abs = path.resolve(root, rel);
        let size = 0;
        try { size = fs.statSync(abs).size; } catch { /* use 0 */ }
        return { rel, abs, isDirectory: false, size };
      })
      .sort((a, b) => a.rel.localeCompare(b.rel));

    // Estimate tokens per file: roughly 1 token per 4 characters of content,
    // plus a fixed overhead for file path and framing.
    const estimateFileTokens = (entry: { size: number }): number => {
      return Math.max(20, Math.ceil(entry.size / 4));
    };

    // Greedily pack files into slices within the slice budget.
    const slices: { files: string[]; tokens: number }[] = [];
    let current: { files: string[]; tokens: number } = { files: [], tokens: 0 };

    for (const entry of files) {
      const fileTokens = estimateFileTokens(entry);
      // If a single file exceeds the budget, give it its own slice.
      if (fileTokens > sliceBudget) {
        if (current.files.length > 0) {
          slices.push(current);
          current = { files: [], tokens: 0 };
        }
        slices.push({ files: [entry.rel], tokens: fileTokens });
        continue;
      }
      if (current.tokens + fileTokens > sliceBudget && current.files.length > 0) {
        slices.push(current);
        current = { files: [], tokens: 0 };
      }
      current.files.push(entry.rel);
      current.tokens += fileTokens;
    }
    if (current.files.length > 0) slices.push(current);

    if (slices.length === 0) return;

    // Ensure the task list store exists (it may not be initialized when
    // decomposeProject is called directly, e.g. via /create_tasks slash command).
    if (!this.taskList) {
      this.taskList = new TaskListStore();
    }

    // Task list approval is one-time per session: adding new slices does not
    // require re-approval once the user has already approved.

    // Create task_list items for each slice.
    for (let i = 0; i < slices.length; i += 1) {
      const slice = slices[i];
      const title = `Slice ${i + 1}/${slices.length}: ${slice.files.length} file(s), ~${slice.tokens.toLocaleString()} tokens`;
      this.taskList.add(title);
    }

    // Emit task list for the panel strip.
    this.currentOnEvent?.({ type: 'task-list', items: this.taskList?.list() ?? [] });

    // Request user approval before starting slice execution.
    const items = this.taskList?.list() ?? [];
    if (items.length > 0) {
      const decision = await this.waitForTaskListApproval(items);
      if (decision === 'reject') {
        this.taskList?.clear();
        this.currentOnEvent?.({ type: 'task-list', items: [] });
        return;
      }
      if (decision === 'edit') {
        // Items were replaced by respondToTaskListApproval; re-emit.
        this.currentOnEvent?.({ type: 'task-list', items: this.taskList?.list() ?? [] });
      }
      this.taskListApproved = true;
      this.taskListApprovedSnapshot = [...(this.taskList?.list() ?? [])];
    }
  }

  /**
   * Use the LLM to decompose a free-form prompt into discrete, actionable
   * task list items. Called by /create_tasks slash command so it analyzes the
   * prompt text (not project files) and creates discrete tasks like "Read
   * requirement.md", "Identify pending items", "Implement pending item X".
   */
  async createTaskListFromPrompt(prompt: string): Promise<void> {
    if (!this.taskList) {
      this.taskList = new TaskListStore();
    }

    const system =
      'You are a task decomposition assistant. Break down the user\'s request ' +
      'into discrete, actionable task items. Each task item should be a single, ' +
      'specific action that can be completed independently. Return a JSON array ' +
      'of objects with "title" and optional "status" fields. Do not include any ' +
      'explanation outside the JSON array.\n\n' +
      'Example output:\n' +
      '[\n' +
      '  {"title": "Read and analyze requirement.md", "status": "pending"},\n' +
      '  {"title": "Identify pending items from requirements", "status": "pending"},\n' +
      '  {"title": "Implement each pending item", "status": "pending"},\n' +
      '  {"title": "Verify implementation against requirements", "status": "pending"}\n' +
      ']\n\n' +
      'User request: ' + prompt;

    try {
      const response = await this.deps.provider.chat({
        model: this.deps.config.model,
        messages: [{ role: 'user', content: system }],
        tools: [],
        signal: this.controller?.signal,
        temperature: 0.2,
        maxTokens: 2048,
      });

      const text = response.text?.trim();
      if (!text) return;

      let items: { title: string; status?: string }[];
      try {
        items = JSON.parse(text);
      } catch {
        const match = text.match(/\[[\s\S]*\]/);
        if (!match) return;
        items = JSON.parse(match[0]);
      }

      if (!Array.isArray(items)) return;

      // Task list approval is one-time per session: adding new tasks does not
      // require re-approval once the user has already approved.

      for (const item of items) {
        if (item && typeof item.title === 'string' && item.title.trim()) {
          const id = this.taskList.add(item.title.trim());
          const rawStatus = item.status as string | undefined;
          const status = rawStatus &&
            ['pending', 'in-progress', 'done'].includes(rawStatus)
            ? rawStatus as 'pending' | 'in-progress' | 'done'
            : 'pending';
          if (status !== 'pending') {
            this.taskList.update(id, { status });
          }
        }
      }

      // Emit task list for the panel strip.
      this.currentOnEvent?.({ type: 'task-list', items: this.taskList?.list() ?? [] });

      // Request user approval before starting slice execution.
      const taskItems = this.taskList?.list() ?? [];
      if (taskItems.length > 0) {
        const decision = await this.waitForTaskListApproval(taskItems);
        if (decision === 'reject') {
          this.taskList?.clear();
          this.currentOnEvent?.({ type: 'task-list', items: [] });
          return;
        }
        if (decision === 'edit') {
          this.currentOnEvent?.({ type: 'task-list', items: this.taskList?.list() ?? [] });
        }
        this.taskListApproved = true;
        this.taskListApprovedSnapshot = [...(this.taskList?.list() ?? [])];
      }
    } catch (err) {
      this.deps.host.log(
        'warn',
        `LLM-based decomposition failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Returns true when the prompt + fixed context (system, agent files, tools,
   * output reserve) would consume more than half the context window, leaving
   * too little room for project files. In that case decomposition into slices
   * is warranted; otherwise a small change can proceed without slicing.
   */
  private _wouldExceedContext(
    prompt: string,
    system: string,
    selected: SelectedAgentFiles,
    tools: readonly ToolSpec[],
  ): boolean {
    const window = this.deps.config.compaction.contextWindowTokens;
    const systemTokens = estimateTokens(system);
    const promptTokens = estimateTokens(prompt);
    const agentFileTokens = selected.files.reduce(
      (sum, f) => sum + estimateTokens(f.content),
      0,
    );
    const toolTokens = tools.length ? estimateTokens(JSON.stringify(tools)) + 16 : 0;
    const outputReserve = Math.max(0, this.deps.config.maxOutputTokens);
    const framing = 20;
    const total = systemTokens + promptTokens + agentFileTokens + toolTokens + outputReserve + framing;
    return total > window * 0.5;
  }

  get agentSelection(): readonly string[] | undefined {
    return this.deps.agentSelection ?? undefined;
  }

  get providerLabel(): string {
    return this.deps.provider.label;
  }

  reset(): void {
    this.history = [];
    this.originalHistory = [];
    this.pendingOriginal = undefined;
    this.originalHistoryComplete = true;
    this.checkpoints.clear();
    this.cumulativeUsage = {};
    this.inputCalibration = 1;
    this.lastSystemPrompt = '';
    this.promptCacheKey = randomUUID();
    this.toolOrder = [];
    this.lastAllowedTools = undefined;
    // Clear the task list so a reset starts fresh.
    this.taskList = undefined;
    this.pendingTaskList = undefined;
    this.taskListApproved = false;
    // Never strand a waiter: reset can happen while a task is awaiting approval.
    const pendingApproval = this.taskListApprovalResolve;
    this.taskListApprovalResolve = undefined;
    this.taskListApprovalReject = undefined;
    if (this.taskListApprovalTimer) {
      clearTimeout(this.taskListApprovalTimer);
      this.taskListApprovalTimer = undefined;
    }
    if (pendingApproval) {
      pendingApproval('reject');
    }
  }

  cancel(): void {
    this.controller?.abort();
    // Resolve any pending task-list approval with 'reject' so the waiting
    // runTask can observe cancellation and exit cleanly instead of hanging
    // on waitForTaskListApproval() forever.
    const resolve = this.taskListApprovalResolve;
    if (resolve) {
      this.taskListApprovalResolve = undefined;
      resolve('reject');
    }
  }

  /** Undo every file change made since the current/last `runTask` started. */
  async revertLastTask(): Promise<RevertReport> {
    return this.checkpoints.revertAll();
  }

  /**
   * Session-stable tool ordering for prompt caching and deterministic
   * serialization: tools keep the order in which this conversation first
   * exposed them; tools that appear later are appended at the end
   * (alphabetical within a simultaneously-new batch) rather than inserted
   * mid-array. Tools the current policy no longer grants are omitted \u2014 a
   * permission revocation always wins over prefix stability \u2014 but their
   * position is remembered if they return.
   */
  private orderToolsForSession(specs: readonly ToolSpec[]): ToolSpec[] {
    const byName = new Map(specs.map((spec) => [spec.name, spec]));
    for (const spec of sortToolSpecs(specs)) {
      if (!this.toolOrder.includes(spec.name)) this.toolOrder.push(spec.name);
    }
    return this.toolOrder.filter((name) => byName.has(name)).map((name) => byName.get(name)!);
  }

  private toolsForEstimate(): ToolSpec[] {
    return this.lastAllowedTools ?? [];
  }

  /** Estimate current context usage */
  getContextUsage(systemPrompt?: string): { tokens: number; window: number; percent: number; breakdown: import('./types').ContextBreakdown } {
    const system = systemPrompt ?? this.lastSystemPrompt;
    const messages: ChatMessage[] = system ? [{ role: 'system', content: system }, ...this.history] : [...this.history];
    const breakdown = contextBreakdown(messages, this.toolsForEstimate(), this.deps.config.maxOutputTokens, this.inputCalibration, undefined, this.lastAllowedTools !== undefined);
    const total = contextBreakdownTotal(breakdown);
    const window = this.deps.config.compaction.contextWindowTokens;
    const percent = window > 0 ? (total / window) * 100 : 0;
    return { tokens: total, window, percent, breakdown };
  }

  /** Manually compact conversation history using the configured provider. */
  async compact(onProgress?: (progress: CompactionProgress) => void, preferLocal = false, onTrace?: (event: CompactionTraceEvent) => void): Promise<{ compacted: boolean; originalTokens: number; newTokens: number; removed: number; reason: string; strategy?: 'llm' | 'local'; fallbackReason?: string; usedLongerSummary?: boolean; targetMet?: boolean }> {
    if (this.busy) throw new Error('Cannot compact while a task is running.');
    this.busy = true;
    this.controller = new AbortController();
    try {
      const c = this.deps.config;
      const target = Math.max(0, Math.floor((c.compaction.contextWindowTokens * Math.min(0.6, c.compaction.threshold * 0.85) - Math.max(0, c.maxOutputTokens)) / this.inputCalibration) -
        estimateRequestTokens(this.lastSystemPrompt ? [{ role: 'system', content: this.lastSystemPrompt }] : [], this.toolsForEstimate()));
      const latestUser = [...this.history].reverse().find((message) => message.role === 'user');
      const { newHistory, result } = await compactHistory(this.history, c, this.deps.provider, this.controller.signal, { targetHistoryTokens: target, preserveUserMessage: latestUser, onProgress, preferLocal, onTrace });
      if (result.usage) this.cumulativeUsage = mergeUsage(this.cumulativeUsage, result.usage);
      if (result.compacted) this.history = newHistory;
      return { compacted: result.compacted, originalTokens: result.originalTokens, newTokens: result.newTokens, removed: result.removedMessages, reason: result.summary, strategy: result.strategy, fallbackReason: result.fallbackReason, usedLongerSummary: result.usedLongerSummary, targetMet: result.targetMet };
    } catch (err) {
      if (err instanceof CompactionCancelled && err.usage) this.cumulativeUsage = mergeUsage(this.cumulativeUsage, err.usage);
      throw err;
    } finally {
      this.busy = false;
      this.controller = undefined;
    }
  }

  async runTask(
    prompt: string,
    onEvent: (event: HarnessEvent) => void,
    options: TaskOptions = {},
  ): Promise<TaskResult> {
    if (this.busy) throw new Error('A task is already running.');
    this.busy = true;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.lastSystemPrompt = '';
    this.lastAllowedTools = undefined;
    // Per-task task list. Preserve any items already created (e.g. by
    // /create_tasks via decomposeProject) instead of discarding them.
    if (!this.taskList) {
      this.taskList = new TaskListStore();
    }
    // Seed the list from a restored chat so saved task items survive reloads.
    if (this.pendingTaskList && this.taskList.list().length === 0) {
      this.taskList.restore(this.pendingTaskList);
      this.pendingTaskList = undefined;
    }
    // Reset server-side compaction counter for this task.
    this.serverSideCompactionCount = 0;
    // Task list approval persists across prompts in the same chat session.
    // Once the user approves a task list, further prompts do not trigger
    // re-approval — approval is only required when a brand new task list is
    // created (via decomposeProject/createTaskListFromPrompt/task_decompose)
    // or when the task is reset. Status changes (marking items done,
    // in-progress) are progress updates and never require re-approval.
    this.currentOnEvent = onEvent;
    const host = this.deps.host;

    const images = options.images?.length ? options.images : undefined;
    // An image-only turn still needs words: a bare image block gives the model
    // no instruction, and some endpoints reject an empty text part outright.
    const text = prompt.trim() || (images ? 'Look at the attached image(s) and help with what they show.' : '');
    const userMessage: ChatMessage = { role: 'user', content: text, ...(images ? { images } : {}) };
    /** Everything produced during this task, appended to history when it ends. */
    const taskMessages: ChatMessage[] = [userMessage];
    const originalMessages: ChatMessage[] = [userMessage];
    const addMessage = (message: ChatMessage): void => {
      taskMessages.push(message);
      originalMessages.push(message);
    };
    this.pendingMessages = taskMessages;
    this.pendingOriginal = originalMessages;
    this.pendingAssistantText = '';
    this.checkpoints.begin(userMessage.content.slice(0, 80));
    onEvent({ type: 'status', status: 'thinking' });

    let steps = 0;
    let toolCallsRun = 0;
    let usage: Usage = { ...this.cumulativeUsage };
    let outcome: TaskOutcome = 'complete';
    let lastText = '';
    let errorText = '';
    let lastTokensPerSecond = 0;
    let autoCompactRetryAt = 0;
    let contextOverflowRetried = false;

    try {
      const workspace = await this.collectWorkspaceContext();
      const diagnostics = this.deps.config.context.diagnostics ? await this.collectDiagnostics() : undefined;
      // Instructions are re-read for every task, so editing an agent file is
      // picked up by the next prompt without restarting the extension.
      let selected: SelectedAgentFiles;
      if (this.deps.delegated) {
        // Use the exact instruction snapshot and permission ceiling of the parent.
        selected = this.deps.delegated.selected;
      } else {
        let agentFiles: ReturnType<typeof discoverAgentFiles>;
        try {
          agentFiles = discoverAgentFiles({
            root: host.workspaceRoot,
            config: this.deps.config.agentFiles,
            focusPaths: (workspace?.openFiles ?? []).map((file) => file.path),
          });
        } catch (err) {
          // Record discovery failure so the policy resolver can fail closed.
          host.log('warn', `agent instruction discovery failed: ${(err as Error).message}`);
          agentFiles = {
            enabled: this.deps.config.agentFiles.enabled,
            root: host.workspaceRoot,
            names: this.deps.config.agentFiles.names,
            patterns: this.deps.config.agentFiles.patterns,
            scanNested: this.deps.config.agentFiles.scanNested,
            maxDepth: this.deps.config.agentFiles.maxDepth,
            includeUser: this.deps.config.agentFiles.includeUser,
            userPath: this.deps.config.agentFiles.userPath,
            files: [],
            skipped: [{ path: '(discovery)', reason: (err as Error).message }],
            totalBytes: 0,
          };
        }
        selected = selectAgentFiles(agentFiles, this.deps.agentSelection);
      }
      if (selected.missing.length > 0) {
        host.log(
          'warn',
          `agent selection skipped ${selected.missing.length} missing file(s): ${selected.missing.join(', ')}`,
        );
      }
      onEvent({
        type: 'agent-files',
        enabled: selected.enabled,
        files: selected.files.map((file) => ({
          displayPath: file.displayPath,
          absolutePath: file.path,
          scope: file.scope,
          origin: file.origin,
          bytes: file.bytes,
          truncated: file.truncated,
        })),
        totalBytes: selected.totalBytes,
        skipped: selected.skipped.length,
        available: selected.available,
      });
      host.log(
        'info',
        `agent instructions: ${agentFilesSummary(selected)}` +
          (selected.selection ? ` (${selected.files.length} of ${selected.available} selected)` : '') +
          (selected.skipped.length ? ` (${selected.skipped.length} skipped)` : ''),
      );
      // Keep the reserved tool known to the policy parser even when disabled, so
      // an agent file can retain its permission while the setting is switched off.
      const policySpecs = this.deps.delegated?.policySpecs ?? withDelegationSpec(this.registry.specs());
      const resolved = resolveAgentToolPolicy(selected, policySpecs);
      const toolPolicy = { ...resolved, tools: resolved.tools.filter((spec) => {
        if (this.deps.delegated && !this.deps.delegated.allowed.has(spec.name)) return false;
        if (spec.name === DELEGATE_TOOL.name) return !this.deps.delegated && this.deps.config.subagentsEnabled !== false;
        return this.registry.has(spec.name);
      }) };
      // When task list enforcement is enabled, always make task_list available
      // regardless of agent.md `tools:` declaration, and instruct the model
      // to maintain a task list for every long-running task.
      if (this.deps.config.taskListEnabled) {
        if (!toolPolicy.tools.some((t) => t.name === 'task_list')) {
          const taskListSpec = this.registry.get('task_list');
          if (taskListSpec) toolPolicy.tools.push(taskListSpec);
        }
        if (!toolPolicy.tools.some((t) => t.name === 'task_decompose')) {
          const taskDecomposeSpec = this.registry.get('task_decompose');
          if (taskDecomposeSpec) toolPolicy.tools.push(taskDecomposeSpec);
        }
      }
      // Session-stable tool order for the wire and the prompt catalogue:
      // deterministic per conversation, with newly available tools appended
      // at the end instead of inserted alphabetically.
      toolPolicy.tools = this.orderToolsForSession(toolPolicy.tools);
      const allowedToolNames = new Set(toolPolicy.tools.map((tool) => tool.name));
      this.lastAllowedTools = toolPolicy.tools;
      if (toolPolicy.restricted) {
        onEvent({ type: 'notice', level: 'info', message: `Selected agent tool policy: ${toolPolicy.tools.map((tool) => tool.name).join(', ') || 'no tools'}.` });
      }
      // Static/dynamic split for prompt caching: the stable tool catalogue and
      // agent instructions form the cacheable prefix (marked as an Anthropic
      // breakpoint); volatile facts (timestamp, git state, open editors,
      // diagnostics) follow as a separate trailing system message so their
      // per-task churn cannot invalidate the prefix. `system` remains the
      // combined string for compaction/context estimates.
      const promptParts = buildSystemPromptParts({
        root: host.workspaceRoot,
        config: this.deps.config,
        tools: toolPolicy.tools,
        diagnostics,
        workspace,
        agentFiles: selected,
      });
      let systemStatic = promptParts.staticText;

      // Prepend a strong system instruction when task list enforcement is on.
      // This must modify the static prefix itself: it is sent to the provider
      // on every step and used for compaction/context estimates.
      if (this.deps.config.taskListEnabled) {
        systemStatic =
          '# Task list enforcement (required)\n' +
          'For every long-running task (more than one step), you MUST maintain a task list:\n' +
          '1. Create: Call `task_decompose` with a prompt describing the work, or call `task_list` with `action: "add"` to add items manually.\n' +
          '2. Progress: Call `task_list` with `action: "update"` to set `status: "in-progress"` when you begin an item, and `status: "done"` when complete.\n' +
          '3. Review: Call `task_list` with `action: "list"` before finishing to confirm nothing is pending.\n' +
          'Never claim a task is complete unless all its items are marked `done` in the task list.\n\n' +
          systemStatic;
      }
      const system = promptParts.dynamicText ? `${systemStatic}\n\n${promptParts.dynamicText}` : systemStatic;
      const systemMessages: ChatMessage[] = [
        { role: 'system', content: systemStatic, cacheControl: true },
      ];
      // Volatile facts (timestamp, git state, open editors, diagnostics) ride
      // as an ephemeral tail message after the conversation \u2014 never stored in
      // history \u2014 so their per-task churn cannot invalidate the cached prefix
      // ahead of it, and stored/original transcripts stay clean.
      const dynamicTailMessage: ChatMessage | undefined = promptParts.dynamicText
        ? { role: 'system', content: promptParts.dynamicText }
        : undefined;

      this.lastSystemPrompt = system;

      // `'auto'` requests one automatic read-only investigation for every
      // parent task. `'model-decides'` leaves `delegate_task` available as a
      // normal tool instead. Never bypass the agent-file permission ceiling,
      // and never recursively start one for a delegated child. This is a
      // synthetic tool call, not a claim that the parent model chose to delegate.
      if (!this.deps.delegated && this.deps.config.subagentsEnabled === 'auto' && !signal.aborted) {
        if (!allowedToolNames.has(DELEGATE_TOOL.name)) {
          onEvent({ type: 'notice', level: 'warn', message: SUBAGENT_SKIPPED_NOTICE });
        } else {
          const task = subagentTaskPrompt(text) +
            (images?.length ? '\nThe user attached images, but they are not available to you. Do not assume their contents; the parent can inspect them.' : '');
          // The current request is already in parent history; don't duplicate
          // its full text in the synthetic tool-call arguments.
          const call: ToolCall = { id: `auto-subagent-${randomUUID()}`, name: DELEGATE_TOOL.name,
            arguments: JSON.stringify({ task: AUTOMATIC_SUBAGENT_TASK }) };
          onEvent({ type: 'notice', level: 'info', message: SUBAGENT_STARTED_NOTICE });
          addMessage({ role: 'assistant', content: '', toolCalls: [call] });
          let result: ToolResult;
          try {
            result = await this.executeToolCall(call, onEvent, signal, allowedToolNames, 2048, selected, policySpecs, 0, task);
          } catch (err) {
            result = { ok: false, content: subagentFailedMessage(err as Error), summary: 'subagent failed' };
            onEvent({ type: 'tool-end', id: call.id, name: call.name, ok: false, summary: result.summary ?? 'subagent failed', detail: result.content, durationMs: 0 });
          }
          toolCallsRun++;
          addMessage({ role: 'tool', toolCallId: call.id, name: call.name, content: result.content, ok: result.ok });
          if (!result.ok && !signal.aborted) {
            onEvent({ type: 'notice', level: 'warn', message: subagentIncompleteMessage(result.summary ?? 'failed') });
          }
        }
      }

      // Compact both prior history and the current task. Keep the shared pending
      // array so autosave sees exactly the context that will be sent next.
      const historyTarget = (tools: readonly ToolSpec[]): number => {
        const c = this.deps.config;
        const target = c.compaction.contextWindowTokens * Math.min(0.6, c.compaction.threshold * 0.85);
        return Math.max(0, Math.floor((target - Math.max(0, c.maxOutputTokens)) / this.inputCalibration) -
          estimateRequestTokens([{ role: 'system', content: system }], tools));
      };
      const compactTask = async (tools: readonly ToolSpec[], providerOverflow = false): Promise<boolean> => {
        onEvent({ type: 'notice', message: 'Checking context for LLM compaction.', level: 'info' });
        let compacted: Awaited<ReturnType<typeof compactHistory>>;
        try {
          const active = [...this.history, ...taskMessages];
          // An endpoint rejection is evidence that our configured estimate is
          // too optimistic. Request a material reduction even for short chats.
          const target = providerOverflow ? Math.min(historyTarget(tools), Math.floor(estimateMessagesTokens(active) * 0.5)) : historyTarget(tools);
          compacted = await compactHistory(active, this.deps.config, this.deps.provider, signal, {
            targetHistoryTokens: target,
            preserveUserMessage: userMessage,
            onProgress: (progress) => onEvent({ type: 'compaction-progress', progress }),
            onTrace: (trace) => onEvent({ type: 'compaction-trace', trace }),
          });
        } catch (err) {
          if (err instanceof CompactionCancelled) {
            // User cancellation must propagate so the task stops cleanly.
            if (err.usage) {
              this.cumulativeUsage = mergeUsage(this.cumulativeUsage, err.usage);
              usage = mergeUsage(usage, err.usage);
              onEvent({ type: 'usage', step: steps, usage: err.usage, cumulative: { ...this.cumulativeUsage } });
            }
            throw err;
          }
          // A compaction failure (provider error, timeout, etc.) must not
          // kill the whole task. Continue with the uncompacted history and
          // let the model keep working; compaction can be retried later.
          host.log('warn', `compaction failed, continuing uncompacted: ${(err as Error).message}`);
          onEvent({ type: 'notice', level: 'warn', message: COMPACTION_FAILED_NOTICE });
          return false;
        } finally {
          onEvent({ type: 'compaction-progress', progress: null });
        }
        const { newHistory, result } = compacted;
        if (result.usage) {
          this.cumulativeUsage = mergeUsage(this.cumulativeUsage, result.usage);
          usage = mergeUsage(usage, result.usage);
          onEvent({ type: 'usage', step: steps, usage: result.usage, cumulative: { ...this.cumulativeUsage } });
        }
        if (!result.compacted) {
          // Retry only after the conversation has grown, not on every step.
          autoCompactRetryAt = this.history.length + taskMessages.length + 10;
          onEvent({ type: 'notice', message: `Could not compact conversation: ${result.summary} Original context was retained.`, level: 'warn' });
          return false;
        }
        this.history = [];
        taskMessages.splice(0, taskMessages.length, ...newHistory);
        const targetNote = result.targetMet === false ? ' The estimated target was not met; fixed context or images may still exceed the window.' : '';
        const lengthNote = result.usedLongerSummary ? ' A completed reducing summary exceeded the requested length; the best available summary was used.' : '';
        const localNote = result.strategy === 'local' ? ` Local excerpts are lossy and may omit important details. ${result.fallbackReason ?? ''}` : '';
        if (result.targetMet === false) autoCompactRetryAt = this.history.length + taskMessages.length + 10;
        onEvent({ type: 'notice', message: `${result.strategy === 'local' ? 'Local fallback' : 'LLM'} compacted conversation: removed ${result.removedMessages} messages, saved approximately ${result.originalTokens - result.newTokens} tokens.${lengthNote}${targetNote}${localNote}`, level: result.strategy === 'local' || result.targetMet === false || result.usedLongerSummary ? 'warn' : 'info' });
        host.log('info', `${result.strategy === 'local' ? 'Local fallback' : 'LLM'} compaction: ${result.originalTokens} -> ${result.newTokens} estimated tokens`);
        return true;
      };

      // Project decomposition: split large projects into context-sized task slices.
      // Only triggers when the prompt + fixed context would exceed half the window,
      // so small changes don't force whole-project slicing. Slices are based on
      // files relevant to the prompt, not the entire project.
      if (
        this.deps.config.taskListEnabled &&
        this.deps.config.decompositionEnabled &&
        this.taskList?.list().length === 0 &&
        this._wouldExceedContext(text, system, selected, toolPolicy.tools)
      ) {
        await this.decomposeProject(text);
      }

      for (let step = 1; ; step++) {
        if (signal.aborted) {
          outcome = 'cancelled';
          break;
        }
        // Task list approval gate: after initial analysis, ask the user to
        // approve the proposed task list before executing tasks.
        if (
          this.deps.config.taskListEnabled &&
          !this.taskListApproved &&
          this.taskList?.list().length > 0
        ) {
          if (this.deps.config.taskListAutoApprove) {
            // Auto-approve without showing the modal — task list is
            // treated as pre-approved.
            this.taskListApproved = true;
            this.taskListApprovedSnapshot = [
              ...(this.taskList?.list() ?? []),
            ];
            onEvent({ type: 'task-list', items: this.taskList.list() });
          } else {
            const decision = await this.waitForTaskListApproval(
              this.taskList.list(),
            );
            if (decision === 'reject') {
              this.taskList?.clear();
              onEvent({ type: 'task-list', items: [] });
              outcome = 'cancelled';
              break;
            }
            if (decision === 'edit') {
              // Items were updated by respondToTaskListApproval; re-enter
              // the checkpoint so the user can re-approve.
              continue;
            }
            this.taskListApproved = true;
            this.taskListApprovedSnapshot = [...(this.taskList?.list() ?? [])];
          }
        }
        steps = step;
        onEvent({ type: 'step', index: step, maxSteps: 0 });
        onEvent({ type: 'status', status: 'thinking' });

        /**
         * The exact list handed to the provider for this step. Rebuilt after a
         * mid-task compaction, and repaired so a malformed turn can never make
         * the provider reject the whole request.
         */
        const buildMessages = (): ChatMessage[] => {
          const list: ChatMessage[] = [
            ...systemMessages,
            ...this.history,
            ...taskMessages,
            ...(dynamicTailMessage ? [dynamicTailMessage] : []),
          ];
          return repairToolMessages(list);
        };

        let messages = buildMessages();

        // Reserve room for output and account for the tool definitions actually sent.
        const toolsForStep = toolPolicy.tools;
        const contextWindow = this.deps.config.compaction.contextWindowTokens;
        const outputReserve = Math.max(0, this.deps.config.maxOutputTokens);
        const measureContext = () => {
          const input = estimateRequestTokens(messages, toolsForStep);
          const tokens = Math.ceil(input * this.inputCalibration) + outputReserve;
          return { input, tokens, percent: contextWindow > 0 ? (tokens / contextWindow) * 100 : 0 };
        };
        let context = measureContext();
        if (this.deps.config.compaction.enabled && this.deps.config.compaction.autoCompact &&
            this.history.length + taskMessages.length >= autoCompactRetryAt &&
            context.tokens + contextWindow * 0.1 >= contextWindow * this.deps.config.compaction.threshold) {
          if (this.history.length === 0 && taskMessages.length === 1) {
            autoCompactRetryAt = 3;
            onEvent({ type: 'notice', level: 'warn', message: `Estimated context is already high before there is older history to compact. System context, tool schemas, images and the ${outputReserve}-token output reserve all count. Check Max Output Tokens and the configured model window.` });
          } else if (await compactTask(toolsForStep)) {
            messages = buildMessages();
            context = measureContext();
            if (contextWindow > 0 && context.tokens >= contextWindow * 0.9) {
              onEvent({ type: 'notice', level: 'warn', message: 'Estimated context is still near the limit after compaction. Instructions, tool schemas, images, or retained messages may exceed available space.' });
            }
          }
        }
        let contextTokens = context.tokens;
        let contextPercent = context.percent;
        onEvent({ type: 'context', contextTokens, contextWindow, contextPercent, breakdown: contextBreakdown(messages, toolsForStep, outputReserve, this.inputCalibration), serverSideCompactionCount: this.serverSideCompactionCount });

        let text = '';
        let calls: ToolCall[] = [];
        let streamed = false;
        let attemptText = '';
        let thinking = '';
        let thinkingStartedAt = 0;
        const streamIdFor = (attempt: number) => (attempt === 1 ? `assistant-${step}` : `assistant-${step}-retry${attempt}`);
        const thinkingIdFor = (attempt: number) => (attempt === 1 ? `thinking-${step}` : `thinking-${step}-retry${attempt}`);
        let streamId = streamIdFor(1);
        let thinkingId = thinkingIdFor(1);
        const showThinking = this.deps.config.showThinking;
        let receivedThinkingDelta = false;
        let completedThinkingDisplayed = false;
        let displayTruncated = false;
        const appendThinkingDisplay = (delta: string): void => {
          if (!showThinking || !this.deps.config.stream || !delta) return;
          const remaining = Math.max(0, MAX_THINKING_DISPLAY_CHARS - thinking.length);
          const displayed = delta.slice(0, remaining);
          if (displayed) {
            thinking += displayed;
            onEvent({ type: 'thinking-delta', id: thinkingId, text: displayed });
          }
          if (delta.length > remaining && !displayTruncated) {
            displayTruncated = true;
            const marker = '\n… [thinking display truncated]';
            thinking += marker;
            onEvent({ type: 'thinking-delta', id: thinkingId, text: marker });
          }
        };
        let callStartedAt = 0;
        let callDurationMs = 0;
        let finishReason: string | undefined;
        const attemptController = new AbortController();
        const abortAttempt = () => attemptController.abort();
        signal.addEventListener('abort', abortAttempt, { once: true });
        if (signal.aborted) abortAttempt();
        try {
          callStartedAt = Date.now();
          const response = await this.callProvider(
            (attempt) => {
              // A retried turn is a fresh stream, so the panel never shows the
              // failed attempt's text twice inside one bubble.
              streamId = streamIdFor(attempt);
              thinkingId = thinkingIdFor(attempt);
              streamed = false;
              attemptText = '';
              this.pendingAssistantText = '';
              thinking = '';
              thinkingStartedAt = 0;
              receivedThinkingDelta = false;
              completedThinkingDisplayed = false;
              displayTruncated = false;
              return {
                model: this.deps.config.model,
                messages,
                tools: toolsForStep,
                promptCacheKey: this.promptCacheKey,
                signal: attemptController.signal,
                temperature: this.deps.config.temperature,
                maxTokens: this.deps.config.maxOutputTokens,
                // Streaming keeps the panel alive while the model is still writing.
                onDelta: this.deps.config.stream
                  ? (delta: string) => {
                      if (signal.aborted) return;
                      streamed = true;
                      attemptText += delta;
                      this.pendingAssistantText = attemptText;
                      onEvent({ type: 'assistant-delta', id: streamId, text: delta });
                    }
                  : undefined,
                // A completed JSON response cannot be aborted retroactively.
                onThinking: this.deps.config.stream
                  ? (delta: string, completed?: boolean) => {
                      if (signal.aborted) return;
                      if (!thinkingStartedAt) thinkingStartedAt = Date.now();
                      if (completed) {
                        appendThinkingDisplay(delta);
                        completedThinkingDisplayed = true;
                        return;
                      }
                      receivedThinkingDelta = true;
                      appendThinkingDisplay(delta);
                    }
                  : undefined,
              };
            },
            onEvent,
            () => {
              // The attempt is being abandoned and retried: close the bubbles it
              // half-rendered, or the panel keeps them marked as still streaming.
              if (thinking.trim() && this.deps.config.stream && showThinking) {
                onEvent({
                  type: 'thinking',
                  id: thinkingId,
                  text: thinking,
                  durationMs: thinkingStartedAt ? Date.now() - thinkingStartedAt : 0,
                });
              }
              if (attemptText || streamed) {
                onEvent({ type: 'assistant', id: streamId, text: attemptText.trim(), final: false, streamed: true });
              }
              this.pendingAssistantText = '';
            },
          );
          callDurationMs = Date.now() - callStartedAt;
          text = response.text ?? '';
          calls = response.toolCalls ?? [];
          finishReason = response.finishReason;
          if (!receivedThinkingDelta && response.thinking) {
            // The provider returned a complete JSON response; do not discard its answer or tools.
            if (!completedThinkingDisplayed) appendThinkingDisplay(response.thinking);
          }
          if (response.usage) {
            const reportedInput = response.usage.inputTokens;
            if (typeof reportedInput === 'number' && reportedInput > 0 && context.input > 0) {
              this.inputCalibration = Math.max(this.inputCalibration, reportedInput / context.input);
              contextTokens = reportedInput + outputReserve;
              contextPercent = contextWindow > 0 ? (contextTokens / contextWindow) * 100 : 0;
              onEvent({ type: 'context', contextTokens, contextWindow, contextPercent, breakdown: contextBreakdown(messages, toolsForStep, outputReserve, this.inputCalibration, reportedInput), serverSideCompactionCount: this.serverSideCompactionCount });
            }
            // Compute tokens per second
            const outputTokens = response.usage.outputTokens ?? estimateTokens(text);
            const tokensPerSecond = callDurationMs > 0 ? (outputTokens / callDurationMs) * 1000 : 0;
            lastTokensPerSecond = tokensPerSecond;

            const usageWithSpeed: Usage = {
              ...response.usage,
              tokensPerSecond,
              durationMs: callDurationMs,
            };

            usage = mergeUsage(usage, response.usage);
            this.cumulativeUsage = mergeUsage(this.cumulativeUsage, response.usage);

            // Emit usage with speed and context
            onEvent({
              type: 'usage',
              step,
              usage: usageWithSpeed,
              durationMs: callDurationMs,
              tokensPerSecond,
              contextTokens,
              contextWindow,
              contextPercent,
              cumulative: { ...this.cumulativeUsage },
            });
          } else {
            // No usage from provider, estimate
            const estimatedOutput = estimateTokens(text);
            const tokensPerSecond = callDurationMs > 0 ? (estimatedOutput / callDurationMs) * 1000 : 0;
            lastTokensPerSecond = tokensPerSecond;
            const estimatedUsage: Usage = {
              outputTokens: estimatedOutput,
              totalTokens: estimatedOutput,
              tokensPerSecond,
              durationMs: callDurationMs,
            };
            usage = mergeUsage(usage, estimatedUsage);
            this.cumulativeUsage = mergeUsage(this.cumulativeUsage, estimatedUsage);
            onEvent({
              type: 'usage',
              step,
              usage: estimatedUsage,
              durationMs: callDurationMs,
              tokensPerSecond,
              contextTokens,
              contextWindow,
              contextPercent,
              cumulative: { ...this.cumulativeUsage },
            });
          }
        } catch (err) {
          if (signal.aborted) {
            outcome = 'cancelled';
            break;
          }
          const providerMessage = (err as Error).message;
          if (!contextOverflowRetried && !attemptText && this.deps.config.compaction.enabled &&
              /context.{0,30}(?:length|window|exceed|limit)|maximum.{0,30}(?:context|tokens)|too many tokens|token limit exceeded|(?:input|prompt).{0,30}too (?:long|large)/i.test(providerMessage)) {
            contextOverflowRetried = true;
            this.serverSideCompactionCount++;
            onEvent({ type: 'notice', message: 'Provider rejected the context as too large (server-side compaction); attempting LLM compaction and one retry.', level: 'warn' });
            if (await compactTask(toolsForStep, true)) { step--; continue; }
          }
          errorText = providerMessage;
          host.log('error', `provider error: ${errorText}`);
          onEvent({ type: 'notice', message: `Model call failed: ${errorText}`, level: 'error' });
          outcome = 'error';
          break;
        } finally {
          signal.removeEventListener('abort', abortAttempt);
        }

        // Close the thinking lane for this turn before the answer is shown.
        if (thinking.trim() && this.deps.config.stream && showThinking) {
          onEvent({
            type: 'thinking',
            id: thinkingId,
            text: thinking,
            durationMs: thinkingStartedAt ? Date.now() - thinkingStartedAt : 0,
          });
        }

        const trimmed = text.trim();
        if (trimmed) lastText = trimmed;

        this.pendingAssistantText = '';
        addMessage({
          role: 'assistant',
          content: text,
          toolCalls: calls.length ? calls : undefined,
        });

        if (calls.length === 0) {
          // An answer that hit the output ceiling is not a finished answer:
          // ending the task there is exactly the "it stopped halfway through"
          // report. Keep the partial text and ask the model to carry on.
          if (isTruncated(finishReason) && !signal.aborted) {
            if (trimmed || streamed) {
              onEvent({ type: 'assistant', id: streamId, text: trimmed, final: false, streamed });
            }
            onEvent({
              type: 'notice',
              message: `Model output hit the ${this.deps.config.maxOutputTokens}-token limit mid-answer — asking it to continue. Raise codingHarness.maxOutputTokens for longer replies.`,
              level: 'warn',
            });
            addMessage({ role: 'user', content: CONTINUE_AFTER_TRUNCATION });
            continue;
          }

          if (trimmed || streamed) {
            onEvent({ type: 'assistant', id: streamId, text: trimmed, final: true, streamed });
          }
          outcome = 'complete';
          break;
        }
        if (trimmed || streamed) {
          onEvent({ type: 'assistant', id: streamId, text: trimmed, final: false, streamed });
        }

        onEvent({ type: 'status', status: 'executing' });
        for (const call of calls) {
          if (signal.aborted) {
            // Still answer every requested call: a tool call with no result
            // makes the provider reject the *next* request, which would stop
            // the follow-up task before it could do anything.
            addMessage({
              role: 'tool',
              toolCallId: call.id,
              name: call.name,
              content: CANCELLED_TOOL_RESULT,
              ok: false,
            });
            continue;
          }
          const result = await this.executeToolCall(call, onEvent, signal, allowedToolNames, 2048, selected, policySpecs, step);
          toolCallsRun++;
          addMessage({ role: 'tool', toolCallId: call.id, name: call.name,
            content: result.content, ok: result.ok });
        }

        if (signal.aborted) {
          outcome = 'cancelled';
          break;
        }
      }
    } catch (err) {
      if (signal.aborted) {
        outcome = 'cancelled';
      } else {
        errorText = (err as Error).message;
        host.log('error', `task failed: ${errorText}`);
        onEvent({ type: 'notice', message: `Task failed: ${errorText}`, level: 'error' });
        outcome = 'error';
      }
    } finally {
      this.busy = false;
      this.controller = undefined;
      // Keep the task list alive after the task ends so /edit_task and
      // /verify_tasks can still read and modify task items. Approval state
      // persists across the session — it is only reset by reset().
      this.currentOnEvent = undefined;
      // If a stream was interrupted before the provider returned, preserve
      // the partial prose that the user already saw for the next follow-up.
      if (this.pendingAssistantText) {
        addMessage({ role: 'assistant', content: this.pendingAssistantText });
      }
      // A run that was cancelled or failed part-way can leave an unanswered
      // tool call behind; repairing here keeps the *next* task runnable
      // instead of shipping the provider a transcript it will refuse.
      this.history = repairToolMessages([...this.history, ...taskMessages]);
      this.originalHistory = [...this.originalHistory, ...originalMessages];
      this.pendingMessages = undefined;
      this.pendingOriginal = undefined;
      this.pendingAssistantText = '';
    }

    onEvent({ type: 'status', status: 'idle' });
    const filesChanged = this.checkpoints.relativePaths();
    const summary =
      outcome === 'error'
        ? `Failed: ${errorText}`
        : outcome === 'cancelled'
          ? 'Cancelled by the user.'
          : lastText || 'Done.';

    onEvent({
      type: 'done',
      reason: outcome,
      summary,
      filesChanged,
      usage: this.cumulativeUsage,
      tokensPerSecond: lastTokensPerSecond,
    });
    const contextUsage = this.getContextUsage();
    onEvent({ type: 'context', contextTokens: contextUsage.tokens, contextWindow: contextUsage.window, contextPercent: contextUsage.percent, breakdown: contextUsage.breakdown, serverSideCompactionCount: this.serverSideCompactionCount });
    return {
      outcome,
      summary,
      steps,
      toolCalls: toolCallsRun,
      filesChanged,
      usage: this.cumulativeUsage,
      tokensPerSecond: lastTokensPerSecond,
      contextTokens: contextUsage.tokens,
      contextBreakdown: contextUsage.breakdown,
      serverSideCompactionCount: this.serverSideCompactionCount,
      // Signal that this stage needs user input before the next stage in a
      // multi-agent pipeline can proceed. Set when task list items exist but
      // were not approved (user feedback needed).
      waitingForUserInput:
        this.deps.config.taskListEnabled &&
        !this.taskListApproved &&
        this.taskList?.list().length > 0
          ? true
          : undefined,
    };
  }

  /**
   * Multi-agent execution flow: runs the agent loop once per stage, with each
   * stage using only the agent.md files whose front matter `role` matches the
   * stage's `role`. The output of one stage becomes the input of the next.
   *
   * Stages run in order. The final stage's result is returned.
   */
  async runStages(
    stages: readonly AgentStage[],
    onEvent: (event: HarnessEvent) => void,
    options?: TaskOptions,
  ): Promise<TaskResult> {
    const host = this.deps.host;

    // The user's prompt seeds stage 1; subsequent stages receive the prior
    // stage's assistant output as their input.
    let currentPrompt = options?.prompt ?? '';
    let finalResult: TaskResult | undefined;

    // Preserve the user's manual agent selection (pinned files) so it is
    // intersected with each stage's role filter. When the user has pinned
    // specific files, only those that also match the stage role are used.
    const originalSelection = this.deps.agentSelection;
    const userSet = originalSelection && originalSelection.length > 0
      ? new Set(originalSelection.map((p) => toPosix(p.trim()).replace(/^\.\//, '')))
      : undefined;

    try {
      for (let i = 0; i < stages.length; i++) {
        const stage = stages[i];
        const isLast = i === stages.length - 1;

        // Re-discover agent files for every stage so edits to instruction
        // files mid-pipeline are visible to later stages.
        let allAgentFiles: ReturnType<typeof discoverAgentFiles>;
        try {
          allAgentFiles = discoverAgentFiles({
            root: host.workspaceRoot,
            config: this.deps.config.agentFiles,
            focusPaths: [],
          });
        } catch (err) {
          host.log('warn', `agent instruction discovery failed for stage "${stage.role}": ${(err as Error).message}`);
          allAgentFiles = {
            enabled: this.deps.config.agentFiles.enabled,
            root: host.workspaceRoot,
            names: this.deps.config.agentFiles.names,
            patterns: this.deps.config.agentFiles.patterns,
            scanNested: this.deps.config.agentFiles.scanNested,
            maxDepth: this.deps.config.agentFiles.maxDepth,
            includeUser: this.deps.config.agentFiles.includeUser,
            userPath: this.deps.config.agentFiles.userPath,
            files: [],
            skipped: [{ path: '(discovery)', reason: (err as Error).message }],
            totalBytes: 0,
          };
        }

        // Limit the discovered files to the user's current selection. When no
        // selection is pinned, every discovered file is eligible.
        const eligibleFiles = userSet
          ? allAgentFiles.files.filter((f) =>
              userSet.has(toPosix(f.displayPath).replace(/^\.\//, '')) ||
              userSet.has(toPosix(f.path).replace(/^\.\//, '')),
            )
          : allAgentFiles.files;

        // Indicate which agent is currently active in the chat view.
        onEvent({
          type: 'notice',
          level: 'info',
          message: `Agent: ${stage.role} — ${stage.prompt?.split('\n')[0] ?? 'working'}`,
        });

        // Filter the eligible (user-selected) agent files by this stage's role.
        const rolePaths = eligibleFiles
          .filter((file) => file.role === stage.role)
          .map((file) => file.displayPath);
        if (rolePaths.length === 0) {
          onEvent({
            type: 'notice',
            level: 'warn',
            message: `No agent files match role "${stage.role}". Stage will run without role-specific instructions.`,
          });
        }
        this.setAgentSelection(rolePaths);

        // Reset approval state so each stage gets its own task-list approval
        // gate inside runTask. taskListAutoApprove bypasses this.
        if (!this.deps.config.taskListAutoApprove) {
          this.taskListApproved = false;
          this.taskListApprovedSnapshot = undefined;
        }

        // Build the stage prompt: stage-specific instruction prefix + input.
        const stagePrompt = stage.prompt
          ? `${stage.prompt}

User request:
${currentPrompt}`
          : currentPrompt;

        const result = await this.runTask(stagePrompt, onEvent, {
          ...options,
          // Only pass images on the first stage; later stages get text-only input.
          images: i === 0 ? options?.images : undefined,
        });
        finalResult = result;

        // Stage gating: only proceed to the next stage when the current stage
        // completed successfully and does not need user input. If the
        // analyzer (or any stage) needs clarification, was cancelled, or
        // errored, stop the pipeline so the user can respond before the next
        // agent starts.
        if (!isLast && (result.outcome !== 'complete' || stage.waitForUserInput === true)) {
          const reason = stage.waitForUserInput === true
            ? 'needs user input before continuing'
            : `did not complete (${result.outcome})`;
          onEvent({
            type: 'notice',
            level: 'warn',
            message: `Stage "${stage.role}" ${reason}. Stopping the pipeline before the next stage.`,
          });
          break;
        }

        // Per-stage approval: if approval is required after this stage,
        // pause and ask the user to approve the task list before proceeding.
        if (!isLast) {
          const approveAfterStage =
            stage.approveAfterEachStage ??
            this.deps.config.agentStagesApproveAfterEach;
          if (approveAfterStage) {
            const taskList = this.taskList;
            if (!taskList || taskList.list().length === 0) continue;
            onEvent({
              type: 'notice',
              level: 'info',
              message: `Stage "${stage.role}" complete. Approval required before proceeding to the next stage.`,
            });
            const decision = await this.waitForTaskListApproval(taskList.list());
            if (decision === 'reject') {
              taskList.clear();
              onEvent({ type: 'task-list', items: [] });
              onEvent({
                type: 'notice',
                level: 'warn',
                message: `Pipeline stopped by user after stage "${stage.role}".`,
              });
              break;
            }
            if (decision === 'edit') {
              // Items were updated by respondToTaskListApproval; re-run
              // the current stage so the agent sees the revised task list.
              i -= 1;
              continue;
            }
            // decision === 'approve': proceed to next stage.
            this.taskListApproved = true;
            this.taskListApprovedSnapshot = [...(taskList.list() ?? [])];
          }
        }

        if (!isLast) {
          // Extract the last assistant message as input to the next stage.
          const transcript = this.transcript;
          const lastAssistant = [...transcript]
            .reverse()
            .find((m) => m.role === 'assistant' && m.content);
          currentPrompt = lastAssistant?.content || result.summary || '';
        }
      }
    } finally {
      // Restore the user's original agent selection so it is not left narrowed
      // to the last stage's role-matched files. Otherwise subsequent runs
      // (or the agent-selection UI) would show fewer agents than the user
      // originally pinned.
      this.setAgentSelection(originalSelection);
      // Never strand a waiter if the pipeline was aborted mid-approval.
      const pendingApproval = this.taskListApprovalResolve;
      if (pendingApproval) {
        this.taskListApprovalResolve = undefined;
        this.taskListApprovalReject = undefined;
        if (this.taskListApprovalTimer) {
          clearTimeout(this.taskListApprovalTimer);
          this.taskListApprovalTimer = undefined;
        }
        pendingApproval('reject');
      }
    }

    if (!finalResult) {
      throw new Error('No stages were executed.');
    }
    return finalResult;
  }

  /* ------------------------------------------------------------- internals */

  /**
   * Call the model, retrying failures that are worth retrying.
   *
   * A single 429, 5xx or dropped connection used to end the task where it
   * stood, which is indistinguishable from "the agent gave up": the task was
   * left half-finished with nothing but an error in the panel. Transient
   * failures now back off and try again, and only a definitive refusal from the
   * API (bad request, auth, unsupported model) ends the run.
   */
  private async callProvider(
    buildRequest: (attempt: number) => ChatRequest,
    onEvent: (event: HarnessEvent) => void,
    /** Called when the current attempt is thrown away and another one starts. */
    onAttemptDiscarded?: () => void,
  ): Promise<ProviderResponse> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_PROVIDER_ATTEMPTS; attempt++) {
      const request = buildRequest(attempt);
      try {
        return await this.deps.provider.chat(request);
      } catch (err) {
        lastError = err;
        const aborted = request.signal?.aborted ?? false;
        if (aborted || attempt >= MAX_PROVIDER_ATTEMPTS || !isRetryableProviderError(err)) throw err;
        const delay = retryDelayMs(err, attempt);
        const detail = (err as Error).message;
        this.deps.host.log('warn', `provider call failed (attempt ${attempt}/${MAX_PROVIDER_ATTEMPTS}): ${detail}`);
        onEvent({
          type: 'notice',
          level: 'warn',
          message: `Model call failed (${detail}). Retrying in ${(delay / 1000).toFixed(1)}s (attempt ${attempt + 1}/${MAX_PROVIDER_ATTEMPTS})…`,
        });
        onAttemptDiscarded?.();
        await sleep(delay, request.signal);
        if (request.signal?.aborted) throw err;
      }
    }
    throw lastError;
  }

  private async collectDiagnostics(): Promise<string[] | undefined> {
    try {
      const diags = await this.deps.host.getDiagnostics?.();
      if (!diags?.length) return undefined;
      return summarizeDiagnostics(diags);
    } catch {
      return undefined;
    }
  }

  /** Editor facts (open files, version, trust) supplied by the host, if any. */
  private async collectWorkspaceContext(): Promise<WorkspaceContext | undefined> {
    try {
      return await this.deps.host.getWorkspaceContext?.();
    } catch (err) {
      this.deps.host.log('warn', `workspace context unavailable: ${(err as Error).message}`);
      return undefined;
    }
  }

  private async executeToolCall(
    call: ToolCall,
    onEvent: (event: HarnessEvent) => void,
    signal: AbortSignal,
    allowedTools: ReadonlySet<string>,
    outputTokenBudget: number,
    selected: SelectedAgentFiles,
    policySpecs: readonly ToolSpec[],
    step: number,
    automaticTask?: string,
  ): Promise<ToolResult> {
    const started = Date.now();
    const host = this.deps.host;
    onEvent({ type: 'tool-start', id: call.id, name: call.name, args: call.arguments });

    const finish = (result: ToolResult): ToolResult => {
      // Bound what enters conversation history at ingestion, for every tool
      // (built-ins mostly self-cap; MCP/custom tools may not). The stored
      // message is capped once, here — never edited afterwards.
      const capped: ToolResult = result.content.length > MAX_TOOL_RESULT_CHARS
        ? { ...result, content: capToolResult(result.content) }
        : result;
      onEvent({
        type: 'tool-end',
        id: call.id,
        name: call.name,
        ok: capped.ok,
        summary: capped.summary ?? (capped.ok ? 'ok' : 'failed'),
        detail: truncate(capped.content, 4000),
        durationMs: Date.now() - started,
        relPath: typeof capped.meta?.relPath === 'string' ? (capped.meta.relPath as string) : undefined,
      });
      return capped;
    };

    if (signal.aborted) return finish({ ok: false, content: CANCELLED_TOOL_RESULT, summary: 'cancelled' });
    if (!allowedTools.has(call.name)) {
      return finish({ ok: false, content: `Tool "${call.name}" is not allowed by the selected agent tool policy or is unavailable.`, summary: 'tool not allowed' });
    }
    if (call.name === DELEGATE_TOOL.name) {
      if (this.deps.config.subagentsEnabled === false || this.deps.delegated) {
        return finish({ ok: false, content: SUBAGENT_DISABLED, summary: 'subagent disabled' });
      }
      let args: Record<string, unknown>;
      try { args = parseToolArguments(call.arguments); } catch (err) {
        return finish({ ok: false, content: `Invalid delegation arguments: ${(err as Error).message}`, summary: 'bad arguments' });
      }
      if (typeof args.task !== 'string' || !args.task.trim() || (args.context !== undefined && typeof args.context !== 'string')) {
        return finish({ ok: false, content: 'Delegation requires a non-empty task string and an optional context string.', summary: 'bad arguments' });
      }
      const safeTools = createDefaultTools().filter((tool) => SUBAGENT_READ_TOOLS.has(tool.name) &&
        allowedTools.has(tool.name) && this.registry.get(tool.name) === tool);
      if (!safeTools.length) return finish({ ok: false, content: SUBAGENT_NO_READ_TOOLS, summary: 'no read tools' });
      const child = new HarnessSession({
        host, provider: this.deps.provider, config: { ...this.deps.config, subagentsEnabled: false },
        registry: new ToolRegistry(safeTools),
        delegated: { selected, policySpecs, allowed: allowedTools },
      });
      const abortChild = () => child.cancel();
      signal.addEventListener('abort', abortChild, { once: true });
      const issues: string[] = [];
      const filesRead: string[] = [];
      const searchQueries: string[] = [];
      const evidenceQuotes: string[] = [];
      const toolArgs = new Map<string, Record<string, unknown>>();
      const delegation = ++this.subagentSequence;
      onEvent({ type: 'notice', level: 'info', message: 'Subagent started a read-only investigation with separate context.' });
      onEvent({ type: 'subagent-progress' });
      try {
        if (signal.aborted) return finish({ ok: false, content: CANCELLED_TOOL_RESULT, summary: 'cancelled' });
        const prompt = `Delegated task: ${automaticTask ?? args.task.trim()}${typeof args.context === 'string' && args.context.trim() ? `\n\nRelevant context supplied by the parent:\n${args.context.trim()}` : ''}\n\nReturn findings with relevant file paths and evidence, and explicitly identify uncertainties or unverified details.`;
        const result = await child.runTask(prompt, (event) => {
          if (event.type === 'compaction-trace') onEvent({ type: 'compaction-trace', trace: event.trace, source: 'subagent' });
          if (event.type === 'compaction-progress') {
            const p = event.progress;
            onEvent({ type: 'subagent-progress', detail: p ? `Compacting · request ${p.request}, attempt ${p.attempt} · ${p.phase === 'waiting' ? 'waiting for provider' : p.phase}` : 'Read-only investigation' });
          }
          if (event.type === 'step') onEvent({ type: 'subagent-progress', step: event.index });
          if (event.type === 'tool-start') onEvent({ type: 'subagent-progress', tool: event.name });
          if (event.type === 'tool-end') onEvent({ type: 'subagent-progress' });
          if (event.type === 'tool-end' && !event.ok) issues.push(`${event.name}: ${event.summary}`);
          if (event.type === 'notice' && (event.level === 'warn' || event.level === 'error')) issues.push(event.message);
          if (event.type === 'assistant-delta' || event.type === 'assistant' || event.type === 'thinking-delta' ||
              event.type === 'thinking' || event.type === 'tool-start' || event.type === 'tool-end' || event.type === 'notice') {
            onEvent({ type: 'subagent-event', id: call.id, delegation, event });
          }
          // Capture tool arguments at start so we can report structured evidence at end.
          if (event.type === 'tool-start' && typeof event.args === 'object' && event.args !== null) {
            toolArgs.set(event.id, event.args as Record<string, unknown>);
          }
          // Collect structured evidence from successful read-only tool calls.
          if (event.type === 'tool-end' && event.ok) {
            const args = toolArgs.get(event.id);
            if (event.name === 'read_file' && args && typeof args.path === 'string') {
              if (!filesRead.includes(args.path)) filesRead.push(args.path);
            } else if (event.name === 'read_file' && event.relPath && !filesRead.includes(event.relPath)) {
              filesRead.push(event.relPath);
            }
            if (event.name === 'search_text' && args && typeof args.pattern === 'string') {
              if (!searchQueries.includes(args.pattern)) searchQueries.push(args.pattern);
            }
            if (event.name === 'read_file' && typeof event.detail === 'string' && event.detail.length > 0) {
              const quote = event.detail.slice(0, 200);
              if (quote && !evidenceQuotes.includes(quote)) evidenceQuotes.push(quote);
            }
          }
        });
        this.cumulativeUsage = mergeUsage(this.cumulativeUsage, result.usage);
        onEvent({ type: 'usage', step, usage: result.usage, cumulative: { ...this.cumulativeUsage } });
        const history = child.transcript;
        let afterTool = history.length - 1;
        while (afterTool >= 0 && history[afterTool].role !== 'tool') afterTool--;
        const answer = history.slice(afterTool + 1).filter((message) => message.role === 'assistant' && !message.toolCalls?.length)
          .map((message) => message.content.trim()).filter(Boolean).join('\n\n');
        const issueText = issues.length ? `\nSubagent warnings or failed tools:\n${issues.map((issue) => `- ${issue}`).join('\n')}` : '';
        // Build a structured evidence block so the parent can verify findings
        // without relying solely on the child's summary.
        const evidenceLines: string[] = [];
        if (filesRead.length) evidenceLines.push(`Files read: ${filesRead.join(', ')}`);
        if (searchQueries.length) evidenceLines.push(`Search queries: ${searchQueries.join(', ')}`);
        if (evidenceQuotes.length) {
          evidenceLines.push('Evidence quotes:');
          for (const quote of evidenceQuotes) evidenceLines.push(`- ${quote}`);
        }
        const evidenceBlock = evidenceLines.length ? `\n\nSubagent evidence:\n${evidenceLines.join('\n')}` : '';
        if (signal.aborted) return finish({ ok: false, content: 'Subagent cancelled.', summary: 'subagent cancelled' });
        if (result.outcome !== 'complete') {
          return finish({ ok: false, content: `Subagent ${result.outcome}: ${result.summary}${answer ? `\nPartial response (not a completed handoff):\n${answer}` : ''}${issueText}${evidenceBlock}`, summary: `subagent ${result.outcome}` });
        }
        if (!answer) return finish({ ok: false, content: `Subagent returned no final findings.${issueText}${evidenceBlock}`, summary: 'empty subagent response' });
        return finish({ ok: true, content: `Subagent findings (unverified handoff):\n${answer}${issueText}${evidenceBlock}`, summary: issues.length ? 'subagent finished with warnings' : 'subagent finished' });
      } finally {
        signal.removeEventListener('abort', abortChild);
      }
    }
    const tool = this.registry.get(call.name);
    if (!tool) {
      return finish({
        ok: false,
        content: `Unknown tool "${call.name}". Available tools: ${this.registry.names().join(', ')}.`,
        summary: 'unknown tool',
      });
    }

    let args: Record<string, unknown>;
    try {
      args = parseToolArguments(call.arguments);
    } catch (err) {
      return finish({
        ok: false,
        content: `Arguments for "${call.name}" were not valid JSON (${(err as Error).message}). Call it again with a single valid JSON object.`,
        summary: 'bad arguments',
      });
    }

    if (createDefaultTools().includes(tool)) {
      const issue = validateBuiltinArguments(tool.parameters, args);
      if (issue) return finish({ ok: false, content: `Invalid arguments for "${call.name}": ${issue} No tool was run.`, summary: 'bad arguments' });
    }

    // A tool timeout must cancel only this call, not the entire task. Compose a
    // per-call controller with the task signal: user cancellation still stops
    // the tool, but one slow tool cannot abort every remaining step.
    const toolAbort = new AbortController();
    const toolSignal = toolAbort.signal;
    const abortWithTask = (): void => toolAbort.abort();
    if (signal.aborted) abortWithTask();
    else signal.addEventListener('abort', abortWithTask, { once: true });

    const context: ToolContext = {
      root: host.workspaceRoot,
      host,
      config: this.deps.config,
      checkpoints: this.checkpoints,
      signal: toolSignal,
      outputTokenBudget,
      taskList: this.taskList,
      approval: async (req: ApprovalRequest): Promise<ApprovalDecision> => {
        onEvent({ type: 'status', status: 'approval' });
        let decision: ApprovalDecision = 'reject';
        try {
          decision = await host.requestApproval(req);
        } catch (err) {
          host.log('warn', `approval request failed: ${(err as Error).message}`);
          decision = 'reject';
        }
        onEvent({ type: 'approval', id: call.id, phase: 'resolved', request: req, decision });
        onEvent({ type: 'status', status: 'executing' });
        return decision;
      },
    };

    const timeoutMs = this.deps.config.toolTimeoutMs || 0;
    let timeoutId: NodeJS.Timeout | undefined;

    const runWithTimeout = (): Promise<ToolResult> => {
      if (timeoutMs <= 0) return tool.run(args, context);
      return new Promise<ToolResult>((resolve, reject) => {
        timeoutId = setTimeout(() => {
          // Cancel only this tool call; the shared task signal stays intact.
          toolAbort.abort();
          reject(new Error(`Tool "${call.name}" timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        tool.run(args, context).then(resolve, reject);
      });
    };

    try {
      const result = timeoutMs > 0 ? await runWithTimeout() : await tool.run(args, context);
      return finish(result);
    } catch (err) {
      const message = (err as Error).message;
      const timedOut = message.includes('timed out after');
      host.log(timedOut ? 'warn' : 'error', `tool ${call.name} ${timedOut ? 'timed out' : 'threw'}: ${message}`);
      return finish({
        ok: false,
        content: timedOut
          ? `Tool "${call.name}" timed out after ${timeoutMs} ms. The operation was cancelled.`
          : `Tool "${call.name}" failed: ${message}`,
        summary: timedOut ? `timeout after ${timeoutMs} ms` : `error: ${message.slice(0, 80)}`,
      });
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      signal.removeEventListener('abort', abortWithTask);
      // Broadcast the current task list so the panel strip stays in sync,
      // even when the call failed (e.g. unknown task item id).
      if ((call.name === 'task_list' || call.name === 'task_decompose') && this.taskList) {
        onEvent({ type: 'task-list', items: this.taskList.list() });
      }
      // Task list approval is one-time per session: task_decompose modifying
      // the list does not require re-approval once the user has approved.
    }
  }
}

/** Shallow, non-coercing checks for built-ins; custom and MCP schemas remain untouched. */
function validateBuiltinArguments(schema: import('./types').JsonSchema, args: Record<string, unknown>): string | undefined {
  for (const field of schema.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(args, field) || args[field] === undefined || args[field] === null) return `required field "${field}" is missing.`;
  }
  for (const [name, spec] of Object.entries(schema.properties ?? {})) {
    const value = args[name];
    if (value === undefined || value === null || !spec.type) continue;
    const valid = spec.type === 'array' ? Array.isArray(value) : spec.type === 'object' ? typeof value === 'object' && !Array.isArray(value) :
      spec.type === 'integer' ? typeof value === 'number' && Number.isInteger(value) : typeof value === spec.type;
    if (!valid) return `field "${name}" must be ${spec.type}.`;
    if (spec.enum && !spec.enum.includes(value)) return `field "${name}" must be one of ${spec.enum.map(String).join(', ')}.`;
  }
  return undefined;
}

/** Tolerant JSON parsing for model-produced tool arguments. */
export function parseToolArguments(raw: string): Record<string, unknown> {
  const text = (raw ?? '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    if (typeof parsed === 'string') return { value: parsed };
    throw new Error('expected a JSON object');
  } catch (err) {
    // Some models wrap the object in a markdown fence or add prose around it.
    const match = text.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]) as Record<string, unknown>;
      } catch {
        /* fall through */
      }
    }
    throw new Error((err as Error).message);
  }
}

function mergeUsage(a: Usage, b: Usage): Usage {
  const inputTokens = (a.inputTokens ?? 0) + (b.inputTokens ?? 0);
  const outputTokens = (a.outputTokens ?? 0) + (b.outputTokens ?? 0);
  const totalTokens = (a.totalTokens ?? ((a.inputTokens ?? 0) + (a.outputTokens ?? 0))) +
    (b.totalTokens ?? ((b.inputTokens ?? 0) + (b.outputTokens ?? 0)));
  const cachedTokens = (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0);
  return {
    inputTokens: inputTokens || undefined,
    outputTokens: outputTokens || undefined,
    totalTokens: totalTokens || undefined,
    cachedTokens: cachedTokens || undefined,
  };
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [truncated: ${text.length - max} more characters]`;
}

/**
 * Hard cap on tool-result text stored in history. Keeps the head (context)
 * and tail (often where errors/results land) and notes how much was omitted.
 */
const MAX_TOOL_RESULT_CHARS = 40_000;
function capToolResult(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  const head = Math.floor(MAX_TOOL_RESULT_CHARS * 0.75);
  const tail = MAX_TOOL_RESULT_CHARS - head;
  const omitted = text.length - MAX_TOOL_RESULT_CHARS;
  return `${text.slice(0, head)}\n\u2026 [tool output truncated: ${omitted} characters omitted] \u2026\n${text.slice(text.length - tail)}`;
}

/** True when the provider stopped because the reply ran out of output budget. */
function isTruncated(finishReason: string | undefined): boolean {
  return finishReason === 'length' || finishReason === 'max_tokens';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}


export function defaultHarnessConfig(): HarnessConfig {
  return DEFAULT_CONFIG;
}
