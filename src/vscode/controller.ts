import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'node:crypto';
import * as cp from 'child_process';
import * as vscode from 'vscode';
import { HarnessSession, withDelegationSpec } from '../core/agent';
import { estimateMessagesTokens } from '../core/compaction';
import { agentFilesSummary, discoverAgentFiles, selectAgentFiles, type AgentFilesResult } from '../core/agentFiles';
import { buildSystemPrompt, summarizeDiagnostics } from '../core/prompt';
import { apiKeyFromEnv, createProvider } from '../core/providers';
import {
  createDefaultTools,
  ToolRegistry,
  getRunningCommands,
  getRunningCommandOutput,
  killRunningCommand,
  killAllRunningCommands,
  clearRunningCommandsChangeHandler,
  setRunningCommandsChangeHandler,
  getDetachedProcesses,
  killDetachedProcess,
  killAllDetachedProcesses,
  type RunningCommandInfo,
} from '../core/tools';
import { resolveAgentToolPolicy } from '../core/toolPolicy';
import { McpManager, sanitizeMcpServers } from '../core/tools/mcp';
import {
  loadMcpConfigFiles,
  mergeMcpServers,
  type McpConfigError,
  type McpConfigSource,
  type McpFileConfig,
  type McpInputSpec,
} from '../core/tools/mcpConfig';
import { normalizeImages, toDataUrl, type RawImageInput } from '../core/images';
import {
  DEFAULT_CONFIG,
  resolveConfig,
  type ApprovalRequest,
  type AgentInstructionFile,
  type ChatMessage,
  type CompactionProgress,
  type CompactionTraceEvent,
  type ImageAttachment,
  type HarnessConfig,
  type McpServerConfig,
  type HarnessEvent,
  type TaskItem,
  type TaskOutcome,
  type Usage,
  type WorkspaceContext,
} from '../core/types';
import { CHAT_ARCHIVE_FORMAT, CHAT_ARCHIVE_VERSION, MAX_CHAT_ARCHIVE_BYTES, parseChatArchive, type ChatArchive } from './chatArchive';
import type { ApprovalService } from './host';
import { BrowserManager } from '../core/tools/browserTool';
import { createBrowserToolInvoker } from './browserToolInvoker';
import { VsCodeHost } from './host';
import type { Logger } from './log';
import type { ProposalStore } from './proposals';
import { showProposalDiff } from './proposals';
import { CopilotProvider, COPILOT_UNAVAILABLE_MESSAGE } from './copilotProvider';

/** An attachment as the webview renders it: data URL plus a label. */
export interface TranscriptImage {
  name?: string;
  mediaType: string;
  dataUrl: string;
  bytes?: number;
}

export type TranscriptItem = (
  | { id: string; kind: 'user'; text: string; images?: TranscriptImage[] }
  | { id: string; kind: 'assistant'; text: string; final: boolean; streaming?: boolean }
  | {
      id: string;
      kind: 'thinking';
      text: string;
      streaming: boolean;
      durationMs?: number;
      startedAt?: number;
    }
  | {
      id: string;
      kind: 'tool';
      toolCallId: string;
      name: string;
      args: string;
      status: 'running' | 'ok' | 'failed';
      startedAt?: number;
      summary?: string;
      detail?: string;
      durationMs?: number;
      relPath?: string;
    }
  | { id: string; kind: 'approval'; approvalId: string; request: ApprovalRequest; decision?: 'apply' | 'reject'; interrupted?: boolean }
  | { id: string; kind: 'notice'; level: 'info' | 'warn' | 'error'; message: string }
  | { id: string; kind: 'done'; reason: TaskOutcome; summary: string; filesChanged: string[]; usage?: Usage; tokensPerSecond?: number }
) & { source?: 'subagent'; parentToolCallId?: string };

/** What the agent is doing right now, for the live activity strip. */
export interface Activity {
  status: 'idle' | 'thinking' | 'executing' | 'approval' | 'compacting' | 'subagent';
  step: number;
  maxSteps: number;
  /** Tool currently executing, if any. */
  tool: string | null;
  /** Human-readable detail, e.g. the command or file being worked on. */
  detail: string | null;
  /** Epoch ms when the current phase began (drives the elapsed timer). */
  startedAt: number;
  /** Epoch ms when the whole task began. */
  taskStartedAt: number;
}

/** In-memory only: these diagnostics are never added to exported or saved chats. */
export interface CompactionTraceEntry {
  request: number;
  attempt: number;
  source: 'main' | 'subagent';
  provider: string;
  model: string;
  maxTokens: number;
  streaming: boolean;
  prompt: string;
  images: Array<{ name?: string; mediaType: string }>;
  imageCount: number;
  response: string;
  reasoning: string;
  status: 'waiting' | 'receiving' | 'reasoning' | 'finished' | 'failed' | 'cancelled';
  startedAt: number;
  finishedAt?: number;
  finishReason?: string;
  streamComplete?: boolean;
  usage?: Usage;
  toolCalls?: string;
}

export interface UiState {
  status: 'idle' | 'thinking' | 'executing' | 'approval' | 'running';
  busy: boolean;
  step: number;
  maxSteps: number;
  provider: string;
  model: string;
  workspace: string;
  editPolicy: string;
  commandPolicy: string;
  keyPresent: boolean;
  toolCount: number;
  /** Whether model output is streamed into the panel. */
  stream: boolean;
  /** Whether the model's reasoning stream is shown in its own lane. */
  showThinking: boolean;
  /** Token usage */
  usage?: Usage;
  cumulativeUsage?: Usage;
  tokensPerSecond?: number;
  contextTokens?: number;
  contextWindow?: number;
  contextPercent?: number;
  contextBreakdown?: import('../core/types').ContextBreakdown | null;
  serverSideCompactionCount?: number;
  /** MCP */
  mcpEnabled?: boolean;
  mcpServers?: number;
  mcpToolCount?: number;
  mcpConfigured?: number;
  mcpSources?: McpConfigSource[];
  /** Agent instruction files active for the next task (after any pinned selection). */
  agentFiles?: AgentInstructionFile[];
  agentFilesEnabled?: boolean;
  /** Active file count (what the panel chip shows first). */
  agentFilesCount?: number;
  /** Files discovery found, before the pinned selection was applied. */
  agentFilesAvailable?: number;
  /** Pinned display paths, or absent when every discovered file is used. */
  agentSelection?: string[];
}

/** What the panel's agents dialog renders: every discovered file and the pin. */
export interface AgentSettingsSnapshot {
  enabled: boolean;
  /** Pinned display paths, or null when everything discovered is used. */
  selection: string[] | null;
  /** Discovered files, in prompt order. */
  files: Array<{
    displayPath: string;
    scope: string;
    origin: 'user' | 'workspace';
    bytes: number;
    truncated: boolean;
    /** True when this file is part of the current selection. */
    active: boolean;
  }>;
  /** Number of files discovered. */
  available: number;
  /** Set when nothing was found, so the dialog can offer to create a file. */
  root: string;
}

/** workspaceState key holding the pinned instruction files (per workspace). */
const AGENT_SELECTION_KEY = 'codingHarness.agentSelection';

/** Live status of one configured MCP server, shown in the settings dialog. */
export interface McpServerStatus {
  running: boolean;
  tools: number;
  error?: string;
}

/** What the panel's MCP dialog renders: settings as stored plus live status. */
export interface McpSettingsSnapshot {
  enabled: boolean;
  timeoutMs: number;
  /** Servers stored in `codingHarness.mcp.servers` (editable in the dialog). */
  servers: Record<string, McpServerConfig>;
  status: Record<string, McpServerStatus>;
  supportsWorkspace: boolean;
  /** Servers defined by config files; read-only in the dialog. */
  fileServers?: Record<string, McpServerConfig>;
  sources?: McpConfigSource[];
  errors?: McpConfigError[];
  loadFromFiles?: boolean;
}

const MAX_ITEMS = 400;
const MAX_SUBAGENT_ITEMS = 120;
const MAX_SUBAGENT_TEXT = 48_000;
const SUBAGENT_TRUNCATED = '\n… [subagent display truncated]';
function capSubagentText(text: string): string {
  return text.length > MAX_SUBAGENT_TEXT ? text.slice(0, MAX_SUBAGENT_TEXT) + SUBAGENT_TRUNCATED : text;
}
const CHAT_FILE = 'current-chat.json';
const CHAT_SAVE_DELAY_MS = 1500;
const CHAT_STORAGE_LIMIT_MESSAGE = 'Chat exceeds the 512 MB storage limit; start a new conversation to continue saving.';

interface ChatSaveLocation {
  directory: vscode.Uri;
  file: vscode.Uri;
  key: string;
}

interface ChatSaveSettings {
  enabled: boolean;
  location?: ChatSaveLocation;
  error?: string;
}

/**
 * Owns the agent session and translates core events into renderable UI items.
 * The webview is a thin renderer; everything else lives here so the same
 * controller can drive the commands, the view and future UIs.
 */
