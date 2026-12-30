import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';

import { HarnessSession } from '../core/agent';
import { discoverAgentFiles } from '../core/agentFiles';
import { OpenAiCompatibleProvider } from '../core/providers/openai';
import { toAnthropicMessages } from '../core/providers/anthropic';
import { buildSystemPrompt, buildSystemPromptParts } from '../core/prompt';
import { ToolRegistry } from '../core/tools';
import {
  DEFAULT_CONFIG,
  resolveConfig,
  sortToolSpecs,
  type ApprovalDecision,
  type ChatRequest,
  type HarnessConfig,
  type HarnessHost,
  type Provider,
  type Tool,
} from '../core/types';

/* --------------------------------------------------------------- helpers */

const tmpDirs: string[] = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTmp(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-cache-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function config(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return resolveConfig({ ...DEFAULT_CONFIG, ...overrides });
}

function fakeTool(name: string, content = ''): Tool {
  return {
    name,
    description: `${name} description`,
    parameters: { type: 'object' },
    async run() {
      return { ok: true, content };
    },
  };
}

class Host implements HarnessHost {
  constructor(readonly workspaceRoot: string) {}
  log(): void {}
  async requestApproval(): Promise<ApprovalDecision> {
    return 'apply';
  }
  async getDiagnostics() {
    return [];
  }
  getWorkspaceContext() {
    return { editor: { name: 'Visual Studio Code', version: '1.0.0' }, openFiles: [] };
  }
}

function recordingProvider(seen: ChatRequest[]): Provider {
  return {
    id: 'test',
    label: 'test',
    async chat(req) {
      seen.push(req);
      return { text: 'Done.', toolCalls: [] };
    },
  };
}

/* --------------------------------------------------- system prompt split */

test('system prompt splits into a stable static prefix and a volatile dynamic tail', () => {
  const root = makeTmp({ 'AGENTS.md': 'Always run the tests.\n' });
  const opts = {
    root,
    config: config(),
    tools: [
      { name: 'read_file', description: 'Read a file.', parameters: { type: 'object' as const } },
      { name: 'create_file', description: 'Create a file.', parameters: { type: 'object' as const } },
    ],
    diagnostics: ['src/a.ts:4 ERROR expected ;'],
    workspace: {
      editor: { name: 'Visual Studio Code', version: '1.95.0' },
      activeFile: { path: 'src/a.ts', languageId: 'typescript', lineCount: 20, active: true },
      openFiles: [{ path: 'src/a.ts', languageId: 'typescript', lineCount: 20, active: true }],
    },
    agentFiles: discoverAgentFiles({ root, config: DEFAULT_CONFIG.agentFiles }),
  };

  const { staticText, dynamicText } = buildSystemPromptParts(opts);

  // Static prefix: tool catalogue (sorted) + agent instructions, nothing volatile.
  assert.match(staticText, /# Tools/);
  assert.match(staticText, /# Agent instructions/);
  assert.match(staticText, /Always run the tests\./);
  assert.ok(
    staticText.indexOf('`read_file`') < staticText.indexOf('`create_file`'),
    'tool catalogue preserves the caller (session) order',
  );
  assert.doesNotMatch(staticText, /Time:/);
  assert.doesNotMatch(staticText, /Active file:/);
  assert.doesNotMatch(staticText, /ERROR expected/);
  assert.doesNotMatch(staticText, /# Environment/);

  // Dynamic tail: timestamp, git facts, open editors, diagnostics.
  assert.match(dynamicText, /# Environment/);
  assert.match(dynamicText, /Time:/);
  assert.match(dynamicText, /Active file: src\/a\.ts/);
  assert.match(dynamicText, /src\/a\.ts:4 ERROR expected/);

  // The combined prompt is the static prefix followed by the dynamic tail
  // (the tail is regenerated, so its timestamp may differ by a few ms).
  const combined = buildSystemPrompt(opts);
  assert.ok(combined.startsWith(`${staticText}\n\n# Environment`), 'static prefix first, dynamic tail after');
  assert.match(combined, /Time:/);
  assert.ok(combined.indexOf('# Tools') < combined.indexOf('# Environment'), 'static prefix comes first');
});

/* --------------------------------------------------------- tool ordering */

test('tool specs serialize in canonical name order regardless of registration order', () => {
  const registry = new ToolRegistry([fakeTool('zeta'), fakeTool('alpha'), fakeTool('mid')]);
  assert.deepEqual(
    registry.specs().map((s) => s.name),
    ['alpha', 'mid', 'zeta'],
  );

  const input = [
    { name: 'zeta', description: '', parameters: { type: 'object' as const } },
    { name: 'alpha', description: '', parameters: { type: 'object' as const } },
  ];
  assert.deepEqual(sortToolSpecs(input).map((s) => s.name), ['alpha', 'zeta']);
  assert.deepEqual(input.map((s) => s.name), ['zeta', 'alpha'], 'input array is not mutated');
});

/* ------------------------------------------------------------- providers */

test('OpenAI provider sends prompt_cache_key, preserves caller tool order, and surfaces cached tokens', async () => {
  const bodies: Array<Record<string, any>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'ok' } }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 3,
          total_tokens: 15,
          prompt_tokens_details: { cached_tokens: 9 },
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const provider = new OpenAiCompatibleProvider({ baseUrl: 'https://example.invalid/v1', apiKey: 'test' });
    const tools = [
      { name: 'zeta', description: 'z', parameters: { type: 'object' as const } },
      { name: 'alpha', description: 'a', parameters: { type: 'object' as const } },
    ];

    const withKey = await provider.chat({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      tools,
      promptCacheKey: 'conversation-123',
    });
    assert.equal(withKey.usage?.cachedTokens, 9, 'cached prompt tokens are surfaced');

    await provider.chat({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      tools,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(bodies[0].prompt_cache_key, 'conversation-123');
  assert.deepEqual(
    bodies[0].tools.map((t: any) => t.function.name),
    ['zeta', 'alpha'],
    'tools are serialized in the order given (the session owns canonical ordering)',
  );
  assert.ok(!('prompt_cache_key' in bodies[1]), 'no key is sent for one-shot requests without one');
});

test('Anthropic mapping puts the cache breakpoint on the marked static block only', () => {
  const { system } = toAnthropicMessages([
    { role: 'system', content: 'static prefix', cacheControl: true },
    { role: 'system', content: 'volatile tail' },
    { role: 'user', content: 'hi' },
  ]);
  assert.deepEqual(system, [
    { type: 'text', text: 'static prefix', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'volatile tail' },
  ]);

  const unmarked = toAnthropicMessages([
    { role: 'system', content: 'only system' },
    { role: 'user', content: 'hi' },
  ]);
  assert.deepEqual(unmarked.system, [{ type: 'text', text: 'only system' }]);
  assert.ok(!JSON.stringify(unmarked.system).includes('cache_control'));
});

/* ------------------------------------------------------- session behaviour */

test('one conversation reuses one prompt_cache_key and a byte-identical static prefix across tasks', async () => {
  const dir = makeTmp({
    'agent.md': '---\ntools: [inspect]\n---\n',
    'AGENTS.md': 'Follow the project rules.\n',
  });
  const c = config({ compaction: { ...DEFAULT_CONFIG.compaction, enabled: false } });
  const seen: ChatRequest[] = [];
  const session = new HarnessSession({
    host: new Host(dir),
    provider: recordingProvider(seen),
    tools: new ToolRegistry([fakeTool('inspect')]),
    config: c,
  });

  await session.runTask('First task.', () => {});
  await session.runTask('Second task.', () => {});
  assert.equal(seen.length, 2);

  const [firstKey, secondKey] = seen.map((r) => r.promptCacheKey);
  assert.ok(firstKey, 'a prompt cache key is sent on the main loop');
  assert.equal(secondKey, firstKey, 'the key is stable across tasks of one conversation');

  // Static system message is first, marked for caching, and byte-identical.
  assert.equal(seen[0].messages[0].role, 'system');
  assert.equal(seen[0].messages[0].cacheControl, true);
  assert.equal(seen[1].messages[0].content, seen[0].messages[0].content);
  assert.match(seen[0].messages[0].content, /Follow the project rules\./);

  // Volatile context rides as an ephemeral tail message after the
  // conversation: last on the wire, never stored in history.
  assert.equal(seen[0].messages[1].role, 'user', 'user message follows the static system prefix directly');
  const tail = seen[0].messages[seen[0].messages.length - 1];
  assert.equal(tail.role, 'system');
  assert.match(tail.content, /# Environment/);
  assert.match(tail.content, /Time:/);
  assert.ok(
    !session.transcript.some((m) => m.content.includes('# Environment')),
    'the dynamic tail is not stored in conversation history',
  );

  // A new conversation gets a different key; reset() also rotates it.
  const seen2: ChatRequest[] = [];
  const other = new HarnessSession({
    host: new Host(dir),
    provider: recordingProvider(seen2),
    tools: new ToolRegistry([fakeTool('inspect')]),
    config: c,
  });
  await other.runTask('Other conversation.', () => {});
  assert.ok(seen2[0].promptCacheKey);
  assert.notEqual(seen2[0].promptCacheKey, firstKey);

  session.reset();
  await session.runTask('After reset.', () => {});
  assert.notEqual(seen[2].promptCacheKey, firstKey, 'reset starts a new conversation/key');
});

test('oversized tool output from any tool is capped once at ingestion, keeping head and tail', async () => {
  const dir = makeTmp({ 'agent.md': '---\ntools: [big]\n---\n' });
  const big: Tool = {
    name: 'big',
    description: 'Return a huge payload',
    parameters: { type: 'object' },
    async run() {
      return { ok: true, content: `HEADMARKER${'x'.repeat(100_000)}TAILMARKER` };
    },
  };
  const seen: ChatRequest[] = [];
  let turn = 0;
  const provider: Provider = {
    id: 'test',
    label: 'test',
    async chat(req) {
      seen.push(req);
      turn++;
      if (turn === 1) {
        return { text: 'Calling big.', toolCalls: [{ id: 'c1', name: 'big', arguments: '{}' }] };
      }
      return { text: 'Done.', toolCalls: [] };
    },
  };
  const session = new HarnessSession({
    host: new Host(dir),
    provider,
    tools: new ToolRegistry([big]),
    config: config({ compaction: { ...DEFAULT_CONFIG.compaction, enabled: false } }),
  });

  const result = await session.runTask('Call big.', () => {});
  assert.equal(result.outcome, 'complete');

  const toolMessage = seen[1].messages.find((m) => m.role === 'tool');
  assert.ok(toolMessage, 'the tool result was fed back to the model');
  assert.ok(toolMessage.content.length < 41_000, `capped at ingestion (got ${toolMessage.content.length})`);
  assert.match(toolMessage.content, /HEADMARKER/);
  assert.match(toolMessage.content, /TAILMARKER/);
  assert.match(toolMessage.content, /\[tool output truncated: \d+ characters omitted\]/);

  // The stored transcript holds the same capped text — messages are not
  // edited after the fact.
  const stored = session.transcript.find((m) => m.role === 'tool');
  assert.equal(stored?.content, toolMessage.content);
});

test('tool order is frozen per session: new tools append at the end, revoked tools are omitted', async () => {
  const dir = makeTmp({ 'agent.md': '---\ntools: [zeta, alpha]\n---\n' });
  const c = config({ compaction: { ...DEFAULT_CONFIG.compaction, enabled: false } });
  const seen: ChatRequest[] = [];
  const session = new HarnessSession({
    host: new Host(dir),
    provider: recordingProvider(seen),
    tools: new ToolRegistry([fakeTool('alpha'), fakeTool('beta'), fakeTool('zeta')]),
    config: c,
  });
  const names = (i: number) => seen[i].tools.map((t) => t.name);

  await session.runTask('One.', () => {});
  assert.deepEqual(names(0), ['alpha', 'zeta']);

  // A tool that becomes available later is appended at the end, not inserted
  // alphabetically (which would shift the serialized prefix mid-session).
  fs.writeFileSync(path.join(dir, 'agent.md'), '---\ntools: [alpha, beta, zeta]\n---\n');
  await session.runTask('Two.', () => {});
  assert.deepEqual(names(1), ['alpha', 'zeta', 'beta']);

  // A revoked tool is omitted even though that changes the prefix: permission
  // enforcement always wins over cache stability.
  fs.writeFileSync(path.join(dir, 'agent.md'), '---\ntools: [alpha, zeta]\n---\n');
  await session.runTask('Three.', () => {});
  assert.deepEqual(names(2), ['alpha', 'zeta']);
});