export class HarnessController {
  private session?: HarnessSession;
  private host?: VsCodeHost;
  private mcpManager?: McpManager;
  /** Bridge to VS Code's integrated browser tools for browser_tool automation. */
  private browserManager?: BrowserManager;
  /** Last loaded MCP config files (kept for the dialog and state). */
  private mcpFileConfig?: McpFileConfig;
  /** Signature of the servers the running manager was started with. */
  private mcpSignature?: string;
  private configuredMcpServers: Record<string, McpServerConfig> = {};
  /** Instruction files discovered for the most recent task/refresh. */
  private lastAgentFiles?: AgentFilesResult;
  /** Values already entered for `${input:…}` MCP placeholders (per session). */
  private readonly mcpInputCache = new Map<string, string>();
  private agentNoticeShown = false;
  private items: TranscriptItem[] = [];
  /** Child display is transient and never enters chat saves or exports. */
  private readonly subagentItemIds = new Set<string>();
  /** Restored before the first session is created, then handed to the agent. */
  private restoredHistory: ChatMessage[] = [];
  private restoredOriginalHistory: ChatMessage[] = [];
  /** Latest task-list items, persisted in the chat archive and shown in the strip. */
  private taskListItems: TaskItem[] = [];
  private restoredOriginalComplete = true;
  private readonly ready: Promise<void>;
  private chatSaveSettings: ChatSaveSettings;
  /** Invalidates queued writes when saving is disabled or the destination changes. */
  private chatSaveGeneration = 0;
  private saveTimer?: NodeJS.Timeout;
  private saveQueue: Promise<void> = Promise.resolve();
  private chatRevision = 0;
  private savedChatRevision = 0;
  private saveErrorNotified = false;
  private cancelPendingStart = false;
  private readonly listeners = new Set<(message: unknown) => void>();
  /** Throttled streaming buffers, keyed by assistant message id. */
  private readonly streams = new Map<string, { timer?: NodeJS.Timeout }>();
  private compactionTrace: CompactionTraceEntry[] = [];
  private compactionTraceDropped = 0;
  private compactionTraceTimer?: NodeJS.Timeout;
  private activity: Activity = {
    status: 'idle',
    step: 0,
    maxSteps: 0,
    tool: null,
    detail: null,
    startedAt: 0,
    taskStartedAt: 0,
  };
  private state: UiState = {
    status: 'idle',
    busy: false,
    step: 0,
    maxSteps: 0,
    provider: 'openai',
    model: 'gpt-4o-mini',
    workspace: '',
    editPolicy: 'ask',
    commandPolicy: 'auto-safe',
    keyPresent: false,
    toolCount: 0,
    stream: true,
    showThinking: true,
    usage: { totalTokens: 0 },
    cumulativeUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    tokensPerSecond: 0,
    contextTokens: 0,
    contextWindow: 128000,
    contextPercent: 0,
    serverSideCompactionCount: 0,
    mcpEnabled: false,
    mcpServers: 0,
    mcpToolCount: 0,
    mcpConfigured: 0,
    mcpSources: [],
    agentFiles: [],
    agentFilesEnabled: true,
    agentFilesCount: 0,
    agentFilesAvailable: 0,
  };
  private cumulativeUsage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  private lastTokensPerSecond = 0;
  /** Pinned instruction files; absent means "everything discovered". */
  private agentSelection?: string[];
  /** Approval requests currently shown as webview cards, keyed by ApprovalService id. */
  private readonly liveApprovals = new Map<string, ApprovalRequest>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: Logger,
    private readonly approvals: ApprovalService,
    private readonly proposals: ProposalStore,
  ) {
    // The pin is a workspace preference, so it survives a window reload but
    // does not leak into other repositories the way a global setting would.
    const stored = HarnessController.arrayOfStrings(this.context.workspaceState?.get(AGENT_SELECTION_KEY));
    if (stored && stored.length > 0) this.agentSelection = stored;
    this.chatSaveSettings = this.readChatSaveSettings();
    this.ready = this.restoreSavedChat();
    // browser_tool drives VS Code's own integrated browser through the
    // built-in language model tools. No browser runtime is bundled here.
    this.browserManager = new BrowserManager(createBrowserToolInvoker(), (level, message) => this.log[level](message));
    // Register cleanup on extension deactivation (guarded for test contexts without subscriptions).
    if (context.subscriptions) {
      context.subscriptions.push(new vscode.Disposable(() => {
        void this.browserManager?.close();
      }));
    }

    // Wire running-commands change notifications so the webview UI stays in
    // sync with the backend process registry without requiring manual refresh.
    // Uses 'running-commands-update' (not 'running-commands') so the frontend
    // updates its local array without popping the modal on every change.
    setRunningCommandsChangeHandler(() => {
      this.post({ type: 'running-commands-update', commands: getRunningCommands() });
    });
  }

  /* ------------------------------------------------------------- wiring */

  onUiMessage(listener: (message: unknown) => void): vscode.Disposable {
    this.listeners.add(listener);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  private post(message: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch (err) {
        this.log.warn(`webview post failed: ${(err as Error).message}`);
      }
    }
  }

  getTranscript(): TranscriptItem[] {
    return this.items;
  }

  getTaskListItems(): TaskItem[] {
    // Read from the session store as the single source of truth.
    if (this.session?.taskListStore) return [...this.session.taskListStore.list()];
    return [...this.taskListItems];
  }

  getState(): UiState {
    return { ...this.state };
  }

  getActivity(): Activity {
    return { ...this.activity };
  }

  get isBusy(): boolean {
    return this.state.busy;
  }

  /** Wait for workspace storage before displaying or modifying the chat. */
  whenReady(): Promise<void> {
    return this.ready;
  }

  /* -------------------------------------------------------- chat storage */

  /** Show the actual extension-host path without exposing chat contents. */
  async showChatStorageLocation(): Promise<void> {
    await this.whenReady();
    const settings = this.readChatSaveSettings();
    if (!settings.enabled) {
      void vscode.window.showInformationMessage('Automatic chat saving is disabled. Previously saved files are not deleted.');
    } else if (settings.error || !settings.location) {
      void vscode.window.showWarningMessage(settings.error ?? 'No chat storage location is available until a workspace is open.');
    } else {
      const file = settings.location.file.fsPath;
      const choice = await vscode.window.showInformationMessage(`Coding Harness chat and originalHistory are stored in: ${file}`, 'Copy Path');
      if (choice === 'Copy Path') await vscode.env.clipboard.writeText(file);
    }
  }

  /** Resolve paths on the extension host, preserving the workspace's remote filesystem. */
  private readChatSaveSettings(): ChatSaveSettings {
    const config = vscode.workspace.getConfiguration('codingHarness');
    const enabledSetting = config.get<unknown>('chat.saveEnabled');
    if (enabledSetting !== undefined && typeof enabledSetting !== 'boolean') {
      // Fail closed if settings.json contains an invalid value such as "false".
      return { enabled: false, error: 'chat.saveEnabled must be true or false.' };
    }
    const enabled = enabledSetting ?? true;
    if (!enabled) return { enabled: false };
    const folderSetting = config.get<unknown>('chat.saveFolder');
    if (folderSetting !== undefined && typeof folderSetting !== 'string') {
      return { enabled, error: 'chat.saveFolder must be a folder path string.' };
    }
    const folder = (folderSetting ?? '').trim();

    if (!folder) {
      const directory = this.context.storageUri;
      if (!directory) return { enabled }; // No workspace storage in an empty window.
      const file = vscode.Uri.joinPath(directory, CHAT_FILE);
      return { enabled, location: { directory, file, key: file.toString() } };
    }

    const workspace = vscode.workspace.workspaceFolders?.[0];
    if (!workspace) return { enabled }; // Tasks require an open folder or workspace.
    try {
      if (folder.includes('\0')) throw new Error('The chat save folder contains a null character.');
      let expanded = folder;
      if (folder === '~') expanded = os.homedir();
      else if (/^~[\\/]/.test(folder)) expanded = path.join(os.homedir(), folder.slice(2).replace(/[\\/]/g, path.sep));

      let directory: vscode.Uri;
      if (path.isAbsolute(expanded)) {
        const fileUri = vscode.Uri.file(path.normalize(expanded));
        // In a remote workspace the path is on the remote extension host,
        // not the machine running the VS Code UI.
        directory = workspace.uri.scheme === 'file' ? fileUri : workspace.uri.with({ path: fileUri.path });
      } else {
        directory = vscode.Uri.joinPath(workspace.uri, expanded.replace(/\\/g, '/'));
      }
      // A shared save folder must not make different workspaces share a chat.
      // A saved multi-root workspace is identified by its .code-workspace URI.
      const workspaceId = (vscode.workspace.workspaceFile ?? workspace.uri).toString();
      const digest = createHash('sha256').update(workspaceId).digest('hex').slice(0, 24);
      const file = vscode.Uri.joinPath(directory, `coding-harness-chat-${digest}.json`);
      return { enabled, location: { directory, file, key: file.toString() } };
    } catch (error) {
      return { enabled, error: String(error) };
    }
  }

  private sameChatSaveSettings(a: ChatSaveSettings, b: ChatSaveSettings): boolean {
    return a.enabled === b.enabled && a.location?.key === b.location?.key && a.error === b.error;
  }

  private reportChatSaveSettingsError(error: string): void {
    this.log.warn(`invalid chat saving settings: ${error}`);
    void vscode.window.showWarningMessage('Coding Harness could not use the chat saving settings. Check the settings and the Coding Harness log.');
  }

  private async restoreSavedChat(): Promise<void> {
    // Settings can change while the file is being read. Never restore an old
    // destination, or restore anything after the user has opted out.
    for (;;) {
      const settings = this.chatSaveSettings;
      if (settings.error) this.reportChatSaveSettingsError(settings.error);
      if (!settings.enabled || !settings.location) return;
      let bytes: Uint8Array | undefined;
      let readError: unknown;
      try {
        bytes = await vscode.workspace.fs.readFile(settings.location.file);
      } catch (error) {
        readError = error;
      }
      const latest = this.readChatSaveSettings();
      if (!this.sameChatSaveSettings(settings, latest)) {
        this.chatSaveSettings = latest;
        this.chatSaveGeneration++;
        continue;
      }
      try {
        if (readError) throw readError;
        if (bytes!.byteLength > MAX_CHAT_ARCHIVE_BYTES) throw new Error('Chat exceeds the 512 MB storage limit.');
        const archive = parseChatArchive(Buffer.from(bytes!).toString('utf8'));
        const interrupted = this.applyChatArchive(archive);
        // Replace transient running/approval states with their interrupted forms.
        if (interrupted) this.scheduleChatSave();
        this.log.info('restored the current workspace conversation');
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'FileNotFound' || code === 'ENOENT') return;
        this.log.warn(`could not restore chat: ${(error as Error).message}`);
        void vscode.window.showWarningMessage('Coding Harness could not restore the saved chat. See the Coding Harness log for details.');
      }
      return;
    }
  }

  /** Apply saving preferences without replacing the live conversation. */
  private async refreshChatSaveSettings(): Promise<void> {
    await this.whenReady();
    const next = this.readChatSaveSettings();
    if (this.sameChatSaveSettings(this.chatSaveSettings, next)) return;
    this.chatSaveSettings = next;
    this.chatSaveGeneration++;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (next.error) this.reportChatSaveSettingsError(next.error);
    if (!next.enabled || !next.location) {
      await this.saveQueue;
      return;
    }

    const changed = this.chatRevision !== this.savedChatRevision;
    const hasChat = this.items.length > 0 || this.restoredHistory.length > 0 || Boolean(this.session?.transcript.length);
    if (hasChat || changed) {
      // The current chat wins when enabling saving or moving to another folder.
      // Old files are deliberately left in place; do not load a different chat.
      this.savedChatRevision = -1;
      this.scheduleChatSave();
      await this.persistChat();
    } else {
      // Opening settings alone must not overwrite an existing or unreadable file.
      this.savedChatRevision = this.chatRevision;
      await this.saveQueue;
    }
  }

  private isCurrentChatSave(location: ChatSaveLocation, generation: number): boolean {
    if (generation !== this.chatSaveGeneration || !this.chatSaveSettings.enabled || this.chatSaveSettings.location?.key !== location.key) return false;
    // Also consult the actual configuration in case the settings event is
    // still waiting to run while a filesystem operation is in flight.
    const latest = this.readChatSaveSettings();
    return latest.enabled && latest.location?.key === location.key;
  }

  private currentChatArchive(): ChatArchive {
    return {
      format: CHAT_ARCHIVE_FORMAT,
      version: CHAT_ARCHIVE_VERSION,
      savedAt: new Date().toISOString(),
      inProgress: this.state.busy,
      items: this.items.filter((item) => !this.subagentItemIds.has(item.id)),
      history: this.session ? this.session.conversationSnapshot : this.restoredHistory,
      originalHistory: this.session ? this.session.originalConversationSnapshot : this.restoredOriginalHistory,
      originalHistoryComplete: this.session ? this.session.isOriginalConversationComplete : this.restoredOriginalComplete,
      taskList: this.taskListItems,
      usage: this.session ? this.session.usage : this.cumulativeUsage,
    };
  }

  /** Recovered cards are historical: no interrupted tool or approval can resume. */
  private applyChatArchive(archive: ChatArchive): boolean {
    let interrupted = archive.inProgress;
    this.subagentItemIds.clear();
    this.items = archive.items.map((item): TranscriptItem => {
      if (item.kind === 'assistant' && item.streaming) {
        interrupted = true;
        return { ...item, streaming: false };
      }
      if (item.kind === 'thinking' && item.streaming) {
        interrupted = true;
        return { ...item, streaming: false };
      }
      if (item.kind === 'tool' && item.status === 'running') {
        interrupted = true;
        return { ...item, status: 'failed', summary: 'Interrupted', detail: item.detail || 'The task stopped before this tool finished.' };
      }
      if (item.kind === 'approval' && !item.decision && !item.interrupted) {
        interrupted = true;
        return { ...item, interrupted: true };
      }
      return item;
    });
    if (interrupted) {
      this.items.push({
        id: this.id(),
        kind: 'notice',
        level: 'warn',
        message: 'The previous task was interrupted. Its saved progress is shown above; send a follow-up to continue.',
      });
    }
    this.trimItems();
    this.cumulativeUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, ...archive.usage };
    this.lastTokensPerSecond = 0;
    const original = archive.originalHistory ?? archive.history;
    const originalComplete = !interrupted && (archive.originalHistoryComplete ?? (archive.history.length === 0));
    const incompleteNotice = 'Original conversation history may be incomplete because this chat predates archival or was interrupted.';
    if (!originalComplete && !this.items.some((item) => item.kind === 'notice' && item.message === incompleteNotice)) {
      this.items.push({ id: randomUUID(), kind: 'notice', level: 'warn', message: incompleteNotice });
      this.trimItems();
    }
    if (this.session) {
      this.session.reset(); // Checkpoints and live approvals do not belong to the imported chat.
      this.session.restoreConversation(archive.history, this.cumulativeUsage, original, originalComplete);
      this.session.restoreTaskList(archive.taskList ?? []);
      this.restoredHistory = [];
      this.restoredOriginalHistory = [];
      this.restoredOriginalComplete = true;
    } else {
      this.restoredHistory = [...archive.history];
      this.restoredOriginalHistory = [...original];
      this.restoredOriginalComplete = originalComplete;
    }
    this.taskListItems = archive.taskList ?? [];
    const contextTokens = estimateMessagesTokens(archive.history);
    const contextWindow = this.readConfig().compaction.contextWindowTokens;
    this.state = {
      ...this.state,
      status: 'idle',
      busy: false,
      step: 0,
      usage: { ...this.cumulativeUsage },
      cumulativeUsage: { ...this.cumulativeUsage },
      tokensPerSecond: 0,
      contextTokens,
      contextWindow,
      contextBreakdown: null,
      contextPercent: contextWindow > 0 ? (contextTokens / contextWindow) * 100 : 0,
    };
    this.activity = { status: 'idle', step: 0, maxSteps: 0, tool: null, detail: null, startedAt: 0, taskStartedAt: 0 };
    return interrupted;
  }

  private scheduleChatSave(): void {
    // Track edits even when saving is disabled (e.g. to protect imports from
    // concurrent changes and to persist a reset if saving is later enabled).
    this.chatRevision++;
    if (!this.chatSaveSettings.enabled || !this.chatSaveSettings.location || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.persistChat();
    }, CHAT_SAVE_DELAY_MS);
  }

  /** Serialize writes so an older streaming snapshot can never overwrite a newer one. */
  private async persistChat(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    await this.whenReady();
    const location = this.chatSaveSettings.location;
    const generation = this.chatSaveGeneration;
    if (!location || !this.isCurrentChatSave(location, generation) || this.chatRevision === this.savedChatRevision) {
      // Do not overwrite an unreadable saved file when the chat has not changed.
      await this.saveQueue;
      return;
    }
    const write = this.saveQueue.then(async () => {
      // Capture only when the previous write is done. Bursts of streaming
      // updates then coalesce instead of queuing large image-filled buffers.
      if (!this.isCurrentChatSave(location, generation) || this.chatRevision === this.savedChatRevision) return;
      const revision = this.chatRevision;
      const data = Buffer.from(JSON.stringify(this.currentChatArchive()), 'utf8');
      if (data.byteLength > MAX_CHAT_ARCHIVE_BYTES) throw new Error(CHAT_STORAGE_LIMIT_MESSAGE);
      const temp = vscode.Uri.joinPath(location.directory, `.current-chat-${randomUUID()}.tmp`);
      await vscode.workspace.fs.createDirectory(location.directory);
      if (!this.isCurrentChatSave(location, generation)) return;
      try {
        await vscode.workspace.fs.writeFile(temp, data);
        // Opting out or moving the folder while writing must not commit an old
        // snapshot after the setting changed. Remove the temporary file instead.
        if (!this.isCurrentChatSave(location, generation)) {
          try { await vscode.workspace.fs.delete(temp); } catch { /* best-effort cleanup */ }
          return;
        }
        await vscode.workspace.fs.rename(temp, location.file, { overwrite: true });
      } catch (error) {
        try { await vscode.workspace.fs.delete(temp); } catch { /* no temporary file to remove */ }
        throw error;
      }
      if (this.isCurrentChatSave(location, generation)) {
        this.savedChatRevision = Math.max(this.savedChatRevision, revision);
        this.saveErrorNotified = false;
      }
    });
    this.saveQueue = write.catch((error) => {
      if (this.isCurrentChatSave(location, generation)) this.reportChatSaveError(error);
    });
    await this.saveQueue;
  }

  private reportChatSaveError(error: unknown): void {
    this.log.warn(`could not save chat: ${String(error)}`);
    if (!this.saveErrorNotified) {
      this.saveErrorNotified = true;
      void vscode.window.showWarningMessage(error instanceof Error && error.message === CHAT_STORAGE_LIMIT_MESSAGE
        ? `Coding Harness could not save the current chat. ${CHAT_STORAGE_LIMIT_MESSAGE}`
        : 'Coding Harness could not save the current chat. See the Coding Harness log for details.');
    }
  }

  /** Stop live work and flush the most recent snapshot on extension shutdown. */
  async shutdown(): Promise<void> {
    await this.whenReady();
    this.cancel();
    this.cancelApprovals();
    // Kill every tracked shell command unconditionally so detached background
    // processes (e.g. dev servers started with detached: true) do not survive
    // extension deactivation or reload as untracked orphans.
    killAllRunningCommands();
    clearRunningCommandsChangeHandler();
    // Release the browser page handle on deactivation; VS Code owns the tab.
    void this.browserManager?.close();
    // Honor the latest setting even if its change event is still queued.
    await this.refreshChatSaveSettings();
    await this.persistChat();
  }

  async exportChat(): Promise<void> {
    await this.whenReady();
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before exporting the chat.');
      return;
    }
    if (!this.items.length && !(this.session?.transcript.length || this.restoredHistory.length)) {
      void vscode.window.showInformationMessage('There is no chat to export yet.');
      return;
    }
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const filename = `coding-harness-chat-${new Date().toISOString().slice(0, 10)}.json`;
    const uri = await vscode.window.showSaveDialog({
      title: 'Export Coding Harness chat',
      saveLabel: 'Export Chat',
      filters: { 'Coding Harness chat': ['json'] },
      ...(folder ? { defaultUri: vscode.Uri.joinPath(folder, filename) } : {}),
    });
    if (!uri) return;
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before exporting the chat.');
      return;
    }
    try {
      const data = Buffer.from(`${JSON.stringify(this.currentChatArchive(), null, 2)}\n`, 'utf8');
      if (data.byteLength > MAX_CHAT_ARCHIVE_BYTES) throw new Error('Chat exceeds the 512 MB import/export limit.');
      await vscode.workspace.fs.writeFile(uri, data);
      void vscode.window.showInformationMessage('Coding Harness chat exported.');
    } catch (error) {
      this.log.error(`chat export failed: ${String(error)}`);
      void vscode.window.showErrorMessage(`Could not export chat: ${(error as Error).message}`);
    }
  }

  async importChat(): Promise<void> {
    await this.whenReady();
    if (!this.workspaceRoot()) {
      void vscode.window.showErrorMessage('Open a folder or workspace before importing a chat.');
      return;
    }
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before importing a chat.');
      return;
    }
    const selected = await vscode.window.showOpenDialog({
      title: 'Import Coding Harness chat',
      openLabel: 'Import Chat',
      canSelectMany: false,
      filters: { 'Coding Harness chat': ['json'] },
    });
    if (!selected?.[0]) return;
    let archive: ChatArchive;
    try {
      const stat = await vscode.workspace.fs.stat(selected[0]);
      if (stat.size > MAX_CHAT_ARCHIVE_BYTES) throw new Error('Chat exceeds the 512 MB import/export limit.');
      const bytes = await vscode.workspace.fs.readFile(selected[0]);
      if (bytes.byteLength > MAX_CHAT_ARCHIVE_BYTES) throw new Error('Chat exceeds the 512 MB import/export limit.');
      archive = parseChatArchive(Buffer.from(bytes).toString('utf8'));
    } catch (error) {
      this.log.warn(`chat import failed: ${String(error)}`);
      void vscode.window.showErrorMessage(`Could not import chat: ${(error as Error).message}`);
      return;
    }
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before importing a chat.');
      return;
    }
    const revision = this.chatRevision;
    if (this.items.length || this.session?.transcript.length || this.restoredHistory.length) {
      const choice = await vscode.window.showWarningMessage(
        'Importing will replace the current chat. Export it first if you want to keep it.',
        { modal: true },
        'Replace Chat',
      );
      if (choice !== 'Replace Chat') return;
    }
    // Another command may have started or even finished work while the picker
    // or confirmation was open. Never replace a chat the user did not confirm.
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before importing a chat.');
      return;
    }
    if (revision !== this.chatRevision) {
      void vscode.window.showWarningMessage('The current chat changed while importing. Please try again.');
      return;
    }
    this.cancelApprovals();
    this.approvals.forgetAll();
    this.clearCompactionTrace();
    this.applyChatArchive(archive);
    this.post({ type: 'chat-replaced', items: this.items, state: this.state, activity: this.activity, taskList: this.taskListItems });
    this.scheduleChatSave();
    await this.persistChat();
    void vscode.window.showInformationMessage('Coding Harness chat imported. You can continue the conversation.');
  }

  /* --------------------------------------------------------- config/key */

  private workspaceRoot(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    return folder ? folder.uri.fsPath : '';
  }

  private static arrayOfStrings(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim());
  }

  readConfig(): HarnessConfig {
    const c = vscode.workspace.getConfiguration('codingHarness');
    const mcpConfig = c.get<Record<string, any>>('mcp.servers') ?? c.get('mcpServers') ?? {};
    const mcpEnabled = c.get<boolean>('mcp.enabled') ?? c.get('mcpEnabled') ?? DEFAULT_CONFIG.mcp.enabled;
    const mcpTimeout = c.get<number>('mcp.timeoutMs') ?? c.get('mcpTimeoutMs') ?? DEFAULT_CONFIG.mcp.timeoutMs;
    const mcpLoadFromFiles = c.get<boolean>('mcp.loadFromFiles') ?? DEFAULT_CONFIG.mcp.loadFromFiles;
    const mcpConfigFiles = HarnessController.arrayOfStrings(c.get('mcp.configFiles')) ?? DEFAULT_CONFIG.mcp.configFiles;

    // Agent instruction files: project-specific instructions are configured here, so this is
    // the only source of behavioural instructions.
    const agentEnabled = c.get<boolean>('agentFiles.enabled') ?? DEFAULT_CONFIG.agentFiles.enabled;
    const agentNames = HarnessController.arrayOfStrings(c.get('agentFiles.names')) ?? DEFAULT_CONFIG.agentFiles.names;
    const agentPatterns = HarnessController.arrayOfStrings(c.get('agentFiles.patterns')) ?? DEFAULT_CONFIG.agentFiles.patterns;
    const agentIncludeUser = c.get<boolean>('agentFiles.includeUser') ?? DEFAULT_CONFIG.agentFiles.includeUser;
    const agentUserPath = c.get<string>('agentFiles.userPath') || DEFAULT_CONFIG.agentFiles.userPath;
    const agentScanNested = c.get<boolean>('agentFiles.scanNested') ?? DEFAULT_CONFIG.agentFiles.scanNested;
    const agentMaxDepth = c.get<number>('agentFiles.maxDepth') ?? DEFAULT_CONFIG.agentFiles.maxDepth;
    const agentMaxBytes = c.get<number>('agentFiles.maxBytes') ?? DEFAULT_CONFIG.agentFiles.maxBytes;
    const agentMaxTotal = c.get<number>('agentFiles.maxTotalBytes') ?? DEFAULT_CONFIG.agentFiles.maxTotalBytes;
    const agentExtraPaths = HarnessController.arrayOfStrings(c.get('agentFiles.extraPaths')) ?? DEFAULT_CONFIG.agentFiles.extraPaths;

    const contextEnvironment = c.get<boolean>('context.environment') ?? DEFAULT_CONFIG.context.environment;
    const contextWorkspace = c.get<boolean>('context.workspace') ?? DEFAULT_CONFIG.context.workspace;
    const contextFiles = c.get<boolean>('context.files') ?? DEFAULT_CONFIG.context.files;
    const contextDiagnostics = c.get<boolean>('context.diagnostics') ?? DEFAULT_CONFIG.context.diagnostics;
    const contextTools = c.get<boolean>('context.tools') ?? DEFAULT_CONFIG.context.tools;

    // Support both new and legacy compaction settings
    const compactionEnabled = c.get<boolean>('compaction.enabled') ?? c.get('autoCompact') ?? true;
    const autoCompact = c.get<boolean>('compaction.autoCompact') ?? c.get('autoCompact') ?? true;
    const threshold = c.get<number>('compaction.threshold') ?? c.get('compactThreshold') ?? 0.75;
    const contextWindow = c.get<number>('compaction.contextWindowTokens') ?? c.get('contextWindowTokens') ?? 128000;
    const keepLast = c.get<number>('compaction.keepLastMessages') ?? c.get('keepLastMessages') ?? 10;

    return resolveConfig({
      provider: c.get('provider'),
      model: c.get<string>('provider') === 'copilot' ? (c.get<string>('copilot.model') ?? '') : c.get('model'),
      baseUrl: c.get('baseUrl'),
      apiKey: c.get('apiKey'),
      temperature: c.get('temperature'),
      maxOutputTokens: c.get('maxOutputTokens'),
      editPolicy: c.get('editPolicy'),
      commandPolicy: c.get('commandPolicy'),
      browsePolicy: c.get('browsePolicy'),
      allowDangerousCommands: c.get('allowDangerousCommands'),
      commandTimeoutMs: c.get('commandTimeoutMs'),
      allowOutsideWorkspace: c.get('allowOutsideWorkspace'),
      maxFileBytes: c.get('maxFileBytes'),
      lineEndings: c.get('lineEndings'),
      stream: c.get('stream'),
      showThinking: c.get('showThinking'),
      textToolMode: c.get('textToolMode'),
      subagentsEnabled: (() => {
        const raw = c.get<'auto' | 'model-decides' | false | boolean>('subagents.enabled');
        if (raw === 'auto' || raw === 'model-decides') return raw;
        return raw === true ? 'auto' : false;
      })(),
      taskListEnabled: c.get<boolean>('taskList.enabled') === true,
      taskListAutoApprove: c.get<boolean>('taskList.autoApprove') === true,
      decompositionEnabled: c.get<boolean>('decomposition.enabled') === true,
      agentStages: c.get('agentStages') ?? DEFAULT_CONFIG.agentStages,
      agentStagesApproveAfterEach: c.get<boolean>('agentStages.approveAfterEach') === true,
      agentFiles: {
        enabled: Boolean(agentEnabled),
        names: agentNames,
        patterns: agentPatterns,
        includeUser: Boolean(agentIncludeUser),
        userPath: agentUserPath,
        scanNested: Boolean(agentScanNested),
        maxDepth: typeof agentMaxDepth === 'number' ? agentMaxDepth : DEFAULT_CONFIG.agentFiles.maxDepth,
        maxBytes: typeof agentMaxBytes === 'number' ? agentMaxBytes : DEFAULT_CONFIG.agentFiles.maxBytes,
        maxTotalBytes: typeof agentMaxTotal === 'number' ? agentMaxTotal : DEFAULT_CONFIG.agentFiles.maxTotalBytes,
        extraPaths: agentExtraPaths,
      },
      context: {
        environment: Boolean(contextEnvironment),
        workspace: Boolean(contextWorkspace),
        files: Boolean(contextFiles),
        diagnostics: Boolean(contextDiagnostics),
        tools: Boolean(contextTools),
      },
      mcp: {
        enabled: Boolean(mcpEnabled),
        servers: (mcpConfig as Record<string, any>) || {},
        timeoutMs: typeof mcpTimeout === 'number' ? mcpTimeout : DEFAULT_CONFIG.mcp.timeoutMs,
        loadFromFiles: Boolean(mcpLoadFromFiles),
        configFiles: mcpConfigFiles,
      },
      compaction: {
        enabled: Boolean(compactionEnabled),
        autoCompact: Boolean(autoCompact),
        threshold: typeof threshold === 'number' ? threshold : 0.75,
        contextWindowTokens: typeof contextWindow === 'number' ? contextWindow : 128000,
        keepLastMessages: typeof keepLast === 'number' ? keepLast : 10,
        localFallback: c.get<boolean>('compaction.localFallback') === true,
        summaryModel: c.get<string>('compaction.summaryModel') || undefined,
      },
    });
  }

  private async secretKey(): Promise<string | undefined> {
    try {
      return await this.context.secrets.get('codingHarness.apiKey');
    } catch {
      return undefined;
    }
  }

  async storeApiKey(key: string): Promise<void> {
    await this.context.secrets.store('codingHarness.apiKey', key);
    this.log.info('API key stored in secret storage');
    await this.refreshState();
  }

  private async resolveApiKey(config: HarnessConfig): Promise<string | undefined> {
    if (config.provider === 'copilot' || config.provider === 'mock') return undefined;
    // Secret storage is the documented, safer home for keys; a stale plaintext
    // setting must not silently override a key the user moved into secrets.
    const stored = await this.secretKey();
    if (stored?.trim()) {
      if (config.apiKey?.trim()) {
        this.log.warn('Both a stored secret and codingHarness.apiKey are set; using the stored secret.');
      }
      return stored.trim();
    }
    if (config.apiKey?.trim()) return config.apiKey.trim();
    return apiKeyFromEnv(config.provider);
  }

  /** List only Copilot models currently exposed to this extension; selecting does not send a request. */
  async selectCopilotModel(): Promise<void> {
    try {
      if (!vscode.lm?.selectChatModels || !vscode.LanguageModelToolCallPart) {
        void vscode.window.showWarningMessage('Copilot support requires a newer VS Code with the Language Model API and tool calling. Update VS Code and Copilot Chat.');
        return;
      }
      const models = (await vscode.lm.selectChatModels({ vendor: 'copilot' })).filter((model) => model.vendor === 'copilot');
      if (!models.length) { void vscode.window.showWarningMessage(COPILOT_UNAVAILABLE_MESSAGE); return; }
      const selected = await vscode.window.showQuickPick(models.map((model) => ({
        label: model.name, description: model.id, detail: `${model.family} · max input ${model.maxInputTokens} tokens`, modelId: model.id,
      })), { title: 'Select a GitHub Copilot model', placeHolder: 'Models made available by VS Code; availability and usage limits depend on your Copilot account.' });
      if (!selected) return;
      const scopes = [{ label: 'User settings', target: vscode.ConfigurationTarget.Global },
        ...(this.workspaceRoot() ? [{ label: 'Workspace settings', target: vscode.ConfigurationTarget.Workspace }] : [])];
      const scope = await vscode.window.showQuickPick(scopes, { title: 'Save Copilot selection', placeHolder: 'Choose where to set the provider and model.' });
      if (!scope) return;
      const settings = vscode.workspace.getConfiguration('codingHarness');
      if (typeof settings.inspect<string>('copilot.model')?.defaultValue !== 'string' || typeof settings.inspect<string>('provider')?.defaultValue !== 'string') {
        void vscode.window.showWarningMessage('VS Code has not registered the Coding Harness Copilot settings. Reload the window and try again.');
        return;
      }
      // Save the model first: a failed provider update cannot start using an unintended model.
      await settings.update('copilot.model', selected.modelId, scope.target);
      await settings.update('provider', 'copilot', scope.target);
      await this.refreshState();
      const actual = this.readConfig();
      if (actual.provider !== 'copilot' || actual.model !== selected.modelId) {
        void vscode.window.showWarningMessage('Copilot selection was saved, but another settings scope overrides it. Check Coding Harness provider and Copilot model settings.');
      } else {
        void vscode.window.showInformationMessage(`Coding Harness: selected Copilot model ${selected.label}. VS Code may request model-access consent on the first task.`);
      }
    } catch (err) {
      void vscode.window.showErrorMessage(`Could not select a Copilot model: ${(err as Error).message}. Some settings may have changed.`);
    }
  }

  private providerFor(config: HarnessConfig, apiKey?: string) {
    return config.provider === 'copilot' ? new CopilotProvider() : createProvider({ config, apiKey });
  }

  /* ------------------------------------------------------------- session */

  private sessionInit?: Promise<HarnessSession>;

  private mcpSignatureFor(root: string, config: HarnessConfig, servers: Record<string, unknown>): string {
    return JSON.stringify({ root, servers, timeout: config.mcp.timeoutMs });
  }

  /** Serialize session/MCP setup so two quick commands cannot race. */
  private async ensureSession(): Promise<HarnessSession> {
    if (this.sessionInit) return this.sessionInit;
    const pending = this.ensureSessionInner().finally(() => {
      if (this.sessionInit === pending) this.sessionInit = undefined;
    });
    this.sessionInit = pending;
    return pending;
  }

  private async ensureSessionInner(): Promise<HarnessSession> {
    const root = this.workspaceRoot();
    if (!root) throw new Error('Open a folder or workspace before running the Coding Harness.');

    const config = this.readConfig();
    const apiKey = await this.resolveApiKey(config);
    const provider = this.providerFor(config, apiKey);

    if (config.provider !== 'mock' && config.provider !== 'copilot' && !apiKey) {
      this.post({
        type: 'notice',
        level: 'warn',
        message: `No API key configured for provider "${config.provider}". Run "Coding Harness: Set API Key", or switch codingHarness.provider to "mock" for the offline demo.`,
      });
    }

    // MCP servers come from workspace config files and settings; both are
    // re-read here so editing `.mcp.json` is picked up on the next task.
    const mcp = await this.resolveMcpServers(config, root);
    let toolRegistry: ToolRegistry;
    const signature = this.mcpSignatureFor(root, config, mcp.servers);
    if (config.mcp.enabled && Object.keys(mcp.servers).length > 0) {
      try {
        if (this.mcpManager && this.mcpSignature === signature) {
          // Same servers as the running manager: keep its live connections.
          toolRegistry = new ToolRegistry([...createDefaultTools(), ...this.mcpManager.getTools()]);
        } else {
          if (this.mcpManager) {
            await this.mcpManager.stopAll();
          }
          this.mcpManager = new McpManager(root, config.mcp.timeoutMs);
          const { started, failed } = await this.mcpManager.startServers(mcp.servers);
          if (started.length > 0) {
            // Only cache a signature that produced a usable manager; failures
            // must be retried on the next task instead of being stuck.
            this.mcpSignature = signature;
            this.log.info(`MCP: started ${started.length} server(s): ${started.join(', ')}`);
            this.post({ type: 'mcp-status', enabled: true, servers: started.length, tools: this.mcpManager.toolCount });
          }
          if (failed.length > 0) {
            for (const f of failed) {
              this.log.warn(`MCP server ${f.id} failed: ${f.error}`);
              this.pushNotice('warn', `MCP server "${f.id}" failed to start: ${f.error}`);
            }
          }
          toolRegistry = new ToolRegistry([...createDefaultTools(), ...this.mcpManager.getTools()]);
          this.log.info(`MCP: loaded ${this.mcpManager.toolCount} tool(s) from ${started.length} server(s)`);
        }
      } catch (err) {
        this.log.warn(`MCP initialization failed: ${(err as Error).message}`);
        this.pushNotice('warn', `MCP initialization failed: ${(err as Error).message}`);
        toolRegistry = new ToolRegistry(createDefaultTools());
      }
    } else {
      if (this.mcpManager) {
        await this.mcpManager.stopAll();
        this.mcpManager = undefined;
      }
      this.mcpSignature = undefined;
      toolRegistry = new ToolRegistry(createDefaultTools());
    }

    if (!this.session || !this.host || this.host.workspaceRoot !== root) {
      const history = this.session?.conversationSnapshot ?? this.restoredHistory;
      const original = this.session?.originalConversationSnapshot ?? this.restoredOriginalHistory;
      const originalComplete = this.session?.isOriginalConversationComplete ?? this.restoredOriginalComplete;
      this.host = new VsCodeHost({ root, log: this.log, approvals: this.approvals, browser: this.browserManager });
      this.session = new HarnessSession({
        host: this.host,
        config,
        provider,
        registry: toolRegistry,
        agentSelection: this.agentSelection,
      });
      this.session.restoreConversation(history, this.cumulativeUsage, original, originalComplete);
      this.restoredHistory = [];
      this.restoredOriginalHistory = [];
      this.restoredOriginalComplete = true;
      this.log.info(`session created for ${root} using ${provider.label} with ${toolRegistry.size} tools`);
    } else {
      this.session.updateConfig(config);
      this.session.setProvider(provider);
      // Recreate the session whenever the tool set changes, even if the count
      // stays the same (e.g. one MCP server is swapped for another).
      const sameTools = toolRegistry
        && toolRegistry.names().slice().sort().join('\u0000') === this.session.toolNames.slice().sort().join('\u0000');
      if (!sameTools) {
        // Preserve task list items and approval state before recreating the
        // session, so task items survive tool registry changes.
        const oldTaskListItems = this.session.taskListStore?.list() ?? [];
        const oldTaskListApproved = this.session.taskListApprovedFlag;
        this.host = new VsCodeHost({ root, log: this.log, approvals: this.approvals, browser: this.browserManager });
        const oldHistory = this.session.transcript;
        const oldOriginal = this.session.originalConversationSnapshot;
        const oldOriginalComplete = this.session.isOriginalConversationComplete;
        this.session = new HarnessSession({
          host: this.host,
          config,
          provider,
          registry: toolRegistry,
          agentSelection: this.agentSelection,
        });
        if (oldTaskListItems.length > 0) {
          this.session.replaceTaskList(oldTaskListItems);
        }
        this.session.setTaskListApprovedFlag(oldTaskListApproved);
        this.session.restoreConversation(oldHistory, this.cumulativeUsage, oldOriginal, oldOriginalComplete);
        this.log.info(`session recreated with ${toolRegistry.size} tools (MCP updated)`);
      }
    }

    this.state = {
      ...this.state,
      provider: config.provider,
      model: config.model,
      workspace: root,
      editPolicy: config.editPolicy,
      commandPolicy: config.commandPolicy,
      maxSteps: 0,
      keyPresent: Boolean(apiKey),
      toolCount: this.session.toolNames.length,
      stream: config.stream,
      showThinking: config.showThinking,
      contextWindow: config.compaction.contextWindowTokens,
      mcpEnabled: config.mcp.enabled,
      mcpServers: this.mcpManager?.serverCount ?? 0,
      mcpToolCount: this.mcpManager?.toolCount ?? 0,
      mcpConfigured: Object.keys(mcp.servers).length,
      mcpSources: mcp.sources,
      cumulativeUsage: this.cumulativeUsage,
      tokensPerSecond: this.lastTokensPerSecond,
    };
    return this.session;
  }

  /* -------------------------------------------------------- mcp config */

  /**
   * Merge MCP servers from workspace config files with the ones stored in
   * settings. Settings win. `${input:…}` placeholders are resolved through an
   * editor input box so `.vscode/mcp.json` can keep secrets out of the file.
   */
  private async resolveMcpServers(
    config: HarnessConfig,
    root: string,
  ): Promise<{ servers: Record<string, McpServerConfig>; sources: McpConfigSource[] }> {
    let fileConfig: McpFileConfig | undefined;
    if (config.mcp.enabled && config.mcp.loadFromFiles && config.mcp.configFiles.length > 0) {
      fileConfig = await loadMcpConfigFiles(root, config.mcp.configFiles, {
        resolveInput: (input) => this.promptForMcpInput(input),
      });
      this.mcpFileConfig = fileConfig;
      for (const error of fileConfig.errors) {
        this.log.warn(`MCP config ${error.path}: ${error.message}`);
        this.pushNotice('warn', `MCP config ${error.path}: ${error.message}`);
      }
      if (fileConfig.sources.length > 0) {
        this.log.info(
          `MCP config files: ${fileConfig.sources
            .map((source) => `${source.path} (${source.serverIds.length} server(s))`)
            .join(', ')}`,
        );
      }
    } else {
      this.mcpFileConfig = undefined;
    }
    const merged = mergeMcpServers(fileConfig, config.mcp.servers);
    this.configuredMcpServers = merged.servers;
    return { servers: merged.servers, sources: fileConfig?.sources ?? [] };
  }

  private async promptForMcpInput(input: McpInputSpec): Promise<string | undefined> {
    const cached = this.mcpInputCache.get(input.id);
    if (cached !== undefined) return cached;
    const value = await vscode.window.showInputBox({
      title: `MCP input: ${input.id}`,
      prompt: input.description ?? `Value for ${input.id}`,
      password: input.password === true,
      ignoreFocusOut: true,
    });
    if (value !== undefined) this.mcpInputCache.set(input.id, value);
    return value;
  }

  /** Re-read settings (called on configuration change). */
  async refreshState(): Promise<void> {
    try {
      await this.refreshChatSaveSettings();
      const config = this.readConfig();
      const apiKey = await this.resolveApiKey(config);
      this.state = {
        ...this.state,
        provider: config.provider,
        model: config.model,
        workspace: this.workspaceRoot(),
        editPolicy: config.editPolicy,
        commandPolicy: config.commandPolicy,
        maxSteps: 0,
        keyPresent: Boolean(apiKey),
        stream: config.stream,
        showThinking: config.showThinking,
        contextWindow: config.compaction.contextWindowTokens,
        mcpEnabled: config.mcp.enabled,
        mcpServers: this.mcpManager?.serverCount ?? 0,
        mcpToolCount: this.mcpManager?.toolCount ?? 0,
        mcpConfigured: Object.keys(this.configuredMcpServers).length,
        mcpSources: this.mcpFileConfig?.sources ?? [],
        agentFilesEnabled: config.agentFiles.enabled,
        cumulativeUsage: this.cumulativeUsage,
        tokensPerSecond: this.lastTokensPerSecond,
      };
      // A task must keep its current provider/registry until it finishes;
      // ensureSession will apply changed settings on the next task.
      if (this.session && !this.isBusy && !this.session.isRunning) {
        this.session.updateConfig(config);
        this.session.setProvider(this.providerFor(config, apiKey));
      }
    } catch (err) {
      this.log.warn(`refreshState failed: ${(err as Error).message}`);
    }
    this.post({ type: 'state', state: this.state });
  }

  /* --------------------------------------------------------------- tasks */

  /**
   * Refine a user's initial request into a clear, effective prompt using the
   * model. Does not start any task — returns refined prompt text only.
   * When useRepoFiles is true, workspace context is included so the refined
   * prompt can reference specific files and project details.
   */
  async refinePrompt(
    prompt: string,
    useRepoFiles: boolean,
    framework?: string | null,
  ): Promise<string> {
    await this.whenReady();
    if (this.state.busy) {
      throw new Error('Coding Harness is already running a task. Stop it first.');
    }
    const session = await this.ensureSession();
    return session.refinePrompt(prompt, useRepoFiles, framework);
  }

  async run(prompt: string, rawImages?: readonly RawImageInput[]): Promise<void> {
    await this.whenReady();
    if (this.state.busy) {
      void vscode.window.showWarningMessage('Coding Harness is already running a task. Stop it first.');
      return;
    }
    const text = prompt.trim();
    const { images, errors } = normalizeImages(rawImages);
    for (const error of errors) {
      this.pushNotice('warn', `Attachment skipped${error.name ? ` (${error.name})` : ''}: ${error.reason}`);
      this.log.warn(`image attachment rejected: ${error.reason}`);
    }
    // An image on its own is a valid request.
    if (!text && images.length === 0) return;

    // Lock before asynchronous session/MCP setup so another action cannot
    // replace the chat or start a second task while initialization is pending.
    this.cancelPendingStart = false;
    this.setStatus('thinking', true);
    let session: HarnessSession;
    try {
      session = await this.ensureSession();
    } catch (err) {
      this.setStatus('idle', false);
      void vscode.window.showErrorMessage((err as Error).message);
      return;
    }
    if (this.cancelPendingStart) {
      this.cancelPendingStart = false;
      this.setStatus('idle', false);
      await this.persistChat();
      return;
    }

    if (images.length && this.state.provider === 'mock') {
      this.pushNotice('warn', 'The offline mock planner cannot see images — switch codingHarness.provider to a vision-capable model.');
    }

    const item = {
      id: this.id(),
      kind: 'user',
      text,
      ...(images.length ? { images: images.map(toTranscriptImage) } : {}),
    } as TranscriptItem;
    this.items.push(item);
    this.post({ type: 'item', item });
    this.scheduleChatSave();
    const now = Date.now();
    this.activity = { ...this.activity, taskStartedAt: now, startedAt: now, step: 0, tool: null, detail: null };
    this.log.info(`task: ${text.slice(0, 200)}${images.length ? ` [+${images.length} image(s)]` : ''}`);

    // The core reuses step/tool IDs on every task. Scope them to this task so
    // follow-ups cannot overwrite earlier bubbles, including after a restart.
    const taskId = this.id();
    try {
      const stageConfig = session.config.agentStages;
      let result: Awaited<ReturnType<typeof session.runTask>>;
      if (stageConfig && stageConfig.length > 0) {
        // Multi-agent execution flow: run each stage with its own agent.md
        // files (matched by role front matter). Output of one stage feeds
        // into the next.
        result = await session.runStages(stageConfig, (event) => {
          this.handleEvent('id' in event ? { ...event, id: `${taskId}:${event.id}` } : event);
        }, { prompt: text, images });
      } else {
        result = await session.runTask(text, (event) => {
          this.handleEvent('id' in event ? { ...event, id: `${taskId}:${event.id}` } : event);
        }, { images });
      }
      this.cumulativeUsage = result.usage;
      this.lastTokensPerSecond = result.tokensPerSecond || 0;
      this.state = {
        ...this.state,
        cumulativeUsage: this.cumulativeUsage,
        tokensPerSecond: this.lastTokensPerSecond,
        contextTokens: result.contextTokens,
        contextBreakdown: result.contextBreakdown,
        contextPercent: this.state.contextWindow && result.contextTokens !== undefined
          ? result.contextTokens / this.state.contextWindow * 100 : 0,
        serverSideCompactionCount: result.serverSideCompactionCount ?? this.state.serverSideCompactionCount,
      };
      this.log.info(`task finished: ${result.outcome} in ${result.steps} step(s), ${result.toolCalls} tool call(s), ${result.usage.totalTokens || 0} tokens`);
    } catch (err) {
      const message = (err as Error).message;
      this.pushNotice('error', message);
      this.log.error(`task crashed: ${message}`);
    } finally {
      this.flushAllStreams();
      this.setStatus('idle', false);
      this.cancelApprovals();
      this.trimItems();
      await this.persistChat();
    }
  }

  /* --------------------------------------------------------------- slash commands */

  /** Create task list items from a prompt (slash command /create_tasks).
   *  Works as the first prompt — no active session required. */
  async createTasks(prompt: string): Promise<void> {
    await this.whenReady();
    if (this.state.busy) {
      void vscode.window.showWarningMessage('Coding Harness is already running a task. Stop it first.');
      return;
    }
    const trimmed = prompt.trim();
    if (!trimmed) {
      void vscode.window.showWarningMessage('Provide a prompt after /create_tasks.');
      return;
    }
    const config = this.readConfig();
    if (!config.taskListEnabled) {
      void vscode.window.showWarningMessage('Enable codingHarness.taskList.enabled in settings to use /create_tasks.');
      return;
    }
    // Ensure a session exists so decomposeProject has a task list store to write to.
    await this.ensureSession();
    if (!this.session) {
      void vscode.window.showWarningMessage('Coding Harness session could not be created.');
      return;
    }
    // Wire up the event handler so the task-list approval modal can be shown
    // when createTaskListFromPrompt is called directly (not through runTask).
    this.session.setOnEvent((event) => {
      this.handleEvent('id' in event ? { ...event, id: `${this.id()}:${event.id}` } : event);
    });
    this.setStatus('thinking', true);
    try {
      await this.session.createTaskListFromPrompt(trimmed);
    } finally {
      this.setStatus('idle', false);
    }
  }

  /** Edit a task list item (slash command /edit_task <id> status=done|title=...). */
  async editTask(id: string, updates: { title?: string; status?: string }): Promise<void> {
    await this.whenReady();
    if (this.state.busy) {
      void vscode.window.showWarningMessage('Coding Harness is already running a task. Stop it first.');
      return;
    }
    if (!id) {
      void vscode.window.showWarningMessage('Usage: /edit_task <id> status=done|title=...');
      return;
    }
    const patch: { title?: string; status?: 'pending' | 'in-progress' | 'done' } = {};
    if (updates.title !== undefined) patch.title = updates.title;
    if (updates.status !== undefined) {
      if (!['pending', 'in-progress', 'done'].includes(updates.status)) {
        void vscode.window.showWarningMessage('status must be pending, in-progress, or done.');
        return;
      }
      patch.status = updates.status as 'pending' | 'in-progress' | 'done';
    }
    if (Object.keys(patch).length === 0) {
      void vscode.window.showWarningMessage('Nothing to update. Use status=done or title=...');
      return;
    }
    // Ensure a session exists so the task list store is available.
    await this.ensureSession();
    const store = this.session?.taskListStore;
    if (!store) {
      void vscode.window.showWarningMessage('No task list available. Use /create_tasks to create some first.');
      return;
    }
    const updated = store.update(id, patch);
    if (!updated) {
      const availableIds = store.list().map((i) => i.id).join(', ');
      void vscode.window.showWarningMessage(
        `Unknown task item id "${id}". Available: ${availableIds || 'none'}.`,
      );
      return;
    }
    this.taskListItems = store.list();
    this.post({ type: 'task-list', items: this.taskListItems });
  }

  /** Start implementing pending task list items (slash command /start_implementation). */
  async startImplementation(): Promise<void> {
    await this.whenReady();
    if (this.state.busy) {
      void vscode.window.showWarningMessage('Coding Harness is already running a task. Stop it first.');
      return;
    }
    const config = this.readConfig();
    if (!config.taskListEnabled) {
      void vscode.window.showWarningMessage('Enable codingHarness.taskList.enabled in settings to use /start_implementation.');
      return;
    }
    // Ensure a session exists and sync task list items from the session store
    // so items created by /create_tasks (via decomposeProject) are visible here.
    await this.ensureSession();
    if (this.session?.taskListStore) {
      this.taskListItems = this.session.taskListStore.list();
    }
    const pending = this.taskListItems.filter((i) => i.status !== 'done');
    if (pending.length === 0) {
      void vscode.window.showInformationMessage('No pending task items. Use /create_tasks to create some first.');
      return;
    }
    // Start a normal runTask so the model works through the pending items.
    const prompt = `Work through the pending task list items. Start with the first pending item, mark it in-progress, implement it, then mark it done. Repeat until all items are done.\n\nPending items:\n${pending.map((i) => `- ${i.id}: ${i.title}`).join('\n')}`;
    await this.run(prompt);
  }

  /** Re-emit the current task list to the panel (slash command /refresh_tasklist). */
  refreshTasklist(): void {
    // Read from the session store as the single source of truth.
    const items = this.session?.taskListStore?.list() ?? [];
    this.taskListItems = items;
    this.post({ type: 'task-list', items });
  }

  /** Verify task list against actual file changes (slash command /verify_tasks).
   *  Compares task item statuses with git diff output and flags stale items:
   *  items marked 'done' but with no related file changes, or pending items
   *  whose referenced files appear modified.
   */
  async verifyTasks(): Promise<void> {
    await this.whenReady();
    if (this.state.busy) {
      void vscode.window.showWarningMessage('Coding Harness is already running a task. Stop it first.');
      return;
    }
    const config = this.readConfig();
    if (!config.taskListEnabled) {
      void vscode.window.showWarningMessage('Enable codingHarness.taskList.enabled in settings to use /verify_tasks.');
      return;
    }
    // Read from the session store as the single source of truth.
    const items = this.session?.taskListStore?.list() ?? [];
    if (items.length === 0) {
      void vscode.window.showInformationMessage('No task list items. Use /create_tasks to create some first.');
      return;
    }

    // Get files actually changed in the working tree vs HEAD.
    let changedFiles: string[] = [];
    try {
      const root = this.workspaceRoot();
      if (root) {
        const stdout = cp.execSync('git diff --name-only HEAD', { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 });
        changedFiles = stdout.split('\n').map((f) => f.trim()).filter(Boolean);
      }
    } catch {
      // Not a git repo or git unavailable: changedFiles stays empty.
    }

    const doneItems = items.filter((i) => i.status === 'done');
    const pendingItems = items.filter((i) => i.status !== 'done');

    const lines: string[] = [];
    lines.push(`Task list verification (${items.length} item(s)):`);
    lines.push('');

    for (const item of items) {
      const mark = item.status === 'done' ? '[x]' : item.status === 'in-progress' ? '[•]' : '[ ]';
      lines.push(`${mark} ${item.id}: ${item.title}`);
    }

    lines.push('');
    lines.push(`Changed files (git diff --name-only HEAD): ${changedFiles.length || 'none'}`);
    for (const f of changedFiles.slice(0, 20)) {
      lines.push(`  - ${f}`);
    }
    if (changedFiles.length > 20) lines.push(`  ... and ${changedFiles.length - 20} more`);

    // Heuristic warnings.
    const warnings: string[] = [];
    if (doneItems.length > 0 && changedFiles.length === 0) {
      warnings.push(`Warning: ${doneItems.length} item(s) marked 'done' but no files appear changed in git.`);
    }
    if (pendingItems.length > 0 && changedFiles.length > 0) {
      warnings.push(`Info: ${changedFiles.length} file(s) changed but ${pendingItems.length} item(s) still not 'done'.`);
    }

    if (warnings.length > 0) {
      lines.push('');
      lines.push(...warnings);
    }

    const message = lines.join('\n');
    void vscode.window.showInformationMessage(message, { modal: true });
    this.post({ type: 'notice', level: 'info', message: 'Task verification complete. See notification for details.' });
  }

  cancel(): void {
    if (this.session?.isRunning) {
      this.session.cancel();
    } else if (this.state.busy && !this.cancelPendingStart) {
      this.cancelPendingStart = true;
    } else {
      return;
    }
    // Kill any running shell commands so a hanging command doesn't keep the
    // user blocked after they cancel the task.
    const killed = killAllRunningCommands();
    if (killed > 0) {
      this.log.info(`cancel: killed ${killed} running command(s)`);
    }
    // Reject any pending approvals (file writes, command runs) so the
    // waiting tool calls fail fast instead of hanging until the user
    // clicks Apply/Reject on a cancelled task.
    this.cancelApprovals();
    this.pushNotice('info', 'Cancelling the current task…');
  }

  async reset(): Promise<void> {
    await this.whenReady();
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before starting a new conversation.');
      return;
    }
    this.session?.reset();
    // Clear the session's task list store so /edit_task etc. start fresh too.
    this.session?.taskListStore?.clear();
    this.clearCompactionTrace();
    this.restoredHistory = [];
    this.restoredOriginalHistory = [];
    this.restoredOriginalComplete = true;
    // Reject any pending approvals so they don't dangle after a reset.
    this.cancelApprovals();
    this.approvals.forgetAll();
    this.cumulativeUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    this.lastTokensPerSecond = 0;
    this.items = [];
    this.subagentItemIds.clear();
    this.taskListItems = [];
    this.post({ type: 'task-list', items: [] });
    this.state = {
      ...this.state,
      usage: { ...this.cumulativeUsage },
      cumulativeUsage: { ...this.cumulativeUsage },
      tokensPerSecond: 0,
      contextTokens: 0,
      contextPercent: 0,
      contextBreakdown: null,
      step: 0,
    };
    this.post({ type: 'reset' });
    this.post({ type: 'state', state: this.state });
    this.log.info('conversation reset');
    this.scheduleChatSave();
    await this.persistChat();
  }

  async compactHistory(preferLocal = false): Promise<void> {
    await this.whenReady();
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before compacting the conversation.');
      return;
    }
    if (!this.session && !this.restoredHistory.length) {
      void vscode.window.showInformationMessage('No active session to compact.');
      return;
    }
    if (preferLocal) {
      if (!this.readConfig().compaction.localFallback) {
        void vscode.window.showWarningMessage('Enable local fallback compaction in settings first.');
        return;
      }
      const choice = await vscode.window.showWarningMessage(
        'Local compaction keeps only short excerpts of older context. Important details may be omitted. Original messages remain in the session and in saved chats when saving is enabled.',
        { modal: true }, 'Compact locally');
      if (choice !== 'Compact locally') return;
      if (this.isBusy) {
        void vscode.window.showWarningMessage('Stop or finish the current task before compacting the conversation.');
        return;
      }
    }
    this.cancelPendingStart = false;
    this.setStatus('thinking', true);
    try {
      const session = await this.ensureSession();
      if (this.cancelPendingStart) {
        this.cancelPendingStart = false;
        this.pushNotice('info', 'Compaction cancelled.');
        return;
      }
      this.pushNotice('info', preferLocal ? 'Preparing local compaction excerpts.' : 'Checking context for LLM compaction; summarization may require an additional provider request.');
      const result = await session.compact((progress) => this.showCompactionProgress(progress), preferLocal, (trace) => this.recordCompactionTrace(trace));
      this.cumulativeUsage = session.usage;
      if (result.compacted) {
        const targetNote = result.targetMet === false ? ' The estimated target was not met; fixed context or images may still exceed the window.' : '';
        const lengthNote = result.usedLongerSummary ? ' A completed reducing summary exceeded the requested length; the best available summary was used.' : '';
        const localNote = result.strategy === 'local' ? ` Local excerpts are lossy and may omit important details. ${result.fallbackReason ?? ''}` : '';
        this.pushNotice(result.strategy === 'local' || result.targetMet === false || result.usedLongerSummary ? 'warn' : 'info', `${result.strategy === 'local' ? 'Local fallback compacted' : 'Compacted'} conversation: removed ${result.removed} old messages, saved approximately ${result.originalTokens - result.newTokens} tokens.${lengthNote}${targetNote}${localNote}`);
        this.log.info(`manual ${result.strategy ?? 'LLM'} compaction: ${result.originalTokens} -> ${result.newTokens} estimated tokens, removed ${result.removed}`);
        const { tokens, window, percent, breakdown } = session.getContextUsage();
        this.state = { ...this.state, contextTokens: tokens, contextWindow: window, contextPercent: percent, contextBreakdown: breakdown, cumulativeUsage: this.cumulativeUsage };
        this.post({ type: 'context', contextTokens: tokens, contextWindow: window, contextPercent: percent, breakdown });
      } else {
        this.state = { ...this.state, cumulativeUsage: this.cumulativeUsage };
        void vscode.window.showWarningMessage(`Conversation not compacted: ${result.reason} Original context was retained.`);
      }
      this.post({ type: 'state', state: this.state });
      await this.persistChat();
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not compact conversation: ${(err as Error).message}`);
    } finally {
      this.setStatus('idle', false);
    }
  }

  async reloadMcpServers(): Promise<void> {
    await this.whenReady();
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before reloading MCP servers.');
      return;
    }
    const root = this.workspaceRoot();
    if (!root) {
      void vscode.window.showErrorMessage('Open a folder first.');
      void this.postMcpSettings();
      return;
    }
    const config = this.readConfig();
    if (!config.mcp.enabled) {
      void vscode.window.showInformationMessage('MCP is disabled. Enable codingHarness.mcp.enabled in settings.');
      void this.postMcpSettings();
      return;
    }
    try {
      const mcp = await this.resolveMcpServers(config, root);
      if (this.mcpManager) await this.mcpManager.stopAll();
      let started = 0;
      let failed: { id: string; error: string }[] = [];
      if (Object.keys(mcp.servers).length > 0) {
        this.mcpManager = new McpManager(root, config.mcp.timeoutMs);
        const result = await this.mcpManager.startServers(mcp.servers);
        started = result.started.length;
        failed = result.failed;
      } else {
        this.mcpManager = undefined;
      }
      this.mcpSignature = started > 0 ? this.mcpSignatureFor(root, config, mcp.servers) : undefined;
      const toolCount = this.mcpManager?.toolCount ?? 0;
      this.state = {
        ...this.state,
        mcpServers: started,
        mcpToolCount: toolCount,
        mcpConfigured: Object.keys(mcp.servers).length,
        mcpSources: mcp.sources,
      };
      this.post({ type: 'state', state: this.state });
      this.post({ type: 'mcp-status', enabled: true, servers: started, tools: toolCount });

      if (started > 0) {
        void vscode.window.showInformationMessage(`MCP: started ${started} server(s) with ${toolCount} tool(s).`);
        this.log.info(`MCP reload: ${started} server(s), ${toolCount} tool(s)`);
      }
      if (failed.length > 0) {
        for (const failure of failed) {
          this.pushNotice('warn', `MCP server "${failure.id}" failed: ${failure.error}`);
        }
      }
      // Recreate the session so it picks up the new tool registry while
      // keeping the conversation intact.
      if (this.session && this.host) {
        // Preserve task list items and approval state before recreating the
        // session, so task items survive MCP reloads.
        const oldTaskListItems = this.session.taskListStore?.list() ?? [];
        const oldTaskListApproved = this.session.taskListApprovedFlag;
        const registry = new ToolRegistry([...createDefaultTools(), ...(this.mcpManager?.getTools() ?? [])]);
        const oldHistory = this.session.transcript;
        const oldOriginal = this.session.originalConversationSnapshot;
        const oldOriginalComplete = this.session.isOriginalConversationComplete;
        this.session = new HarnessSession({
          host: this.host,
          config,
          provider: this.providerFor(config, await this.resolveApiKey(config)),
          registry,
          agentSelection: this.agentSelection,
        });
        if (oldTaskListItems.length > 0) {
          this.session.replaceTaskList(oldTaskListItems);
        }
        this.session.setTaskListApprovedFlag(oldTaskListApproved);
        this.session.restoreConversation(oldHistory, this.cumulativeUsage, oldOriginal, oldOriginalComplete);
        this.state = { ...this.state, toolCount: registry.size };
        this.post({ type: 'state', state: this.state });
      }
    } catch (err) {
      void vscode.window.showErrorMessage(`MCP reload failed: ${(err as Error).message}`);
      this.log.error(`MCP reload failed: ${(err as Error).message}`);
    }
    void this.postMcpSettings();
  }

  /* MCP settings dialog ---------------------------------------------------- */

  /** Editable MCP settings plus live per-server status, for the panel dialog. */
  async getMcpSettings(): Promise<McpSettingsSnapshot> {
    const config = this.readConfig();
    const root = this.workspaceRoot();
    const fileConfig = await this.ensureMcpFileConfig(config, root);
    const fileServers: Record<string, McpServerConfig> = { ...(fileConfig?.servers ?? {}) };
    // Servers also present in settings are edited there; the settings value wins.
    for (const id of Object.keys(config.mcp.servers)) delete fileServers[id];
    const status: Record<string, McpServerStatus> = {};
    const running = new Set(this.mcpManager?.serverIds ?? []);
    for (const id of new Set([...Object.keys(config.mcp.servers), ...Object.keys(fileServers)])) {
      status[id] = {
        running: running.has(id),
        tools: running.has(id) ? (this.mcpManager?.toolsOf(id) ?? 0) : 0,
        error: this.mcpManager?.failureOf(id),
      };
    }
    return {
      enabled: config.mcp.enabled,
      timeoutMs: config.mcp.timeoutMs,
      servers: config.mcp.servers,
      status,
      supportsWorkspace: Boolean(root),
      fileServers,
      sources: fileConfig?.sources ?? [],
      errors: fileConfig?.errors ?? [],
      loadFromFiles: config.mcp.loadFromFiles,
    };
  }

  /** Load the file-based server map once for the dialog without prompting twice. */
  private async ensureMcpFileConfig(config: HarnessConfig, root: string): Promise<McpFileConfig | undefined> {
    if (!root || !config.mcp.enabled || !config.mcp.loadFromFiles) return undefined;
    if (this.mcpFileConfig) return this.mcpFileConfig;
    this.mcpFileConfig = await loadMcpConfigFiles(root, config.mcp.configFiles, {
      resolveInput: (input) => this.promptForMcpInput(input),
    });
    return this.mcpFileConfig;
  }

  private async postMcpSettings(): Promise<void> {
    this.post({ type: 'mcp-settings', ...(await this.getMcpSettings()) });
  }

  /** Persist the dialog payload to settings, then (re)connect the servers. */
  async saveMcpSettings(input: { enabled?: unknown; timeoutMs?: unknown; servers?: unknown; target?: unknown }): Promise<void> {
    await this.whenReady();
    if (this.isBusy) {
      this.post({ type: 'mcp-settings-saved', ok: false, error: 'Stop or finish the current task before changing MCP servers.' });
      return;
    }
    const servers = sanitizeMcpServers(input.servers);
    const enabled = Boolean(input.enabled);
    let timeoutMs =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) ? Math.floor(input.timeoutMs) : DEFAULT_CONFIG.mcp.timeoutMs;
    if (timeoutMs < 1000) timeoutMs = 1000;
    const toWorkspace = input.target === 'workspace';
    if (toWorkspace && !this.workspaceRoot()) {
      this.post({ type: 'mcp-settings-saved', ok: false, error: 'Saving workspace settings needs an open folder.' });
      return;
    }
    const target = toWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    try {
      const c = vscode.workspace.getConfiguration('codingHarness');
      await c.update('mcp.enabled', enabled, target);
      await c.update('mcp.timeoutMs', timeoutMs, target);
      await c.update('mcp.servers', servers, target);
    } catch (err) {
      this.log.error(`MCP settings save failed: ${(err as Error).message}`);
      this.post({ type: 'mcp-settings-saved', ok: false, error: (err as Error).message });
      return;
    }
    this.log.info(
      `MCP settings saved to ${toWorkspace ? 'workspace' : 'user'} settings: ${Object.keys(servers).length} server(s), enabled=${enabled}`,
    );

    await this.refreshState();
    if (enabled) {
      await this.reloadMcpServers();
    } else {
      if (this.mcpManager) {
        await this.mcpManager.stopAll();
        this.mcpManager = undefined;
      }
      this.mcpFileConfig = undefined;
      this.mcpSignature = undefined;
      this.configuredMcpServers = {};
      this.state = { ...this.state, mcpEnabled: false, mcpServers: 0, mcpToolCount: 0, mcpConfigured: 0 };
      this.post({ type: 'state', state: this.state });
      this.post({ type: 'mcp-status', enabled: false, servers: 0, tools: 0 });
      // Swap a live session back to the built-in tools so disabled servers go quiet.
      if (this.session && this.host) {
        // Preserve task list items and approval state before recreating the
        // session, so task items survive MCP settings changes.
        const oldTaskListItems = this.session.taskListStore?.list() ?? [];
        const oldTaskListApproved = this.session.taskListApprovedFlag;
        const config = this.readConfig();
        const registry = new ToolRegistry(createDefaultTools());
        const oldHistory = this.session.transcript;
        const oldOriginal = this.session.originalConversationSnapshot;
        const oldOriginalComplete = this.session.isOriginalConversationComplete;
        this.session = new HarnessSession({
          host: this.host,
          config,
          provider: this.providerFor(config, await this.resolveApiKey(config)),
          registry,
          agentSelection: this.agentSelection,
        });
        if (oldTaskListItems.length > 0) {
          this.session.replaceTaskList(oldTaskListItems);
        }
        this.session.setTaskListApprovedFlag(oldTaskListApproved);
        this.session.restoreConversation(oldHistory, this.cumulativeUsage, oldOriginal, oldOriginalComplete);
        this.state = { ...this.state, toolCount: registry.size };
        this.post({ type: 'state', state: this.state });
      }
    }
    this.pushNotice('info', `MCP settings saved (${toWorkspace ? 'workspace' : 'user'}): ${Object.keys(servers).length} server(s) configured.`);
    this.post({ type: 'mcp-settings-saved', ok: true });
    await this.postMcpSettings();
  }

  /* ------------------------------------------------------ detached processes */

  /** Returns info about all currently running detached (background) processes. */
  getDetachedProcesses(): RunningCommandInfo[] {
    return getDetachedProcesses();
  }

  /** Kills a detached process by PID. Returns true if found and killed. */
  killDetachedProcess(pid: number): boolean {
    return killDetachedProcess(pid);
  }

  /** Kills all running detached processes. Returns the count killed. */
  killAllDetachedProcesses(): number {
    return killAllDetachedProcesses();
  }

  /* ------------------------------------------------------ running commands */

  /** Returns info about all currently running shell commands (detached and non-detached). */
  getRunningCommands(): RunningCommandInfo[] {
    return getRunningCommands();
  }

  /** Returns recent output lines for a running command, for monitoring. */
  getRunningCommandOutput(pid: number): string[] {
    return getRunningCommandOutput(pid);
  }

  /** Kills a running command by PID. Returns true if found and killed. */
  killRunningCommand(pid: number): boolean {
    return killRunningCommand(pid);
  }

  /** Kills all running shell commands. Returns the count killed. */
  killAllRunningCommands(): number {
    return killAllRunningCommands();
  }

  /* ------------------------------------------------------ agent instructions */

  private async collectWorkspaceContext(): Promise<WorkspaceContext | undefined> {
    if (this.host) {
      try {
        return await this.host.getWorkspaceContext?.();
      } catch (err) {
        this.log.warn(`workspace context unavailable: ${(err as Error).message}`);
        return undefined;
      }
    }
    // Before the first task there is no host yet; the editor itself still
    // knows which files are open, and those decide which nested agent files
    // apply.
    try {
      const openFiles = (vscode.workspace.textDocuments ?? [])
        .filter((doc) => doc.uri.scheme === 'file')
        .map((doc) => ({ path: vscode.workspace.asRelativePath(doc.uri, false) }))
        .slice(0, 30);
      return { openFiles, folders: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath) };
    } catch {
      return undefined;
    }
  }

  /** Re-read the agent files and publish the result to the panel. */
  async refreshAgentFiles(notify = false): Promise<AgentFilesResult | undefined> {
    await this.whenReady();
    const root = this.workspaceRoot();
    const config = this.readConfig();
    if (!root) {
      this.lastAgentFiles = undefined;
      this.state = {
        ...this.state,
        agentFiles: [],
        agentFilesCount: 0,
        agentFilesAvailable: 0,
        agentFilesEnabled: config.agentFiles.enabled,
      };
      this.post({ type: 'state', state: this.state });
      return undefined;
    }
    const workspace = await this.collectWorkspaceContext();
    const discovered = discoverAgentFiles({
      root,
      config: config.agentFiles,
      focusPaths: (workspace?.openFiles ?? []).map((file) => file.path),
    });
    // `lastAgentFiles` keeps the unfiltered result: the picker lists every
    // discovered file, including the ones currently pinned out.
    this.lastAgentFiles = discovered;
    this.pruneStaleAgentSelection(discovered);

    const active = selectAgentFiles(discovered, this.agentSelection);
    this.state = {
      ...this.state,
      agentFiles: active.files.map((file) => ({
        displayPath: file.displayPath,
        absolutePath: file.path,
        scope: file.scope,
        origin: file.origin,
        bytes: file.bytes,
        truncated: file.truncated,
      })),
      agentFilesCount: active.files.length,
      agentFilesAvailable: active.available,
      agentFilesEnabled: active.enabled,
      ...(this.agentSelection ? { agentSelection: [...this.agentSelection] } : { agentSelection: undefined }),
    };
    this.post({ type: 'state', state: this.state });
    this.log.info(
      `agent files: ${agentFilesSummary(active)}` +
        (active.selection ? ` (${active.files.length} of ${active.available} selected)` : '') +
        (discovered.skipped.length ? ` (${discovered.skipped.length} skipped)` : ''),
    );
    if (notify) {
      const skipped = discovered.skipped.length ? ` ${discovered.skipped.length} path(s) skipped.` : '';
      const selected = active.selection ? ` ${active.files.length} of ${active.available} selected.` : '';
      void vscode.window.showInformationMessage(
        `Coding Harness: ${agentFilesSummary(active)} (${active.totalBytes} bytes loaded).${selected}${skipped}`,
      );
    }
    return discovered;
  }

  /** Keep missing pins intact: silently falling back could widen permissions. */
  private pruneStaleAgentSelection(discovered: AgentFilesResult): void {
    if (!this.agentSelection) return;
    const known = new Set(discovered.files.map((file) => file.displayPath));
    const missing = this.agentSelection.filter((file) => !known.has(file));
    if (missing.length) {
      this.log.warn(`Selected agent file(s) are missing: ${missing.join(', ')}`);
      this.pushNotice('warn', `Selected agent file(s) could not be loaded (${missing.join(', ')}). Restore them or choose a different selection before running.`);
    }
  }

  /** Everything the agents dialog needs: discovered files plus the current pin. */
  async getAgentSettings(): Promise<AgentSettingsSnapshot> {
    const root = this.workspaceRoot();
    const discovered = await this.refreshAgentFiles();
    const files = discovered?.files ?? [];
    const pinned = this.agentSelection ? new Set(this.agentSelection) : undefined;
    return {
      enabled: discovered?.enabled ?? this.readConfig().agentFiles.enabled,
      selection: this.agentSelection ? [...this.agentSelection] : null,
      files: files.map((file) => ({
        displayPath: file.displayPath,
        scope: file.scope,
        origin: file.origin,
        bytes: file.bytes,
        truncated: file.truncated,
        active: !pinned || pinned.has(file.displayPath),
      })),
      available: files.length,
      root,
    };
  }

  /**
   * Pin the instruction files sent with each task. `null` (or an empty list)
   * means "everything discovered"; anything else must name files that exist.
   */
  async saveAgentSelection(input: unknown): Promise<void> {
    const requested = HarnessController.arrayOfStrings(input);
    if (!requested || requested.length === 0) {
      this.agentSelection = undefined;
    } else {
      const discovered = await this.refreshAgentFiles();
      const known = new Set((discovered?.files ?? []).map((file) => file.displayPath));
      const kept = requested.filter((path) => known.has(path));
      const dropped = requested.filter((path) => !known.has(path));
      if (kept.length === 0) {
        this.post({
          type: 'agent-settings-saved',
          ok: false,
          error: known.size === 0 ? 'No instruction files were found in this workspace.' : 'None of the selected files exist any more.',
        });
        return;
      }
      this.agentSelection = kept;
      if (dropped.length > 0) {
        this.log.warn(`agent selection: ignored ${dropped.length} unknown path(s): ${dropped.join(', ')}`);
      }
    }

    await this.persistAgentSelection();
    this.session?.setAgentSelection(this.agentSelection);
    const discovered = await this.refreshAgentFiles();
    this.post({
      type: 'agent-settings-saved',
      ok: true,
      selection: this.agentSelection ? [...this.agentSelection] : null,
    });
    const available = discovered?.files.length ?? 0;
    const label = this.agentSelection
      ? `${this.agentSelection.length} of ${available} instruction file(s) active: ${this.agentSelection.join(', ')}`
      : `all ${available} discovered instruction file(s) active`;
    this.log.info(`agent selection saved: ${label}`);
    this.pushNotice('info', `Agent instructions — ${label}.`);
  }

  /** Write the pin to workspaceState so it survives a window reload. */
  private async persistAgentSelection(): Promise<void> {
    try {
      await this.context.workspaceState?.update(AGENT_SELECTION_KEY, this.agentSelection);
    } catch (err) {
      this.log.warn(`could not persist the agent selection: ${(err as Error).message}`);
    }
  }

  /** Open one of the loaded agent files, or offer to create one. */
  async openAgentInstructions(): Promise<void> {
    const result = await this.refreshAgentFiles();
    const root = this.workspaceRoot();
    if (!root) {
      void vscode.window.showErrorMessage('Open a folder first.');
      return;
    }
    if (!result || !result.enabled) {
      const enable = await vscode.window.showInformationMessage(
        'Agent instructions are disabled. Enable codingHarness.agentFiles.enabled to load agent.md files.',
        'Open Settings',
      );
      if (enable === 'Open Settings') {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'codingHarness.agentFiles');
      }
      return;
    }
    if (result.files.length === 0) {
      const create = await vscode.window.showInformationMessage(
        'No instruction files were found. Add an agent file to provide project instructions (any .md file under .agents/ works).',
        'Create agent.md',
      );
      if (create === 'Create agent.md') await this.createAgentFile();
      return;
    }
    if (result.files.length === 1) {
      await this.openFile(result.files[0].path);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      result.files.map((file) => ({
        label: file.displayPath,
        description: file.origin === 'user' ? 'user-level' : file.scope ? `applies to ${file.scope}/**` : 'workspace root',
        detail: `${file.bytes} bytes${file.truncated ? ' (truncated)' : ''}`,
        file,
      })),
      { title: 'Coding Harness — agent instruction files', placeHolder: 'Open an instruction file' },
    );
    if (picked) await this.openFile(picked.file.path);
  }

  /** Create a starter `agent.md` at the workspace root (user-initiated only). */
  async createAgentFile(): Promise<void> {
    const root = this.workspaceRoot();
    if (!root) {
      void vscode.window.showErrorMessage('Open a folder first.');
      return;
    }
    const abs = path.join(root, 'agent.md');
    if (fs.existsSync(abs)) {
      await this.openFile(abs);
      return;
    }
    const template = [
      '---',
      'description: Tool instructions for the Coding Harness agent',
      'tools: []',
      '---',
      '',
      '# Agent instructions',
      '',
      'Copy this file into your workspace as `agent.md` (or place it under `.agents/`) to tell the Coding Harness agent which tools it may use and how to work.',
      '',
      'The `tools:` front-matter above is an **opt-in allowlist**. Only tools named here — directly or via a group — are presented to the model and allowed to run. `tools: []` permits no tools.',
      '',
      '## Available tools',
      '',
      '| Tool | What it does | Approval |',
      '| --- | --- | --- |',
      '| `list_files` | List files and directories | never |',
      '| `read_file` | Line-numbered file reads | never |',
      '| `search_text` | Text search across files | never |',
      '| `get_diagnostics` | Language server errors/warnings | never |',
      '| `open_file` | Reveal a file/line in the editor | never |',
      '| `create_file` | Create a new file | per editPolicy |',
      '| `write_file` | Overwrite or append a whole file | per editPolicy |',
      '| `replace_in_file` | Exact-snippet replacement | per editPolicy |',
      '| `delete_file` | Remove one file | always |',
      '| `run_command` | Shell command | per commandPolicy |',
      '| `browser_tool` | Automate a web browser | per browsePolicy |',
      '| `task_list` | Task list management | never |',
      '| `task_decompose` | Split large work into slices | never |',
      '',
      '## Tool groups',
      '',
      'Use a group in `tools:` instead of naming tools one-by-one:',
      '',
      '- `read` — `list_files`, `read_file`, `get_diagnostics`, `open_file`',
      '- `search` — `list_files`, `search_text`',
      '- `edit` — `create_file`, `write_file`, `replace_in_file`, `delete_file`',
      '- `execute` — `run_command`',
      '- `browse` — `browser_tool`',
      '- `subagent` — `delegate_task` (read-only subagent, when enabled)',
      '- `mcp` — all registered `mcp_<server>_<tool>` tools',
      '',
      '## Workflow: analyze → plan → implement → review',
      '',
      'Follow this workflow for every coding task:',
      '',
      '### 1. Analyze',
      '',
      '- Run `list_files` to see the project structure.',
      '- Run `search_text` to find relevant symbols, configs, and patterns.',
      '- Run `read_file` on key files to understand existing code.',
      '- Run `get_diagnostics` to check for existing issues.',
      '',
      '### 2. Plan',
      '',
      '- Use `task_list` to track work items.',
      '- Identify which files need changes.',
      '- Note any commands you will need to run with `run_command`.',
      '',
      '### 3. Implement',
      '',
      '- Read each file before editing with `read_file`.',
      '- Use `create_file` for new files, `write_file` or `replace_in_file` for edits.',
      '- Copy `old_text` verbatim from `read_file` output for `replace_in_file`.',
      '- Run commands with `run_command` as needed.',
      '',
      '### 4. Review',
      '',
      '- Run `get_diagnostics` after edits.',
      '- Run tests or build commands with `run_command`.',
      '- Re-read changed files to confirm correctness.',
      '- Mark task list items as done.',
      '',
      '## Grounding rules',
      '',
      '- Never invent file names or contents — list and read first.',
      '- Read before you write — always `read_file` before editing.',
      '- List before you create — confirm a file does not exist before `create_file`.',
      '- Verify after edits — run `get_diagnostics` and tests before claiming success.',
      '',
      '## Policies',
      '',
      '- `create_file`/`write_file`/`replace_in_file`/`delete_file` are governed by `codingHarness.editPolicy`.',
      '- `run_command` is governed by `codingHarness.commandPolicy`.',
      '- `browser_tool` navigation/actions are governed by `codingHarness.browsePolicy` (`auto-safe`/`ask`/`deny-all`).',
      '- `delete_file` always requires approval.',
      '- `tools: []` or a malformed policy fails closed (no tools).',
      '',
    ].join('\n');
    try {
      fs.writeFileSync(abs, template, 'utf8');
    } catch (err) {
      void vscode.window.showErrorMessage(`Could not create agent.md: ${(err as Error).message}`);
      return;
    }
    await this.openFile(abs);
    await this.refreshAgentFiles();
    // Any .md under .agents/ is loaded too, so code-review.md / test.md work
    // without touching settings; mention it where the user sees the template.
    this.pushNotice(
      'info',
      'Created agent.md documenting all available tools and an analyze → plan → implement → review workflow. Edit its tools list to grant access; .md files under .agents/ are also loaded as instructions.',
    );
  }

  /**
   * Show the exact system context that would be sent with the next task:
   * environment, workspace, files, tool catalogue and the agent files.
   */
  async previewContext(): Promise<void> {
    const root = this.workspaceRoot();
    if (!root) {
      void vscode.window.showErrorMessage('Open a folder first.');
      return;
    }
    const config = this.readConfig();
    const workspace = await this.collectWorkspaceContext();
    const agentFiles = selectAgentFiles(
      discoverAgentFiles({
        root,
        config: config.agentFiles,
        focusPaths: (workspace?.openFiles ?? []).map((file) => file.path),
      }),
      this.agentSelection,
    );
    let diagnostics: string[] | undefined;
    if (config.context.diagnostics) {
      try {
        const host = this.host ?? new VsCodeHost({ root, log: this.log, approvals: this.approvals, browser: this.browserManager });
        const diags = await host.getDiagnostics();
        if (diags.length) diagnostics = summarizeDiagnostics(diags);
      } catch {
        /* no diagnostics available */
      }
    }
    let tools;
    try {
      const specs = this.session?.toolSpecs ?? withDelegationSpec(new ToolRegistry(createDefaultTools()).specs());
      tools = resolveAgentToolPolicy(agentFiles, specs).tools.filter((tool) => config.subagentsEnabled || tool.name !== 'delegate_task');
    } catch (err) {
      void vscode.window.showWarningMessage(`Cannot preview agent tool policy: ${(err as Error).message}`);
      return;
    }
    const prompt = buildSystemPrompt({ root, config, tools, diagnostics, workspace, agentFiles });
    const doc = await vscode.workspace.openTextDocument({ content: prompt, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
    this.log.info(`context preview: ${prompt.length} chars, ${agentFiles.files.length} agent file(s)`);
  }

  /** Undo every file change made during the last task. */
  async revertLastTask(): Promise<void> {
    await this.whenReady();
    if (this.isBusy) {
      void vscode.window.showWarningMessage('Stop or finish the current task before reverting changes.');
      return;
    }
    if (!this.session) {
      void vscode.window.showInformationMessage('Nothing to revert yet.');
      return;
    }
    const report = await this.session.revertLastTask();
    const parts: string[] = [];
    if (report.restored.length) parts.push(`restored ${report.restored.length} file(s)`);
    if (report.deleted.length) parts.push(`removed ${report.deleted.length} new file(s)`);
    if (report.failed.length) parts.push(`${report.failed.length} failed`);
    const summary = parts.length ? parts.join(', ') : 'no files had been changed';

    const detail = [...report.restored, ...report.deleted.map((p) => `${p} (deleted)`)]
      .slice(0, 20)
      .join('\n');
    this.log.info(`revert: ${summary}`);
    this.pushNotice(report.failed.length ? 'warn' : 'info', `Reverted the last task: ${summary}.\n${detail}`);

    if (report.failed.length) {
      void vscode.window.showErrorMessage(`Revert finished with errors: ${report.failed.map((f) => f.path).join(', ')}`);
    }
  }

  async openApprovalDiff(approvalId: string): Promise<void> {
    const item = this.items.find((i): i is Extract<TranscriptItem, { kind: 'approval' }> => i.kind === 'approval' && i.approvalId === approvalId);
    if (!item) return;
    if (item.request.kind !== 'write') {
      void vscode.window.showInformationMessage(item.request.detail, { modal: false });
      return;
    }
    try {
      await showProposalDiff(this.proposals, item.request);
    } catch (err) {
      this.log.warn(`diff preview failed: ${(err as Error).message}`);
    }
  }

  async openFile(relPath: string): Promise<void> {
    const root = this.workspaceRoot();
    if (!root) return;
    const abs = path.isAbsolute(relPath) ? relPath : path.join(root, relPath);
    void vscode.window.showTextDocument(vscode.Uri.file(abs), { preview: false, preserveFocus: false });
  }

  /**
   * Remember an approval request as soon as it is handed to the webview. The
   * card is created by chatView, so this is the only reliable place to get the
   * real request (and its id) into the transcript for diff/remember/undo.
   */
  recordApprovalRequest(id: string, request: ApprovalRequest): void {
    this.liveApprovals.set(id, request);
    this.push({
      id: this.id(),
      kind: 'approval',
      approvalId: id,
      request,
    });
  }

  /** Called by the webview when the user answers an approval card. */
  respondToApproval(id: string, decision: 'apply' | 'reject', remember?: 'kind' | 'all'): void {
    const request = this.liveApprovals.get(id);
    if (decision === 'apply' && remember) {
      this.approvals.rememberAlways(remember === 'all' ? 'all' : (request?.kind ?? 'all'));
    }
    this.liveApprovals.delete(id);
    this.approvals.resolve(id, decision);
    this.patchApproval(id, decision);
    this.post({ type: 'approval-resolved', id, decision, interrupted: false });
  }

  /** Reject pending approvals and close their webview cards. */
  private cancelApprovals(): void {
    for (const id of this.liveApprovals.keys()) {
      this.patchApproval(id, 'reject');
      this.post({ type: 'approval-resolved', id, decision: 'reject', interrupted: true });
    }
    this.liveApprovals.clear();
    this.approvals.cancelAll();
  }

  /** Called by the webview when the user responds to a task-list approval request. */
  respondToTaskListApproval(
    decision: 'approve' | 'reject' | 'edit',
    items?: TaskItem[],
  ): void {
    this.session?.respondToTaskListApproval(decision, items);
  }

  /* -------------------------------------------------------------- events */

  private handleEvent(event: HarnessEvent): void {
    switch (event.type) {
      case 'status':
        this.setStatus(event.status, this.state.busy);
        break;
      case 'compaction-progress':
        this.showCompactionProgress(event.progress);
        break;
      case 'compaction-trace':
        this.recordCompactionTrace(event.trace, event.source);
        break;
      case 'subagent-progress':
        this.activity = { ...this.activity, status: 'subagent', tool: event.tool ?? null,
          detail: event.detail ?? (event.tool ? `Running ${event.tool}` : event.step ? `Read-only investigation · step ${event.step}` : 'Read-only investigation'),
          startedAt: this.activity.status === 'subagent' ? this.activity.startedAt : Date.now() };
        this.postActivity();
        break;
      case 'subagent-event':
        this.handleSubagentEvent(event.id, event.delegation, event.event);
        break;
      case 'step':
        this.state = { ...this.state, step: event.index };
        this.activity = { ...this.activity, status: 'thinking', step: event.index, maxSteps: event.maxSteps, tool: null, detail: null, startedAt: Date.now() };
        this.post({ type: 'status', status: this.state.status, step: event.index, maxSteps: event.maxSteps });
        this.postActivity();
        break;
      case 'assistant-delta':
        this.appendDelta(event.id, event.text);
        break;
      case 'thinking-delta':
        this.appendThinkingDelta(event.id, event.text);
        break;
      case 'thinking':
        this.finishThinking(event.id, event.text, event.durationMs);
        break;
      case 'assistant':
        this.finishAssistant(event.id, event.text, event.final);
        break;
      case 'tool-start':
        this.activity = {
          ...this.activity,
          status: 'executing',
          tool: event.name,
          detail: describeToolCall(event.name, event.args),
          startedAt: Date.now(),
        };
        this.postActivity();
        this.push({
          id: this.id(),
          kind: 'tool',
          toolCallId: event.id,
          name: event.name,
          args: event.args,
          status: 'running',
          startedAt: Date.now(),
        });
        break;
      case 'tool-end': {
        if (event.name === 'delegate_task') this.closeSubagentItems(event.id);
        this.activity = {
          ...this.activity,
          status: 'thinking',
          tool: null,
          detail: null,
          startedAt: Date.now(),
        };
        this.postActivity();
        const existing = this.items.find(
          (i): i is Extract<TranscriptItem, { kind: 'tool' }> => i.kind === 'tool' && i.toolCallId === event.id,
        );
        if (existing) {
          existing.status = event.ok ? 'ok' : 'failed';
          existing.summary = event.summary;
          existing.detail = event.detail;
          existing.durationMs = event.durationMs;
          existing.relPath = event.relPath;
          this.post({ type: 'update', item: existing });
        } else {
          this.push({
            id: this.id(),
            kind: 'tool',
            toolCallId: event.id,
            name: event.name,
            args: '',
            status: event.ok ? 'ok' : 'failed',
            startedAt: Date.now() - event.durationMs,
            summary: event.summary,
            detail: event.detail,
            durationMs: event.durationMs,
            relPath: event.relPath,
          });
        }
        break;
      }
      case 'task-list':
        this.taskListItems = event.items;
        this.post({ type: 'task-list', items: event.items });
        break;
      case 'task-list-approval':
        this.post({
          type: 'task-list-approval',
          action: event.action,
          items: event.items,
          ...(event.action === 'resolved' ? { decision: event.decision } : {}),
        });
        break;
      case 'approval': {
        if (event.phase === 'request') {
          this.push({
            id: this.id(),
            kind: 'approval',
            approvalId: event.id,
            request: event.request,
          });
        } else {
          // The webview card is resolved by respondToApproval() using the
          // ApprovalService id; this event uses the tool-call id.
          this.patchApproval(event.id, event.decision);
        }
        break;
      }
      case 'notice':
        this.pushNotice(event.level, event.message);
        break;
      case 'usage': {
        // Merge cumulative usage
        if (event.usage) {
          if (event.cumulative) {
            this.cumulativeUsage = event.cumulative;
          } else {
            this.cumulativeUsage = mergeUsage(this.cumulativeUsage, event.usage);
          }
          if (event.tokensPerSecond) this.lastTokensPerSecond = event.tokensPerSecond;
          else if (event.durationMs && event.usage.outputTokens) {
            const sec = event.durationMs / 1000;
            if (sec > 0) this.lastTokensPerSecond = event.usage.outputTokens / sec;
          }

          this.state = {
            ...this.state,
            usage: event.usage,
            cumulativeUsage: this.cumulativeUsage,
            tokensPerSecond: this.lastTokensPerSecond,
            contextTokens: event.contextTokens ?? this.state.contextTokens,
            contextWindow: event.contextWindow ?? this.state.contextWindow,
            contextPercent: event.contextPercent ?? this.state.contextPercent,
            serverSideCompactionCount: event.serverSideCompactionCount ?? this.state.serverSideCompactionCount,
          };
          this.post({ type: 'state', state: this.state });
        }
        this.post({
          type: 'usage',
          usage: event.usage,
          step: event.step,
          durationMs: event.durationMs,
          tokensPerSecond: event.tokensPerSecond,
          contextTokens: event.contextTokens,
          contextWindow: event.contextWindow,
          contextPercent: event.contextPercent,
          serverSideCompactionCount: event.serverSideCompactionCount ?? this.state.serverSideCompactionCount,
          cumulative: event.cumulative || this.cumulativeUsage,
        });
        break;
      }
      case 'context': {
        this.state = {
          ...this.state,
          contextTokens: event.contextTokens,
          contextWindow: event.contextWindow,
          contextPercent: event.contextPercent,
          contextBreakdown: event.breakdown,
          serverSideCompactionCount: event.serverSideCompactionCount ?? this.state.serverSideCompactionCount,
        };
        this.post({ type: 'state', state: this.state });
        this.post({ type: 'context', contextTokens: event.contextTokens, contextWindow: event.contextWindow, contextPercent: event.contextPercent, breakdown: event.breakdown, serverSideCompactionCount: event.serverSideCompactionCount });
        break;
      }
      case 'agent-files': {
        const available = event.available ?? event.files.length;
        this.state = {
          ...this.state,
          agentFiles: event.files,
          agentFilesCount: event.files.length,
          agentFilesAvailable: available,
          agentFilesEnabled: event.enabled,
          ...(this.agentSelection ? { agentSelection: [...this.agentSelection] } : { agentSelection: undefined }),
        };
        this.post({ type: 'state', state: this.state });
        if (event.enabled && available === 0 && !this.agentNoticeShown) {
          this.agentNoticeShown = true;
          this.pushNotice(
            'info',
            'No instruction files found. Add AGENTS.md / agent.md, or any .md file under .agents/, to tell the agent how to work in this workspace.',
          );
        }
        if (event.files.length > 0) {
          this.log.info(
            `agent files: ${event.files.map((file) => file.displayPath).join(', ')} (${event.totalBytes} bytes)` +
              (this.agentSelection ? ` — ${event.files.length} of ${available} selected` : '') +
              (event.skipped ? `, ${event.skipped} skipped` : ''),
          );
        }
        break;
      }
      case 'mcp-status': {
        this.state = {
          ...this.state,
          mcpEnabled: event.enabled,
          mcpServers: event.servers,
          mcpToolCount: event.tools,
        };
        this.post({ type: 'state', state: this.state });
        this.post({ type: 'mcp-status', enabled: event.enabled, servers: event.servers, tools: event.tools });
        break;
      }
      case 'done':
        this.push({
          id: this.id(),
          kind: 'done',
          reason: event.reason,
          summary: event.summary,
          filesChanged: event.filesChanged,
          usage: event.usage || this.cumulativeUsage,
          tokensPerSecond: event.tokensPerSecond || this.lastTokensPerSecond,
        });
        break;
      default:
        break;
    }
    if (event.type !== 'status' && event.type !== 'step' && event.type !== 'subagent-event') this.scheduleChatSave();
  }

  private closeSubagentItems(parentId: string): void {
    for (const item of this.items) {
      if (item.source !== 'subagent' || item.parentToolCallId !== parentId) continue;
      if ((item.kind === 'assistant' || item.kind === 'thinking') && item.streaming) {
        const entry = this.streams.get(item.id);
        if (entry?.timer) clearTimeout(entry.timer);
        this.streams.delete(item.id);
        item.streaming = false;
        this.post({ type: 'update', item: { ...item } });
      } else if (item.kind === 'tool' && item.status === 'running') {
        item.status = 'failed';
        item.summary = 'Interrupted';
        item.detail = 'The subagent stopped before this tool finished.';
        this.post({ type: 'update', item: { ...item } });
      }
    }
  }

  private addSubagentItem(item: TranscriptItem): void {
    this.subagentItemIds.add(item.id);
    this.items.push(item);
    this.post({ type: 'item', item: { ...item } });
    this.trimItems();
  }

  private handleSubagentEvent(parentId: string, delegation: number, event: import('../core/types').SubagentDisplayEvent): void {
    const source = { source: 'subagent' as const, parentToolCallId: parentId };
    const prefix = `subagent:${JSON.stringify([parentId, delegation])}`;
    switch (event.type) {
      case 'assistant-delta':
        this.appendDelta(`${prefix}:assistant:${event.id}`, event.text, parentId);
        break;
      case 'assistant':
        this.finishAssistant(`${prefix}:assistant:${event.id}`, event.text, event.final, parentId);
        break;
      case 'thinking-delta':
        this.appendThinkingDelta(`${prefix}:thinking:${event.id}`, event.text, parentId);
        break;
      case 'thinking':
        this.finishThinking(`${prefix}:thinking:${event.id}`, event.text, event.durationMs, parentId);
        break;
      case 'tool-start': {
        const id = `${prefix}:tool:${event.id}`;
        this.addSubagentItem({ ...source, id, kind: 'tool', toolCallId: id, name: event.name.slice(0, 256),
          args: capSubagentText(event.args), status: 'running', startedAt: Date.now() });
        break;
      }
      case 'tool-end': {
        const id = `${prefix}:tool:${event.id}`;
        const item = this.items.find((entry): entry is Extract<TranscriptItem, { kind: 'tool' }> => entry.kind === 'tool' && entry.id === id);
        if (item) {
          item.status = event.ok ? 'ok' : 'failed';
          item.summary = capSubagentText(event.summary);
          item.detail = capSubagentText(event.detail);
          item.durationMs = event.durationMs;
          item.relPath = event.relPath;
          this.post({ type: 'update', item: { ...item } });
        } else {
          this.addSubagentItem({ ...source, id, kind: 'tool', toolCallId: id, name: event.name.slice(0, 256), args: '',
            status: event.ok ? 'ok' : 'failed', summary: capSubagentText(event.summary), detail: capSubagentText(event.detail),
            durationMs: event.durationMs, relPath: event.relPath });
        }
        break;
      }
      case 'notice':
        this.addSubagentItem({ ...source, id: this.id(), kind: 'notice', level: event.level, message: capSubagentText(event.message) });
        break;
    }
  }

  private patchApproval(approvalId: string, decision: 'apply' | 'reject'): void {
    const item = this.items.find(
      (i): i is Extract<TranscriptItem, { kind: 'approval' }> => i.kind === 'approval' && i.approvalId === approvalId,
    );
    if (!item || item.decision) return;
    item.decision = decision;
    this.post({ type: 'update', item });
    this.scheduleChatSave();
  }

  /** Append a streamed fragment; creates the bubble on the first fragment. */
  private appendDelta(id: string, text: string, parentId?: string): void {
    let item = this.items.find(
      (i): i is Extract<TranscriptItem, { kind: 'assistant' }> => i.kind === 'assistant' && i.id === id,
    );
    if (!item) {
      item = { id, kind: 'assistant', text: '', final: false, streaming: true,
        ...(parentId ? { source: 'subagent' as const, parentToolCallId: parentId } : {}) };
      if (parentId) this.addSubagentItem(item);
      else { this.items.push(item); this.post({ type: 'item', item: { ...item } }); }
    }
    if (parentId) {
      if (!item.text.endsWith(SUBAGENT_TRUNCATED)) item.text = capSubagentText(item.text + text.slice(0, MAX_SUBAGENT_TEXT + 1));
    } else item.text += text;

    // Repaint at most ~16 times a second so the webview stays responsive.
    const entry = this.streams.get(id) ?? {};
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        this.post({ type: 'update', item: { ...item! } });
      }, 60);
      this.streams.set(id, entry);
    }
  }

  /** Append a reasoning fragment; creates the thinking lane on first text. */
  private appendThinkingDelta(id: string, text: string, parentId?: string): void {
    let item = this.items.find(
      (i): i is Extract<TranscriptItem, { kind: 'thinking' }> => i.kind === 'thinking' && i.id === id,
    );
    if (!item) {
      item = { id, kind: 'thinking', text: '', streaming: true, startedAt: Date.now(),
        ...(parentId ? { source: 'subagent' as const, parentToolCallId: parentId } : {}) };
      if (parentId) this.addSubagentItem(item);
      else { this.items.push(item); this.post({ type: 'item', item: { ...item } }); }
    }
    if (parentId) {
      if (!item.text.endsWith(SUBAGENT_TRUNCATED)) item.text = capSubagentText(item.text + text.slice(0, MAX_SUBAGENT_TEXT + 1));
    } else item.text += text;

    const entry = this.streams.get(id) ?? {};
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        this.post({ type: 'update', item: { ...item! } });
      }, 80);
      this.streams.set(id, entry);
    }
  }

  /** Close the thinking lane: keep the text, record how long it ran. */
  private finishThinking(id: string, text: string, durationMs: number, parentId?: string): void {
    const entry = this.streams.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    this.streams.delete(id);

    const item = this.items.find(
      (i): i is Extract<TranscriptItem, { kind: 'thinking' }> => i.kind === 'thinking' && i.id === id,
    );
    if (!item) {
      if (parentId && text) this.addSubagentItem({ id, kind: 'thinking', text: capSubagentText(text), streaming: false, durationMs, source: 'subagent', parentToolCallId: parentId });
      return;
    }
    item.text = text ? (item.source === 'subagent' ? capSubagentText(text) : text) : item.text;
    item.streaming = false;
    item.durationMs = durationMs || (item.startedAt ? Date.now() - item.startedAt : 0);
    this.post({ type: 'update', item: { ...item } });
  }

  /** Finalise a model turn: reconcile with the authoritative full text. */
  private finishAssistant(id: string, text: string, final: boolean, parentId?: string): void {
    const entry = this.streams.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    this.streams.delete(id);

    const item = this.items.find(
      (i): i is Extract<TranscriptItem, { kind: 'assistant' }> => i.kind === 'assistant' && i.id === id,
    );

    if (!item) {
      if (!text) return;
      if (parentId) this.addSubagentItem({ id, kind: 'assistant', text: capSubagentText(text), final, source: 'subagent', parentToolCallId: parentId });
      else this.push({ id: id || this.id(), kind: 'assistant', text, final });
      return;
    }
    item.text = text ? (parentId ? capSubagentText(text) : text) : item.text;
    item.final = final;
    item.streaming = false;
    this.post({ type: 'update', item: { ...item } });
  }

  private flushAllStreams(): void {
    for (const [id, entry] of this.streams) {
      if (entry.timer) clearTimeout(entry.timer);
      const item = this.items.find(
        (i): i is Extract<TranscriptItem, { kind: 'assistant' | 'thinking' }> =>
          (i.kind === 'assistant' || i.kind === 'thinking') && i.id === id,
      );
      if (item) {
        item.streaming = false;
        this.post({ type: 'update', item: { ...item } });
      }
    }
    this.streams.clear();
  }

  getCompactionTrace(): { entries: CompactionTraceEntry[]; dropped: number } {
    return { entries: this.compactionTrace.map((entry) => ({ ...entry, images: entry.images.map((image) => ({ ...image })),
      usage: entry.usage ? { ...entry.usage } : undefined })), dropped: this.compactionTraceDropped };
  }

  clearCompactionTrace(): void {
    if (this.compactionTraceTimer) clearTimeout(this.compactionTraceTimer);
    this.compactionTraceTimer = undefined;
    this.compactionTrace = [];
    this.compactionTraceDropped = 0;
    this.post({ type: 'compaction-trace', trace: this.getCompactionTrace() });
  }

  private postCompactionTrace(): void {
    if (this.compactionTraceTimer) clearTimeout(this.compactionTraceTimer);
    this.compactionTraceTimer = undefined;
    this.post({ type: 'compaction-trace', trace: this.getCompactionTrace() });
  }

  private recordCompactionTrace(event: CompactionTraceEvent, source: 'main' | 'subagent' = 'main'): void {
    const limit = 48_000;
    const marker = '\n… [display truncated; model request/response may be longer]';
    const cap = (text: string) => text.length > limit ? text.slice(0, limit) + marker : text;
    if (event.kind === 'begin') { this.clearCompactionTrace(); return; }
    if (event.kind === 'request') {
      this.compactionTrace.push({ request: event.request, attempt: event.attempt, source, provider: event.provider, model: event.model.slice(0, 512),
        maxTokens: event.maxTokens, streaming: event.streaming, prompt: cap(event.prompt),
        images: event.images.slice(0, 40).map((image) => ({ name: image.name?.slice(0, 256), mediaType: image.mediaType.slice(0, 128) })),
        imageCount: event.images.length, response: '', reasoning: '', status: 'waiting', startedAt: Date.now() });
      if (this.compactionTrace.length > 10) { this.compactionTrace.shift(); this.compactionTraceDropped++; }
      this.postCompactionTrace();
      return;
    }
    const entry = this.compactionTrace.find((item) => item.request === event.request);
    if (!entry) return; // User cleared diagnostics while a request was running.
    if (event.kind === 'delta') {
      entry.status = event.channel === 'response' ? 'receiving' : 'reasoning';
      const field = event.channel === 'response' ? 'response' : 'reasoning';
      if (!entry[field].endsWith(marker)) entry[field] = cap(entry[field] + event.text.slice(0, limit + 1));
      if (!this.compactionTraceTimer) this.compactionTraceTimer = setTimeout(() => this.postCompactionTrace(), 200);
    } else if (event.kind === 'complete') {
      if (event.text || !entry.response) entry.response = cap(event.text);
      if (event.reasoning) entry.reasoning = cap(event.reasoning);
      entry.status = 'finished';
      entry.finishedAt = Date.now();
      entry.finishReason = event.finishReason;
      entry.streamComplete = event.streamComplete;
      entry.usage = event.usage;
      if (event.toolCalls?.length) entry.toolCalls = cap(JSON.stringify(event.toolCalls.slice(0, 10).map((call) => ({
        id: call.id.slice(0, 256), name: call.name.slice(0, 256), arguments: call.arguments.slice(0, 4000),
      })), null, 2) + (event.toolCalls.length > 10 ? '\n[additional tool calls omitted]' : ''));
      this.postCompactionTrace();
    } else {
      entry.status = event.cancelled ? 'cancelled' : 'failed';
      entry.finishedAt = Date.now();
      this.postCompactionTrace();
    }
  }

  private showCompactionProgress(progress: CompactionProgress | null): void {
    if (!progress) {
      if (this.activity.status === 'compacting') {
        this.activity = { ...this.activity, status: 'thinking', tool: null, detail: null, startedAt: Date.now() };
        this.postActivity();
      }
      return;
    }
    const phase = progress.phase === 'reasoning' ? `received ${progress.characters ?? 0} reasoning characters` :
      progress.phase === 'receiving' ? `received ${progress.characters ?? 0} summary characters` : 'waiting for provider';
    this.activity = {
      ...this.activity,
      status: 'compacting',
      tool: null,
      detail: `request ${progress.request}, attempt ${progress.attempt}/3 — ${phase} (Stop to cancel)`,
      startedAt: progress.startedAt,
    };
    this.postActivity();
  }

  private postActivity(): void {
    this.post({ type: 'activity', activity: this.activity });
  }

  private push(item: TranscriptItem): void {
    this.items.push(item);
    // Post a snapshot: tool/approval items are mutated in place later (running
    // -> ok, pending -> resolved) and the panel must be told about that with an
    // explicit `update` rather than by inspecting a mutated object.
    this.post({ type: 'item', item: { ...item } });
    this.trimItems();
    this.scheduleChatSave();
  }

  private pushNotice(level: 'info' | 'warn' | 'error', message: string): void {
    this.push({ id: this.id(), kind: 'notice', level, message });
  }

  private setStatus(status: UiState['status'], busy: boolean): void {
    this.state = { ...this.state, status, busy };
    // Leaving the working state must also retire the live activity strip,
    // otherwise it sits there ticking after the task has finished.
    if (status === 'idle') {
      this.activity = { ...this.activity, status: 'idle', tool: null, detail: null, startedAt: 0 };
      this.postActivity();
    }
    this.post({ type: 'state', state: this.state });
  }

  private trimItems(): void {
    let regular = 0;
    let transient = 0;
    const keep: TranscriptItem[] = [];
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      const ephemeral = this.subagentItemIds.has(item.id);
      if ((ephemeral ? ++transient <= MAX_SUBAGENT_ITEMS : ++regular <= MAX_ITEMS)) keep.push(item);
      else if (ephemeral) {
        this.subagentItemIds.delete(item.id);
        const stream = this.streams.get(item.id);
        if (stream?.timer) clearTimeout(stream.timer);
        this.streams.delete(item.id);
        this.post({ type: 'remove-item', id: item.id });
      }
    }
    this.items = keep.reverse();
  }

  private id(): string {
    return `item-${randomUUID()}`;
  }
}

function mergeUsage(a: Usage, b: Usage): Usage {
  const inputTokens = (a.inputTokens ?? 0) + (b.inputTokens ?? 0);
  const outputTokens = (a.outputTokens ?? 0) + (b.outputTokens ?? 0);
  const totalTokens = (a.totalTokens ?? ((a.inputTokens ?? 0) + (a.outputTokens ?? 0))) +
    (b.totalTokens ?? ((b.inputTokens ?? 0) + (b.outputTokens ?? 0)));
  return {
    inputTokens: inputTokens || undefined,
    outputTokens: outputTokens || undefined,
    totalTokens: totalTokens || undefined,
  };
}

/** Short "what is it touching" hint for the activity strip. */
function describeToolCall(name: string, rawArgs: string): string | null {
  try {
    const args = JSON.parse(rawArgs || '{}') as Record<string, unknown>;
    const pick = args.path ?? args.command ?? args.query ?? args.file;
    if (typeof pick !== 'string' || !pick) return null;
    const oneLine = pick.replace(/\s+/g, ' ').trim();
    const value = oneLine.length > 70 ? `${oneLine.slice(0, 67)}…` : oneLine;
    return name === 'run_command' ? `$ ${value}` : value;
  } catch {
    return null;
  }
}

function toTranscriptImage(image: ImageAttachment): TranscriptImage {
  return {
    ...(image.name ? { name: image.name } : {}),
    mediaType: image.mediaType,
    dataUrl: toDataUrl(image),
    bytes: image.bytes,
  };
}
