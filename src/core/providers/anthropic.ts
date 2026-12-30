import type { ChatMessage, ChatRequest, Provider, ProviderResponse, ToolCall } from '../types';
import { httpError, parseRetryAfter } from './errors';

export interface AnthropicProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

interface AnthropicBlock {
  type: string;
  text?: string;
  /** Present on `type: "thinking"` blocks (extended thinking). */
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

interface AnthropicResponse {
  content?: AnthropicBlock[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  error?: { message?: string };
}

/** Anthropic Messages API provider (Claude), with SSE streaming. */
export class AnthropicProvider implements Provider {
  readonly id = 'anthropic';
  readonly label = 'Anthropic';

  constructor(private readonly opts: AnthropicProviderOptions = {}) {}

  private endpoint(): string {
    const raw = (this.opts.baseUrl?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '');
    if (/\/v1\/messages$/.test(raw)) return raw;
    if (/\/v1$/.test(raw)) return `${raw}/messages`;
    return `${raw}/v1/messages`;
  }

  async chat(req: ChatRequest): Promise<ProviderResponse> {
    const streaming = Boolean(req.onDelta);
    const { system, messages } = toAnthropicMessages(req.messages);

    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens ?? 2048,
      temperature: req.temperature,
      messages,
      stream: streaming,
    };
    if (system.length > 0) body.system = system;
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await fetch(this.endpoint(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(this.opts.apiKey ? { 'x-api-key': this.opts.apiKey } : {}),
        ...(this.opts.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok) {
      const raw = await res.text();
      let detail = raw.slice(0, 500);
      try {
        const parsed = JSON.parse(raw) as AnthropicResponse;
        if (parsed.error?.message) detail = parsed.error.message;
      } catch {
        /* keep raw */
      }
      const hint =
        res.status === 401
          ? ' Check the API key (Coding Harness: Set API Key).'
          : res.status === 404
            ? ' Check codingHarness.model and codingHarness.baseUrl.'
            : '';
      throw httpError(
        res.status,
        `HTTP ${res.status} from ${this.endpoint()}: ${detail}${hint}`,
        parseRetryAfter(res.headers.get('retry-after')),
      );
    }

    const contentType = res.headers.get('content-type') ?? '';
    if (streaming && res.body && /text\/event-stream/i.test(contentType)) {
      return readAnthropicStream(res.body, req.onDelta!, req.signal, req.onThinking);
    }

    const raw = await res.text();
    let json: AnthropicResponse;
    try {
      json = JSON.parse(raw) as AnthropicResponse;
    } catch {
      throw new Error(`Anthropic returned non-JSON: ${raw.slice(0, 300)}`);
    }

    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of json.content ?? []) {
      if (block.type === 'thinking' && block.thinking) thinkingParts.push(block.thinking);
      if (block.type === 'text' && block.text) textParts.push(block.text);
      if (block.type === 'tool_use' && block.name) {
        toolCalls.push({
          id: block.id ?? `toolu_${toolCalls.length}`,
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        });
      }
    }
    const text = textParts.join('\n').trim();
    const thinking = thinkingParts.join('\n').trim();
    if (thinking && req.onThinking) req.onThinking(thinking, true);
    if (text && req.onDelta) req.onDelta(text);

    return {
      text,
      toolCalls,
      finishReason: json.stop_reason,
      usage: json.usage ? anthropicUsage(json.usage) : undefined,
      thinking: thinking || undefined,
    };
  }
}

function anthropicUsage(usage: NonNullable<AnthropicResponse['usage']>): import('../types').Usage {
  const cached = usage.cache_read_input_tokens ?? 0;
  const created = usage.cache_creation_input_tokens ?? 0;
  return {
    inputTokens: (usage.input_tokens ?? 0) + cached + created,
    outputTokens: usage.output_tokens,
    ...(cached ? { cachedTokens: cached } : {}),
  };
}

/* --------------------------------------------------------------- streaming */

interface PartialBlock {
  id: string;
  name: string;
  json: string;
}

/**
 * Anthropic streams typed events: `content_block_delta` carries text fragments
 * or partial tool-use JSON, which we reassemble into the usual response shape.
 */
export async function readAnthropicStream(
  body: ReadableStream<Uint8Array>,
  onDelta: (text: string) => void,
  signal?: AbortSignal,
  onThinking?: (text: string) => void,
): Promise<ProviderResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const blocks = new Map<number, PartialBlock>();
  let buffer = '';
  let text = '';
  let thinking = '';
  let stopReason: string | undefined;
  let streamComplete = false;
  let inputTokens: number | undefined;
  let cachedTokens: number | undefined;
  let outputTokens: number | undefined;
  let errorMessage: string | undefined;

  const handleData = (payload: string): void => {
    const data = payload.trim();
    if (!data) return;
    let event: any;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }

    switch (event.type) {
      case 'message_start': {
        const usage = event.message?.usage;
        if (usage) {
          const normalized = anthropicUsage(usage);
          inputTokens = normalized.inputTokens;
          cachedTokens = normalized.cachedTokens;
        }
        break;
      }
      case 'content_block_start': {
        const block = event.content_block ?? {};
        if (block.type === 'tool_use') {
          blocks.set(event.index ?? 0, { id: block.id ?? '', name: block.name ?? '', json: '' });
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          thinking += block.thinking;
          onThinking?.(block.thinking);
        }
        break;
      }
      case 'content_block_delta': {
        const delta = event.delta ?? {};
        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          // Extended thinking streams here; `signature_delta` chunks are skipped.
          thinking += delta.thinking;
          onThinking?.(delta.thinking);
        } else if (delta.type === 'text_delta' && delta.text) {
          text += delta.text;
          onDelta(delta.text);
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const index = event.index ?? 0;
          const entry = blocks.get(index) ?? { id: '', name: '', json: '' };
          entry.json += delta.partial_json;
          blocks.set(index, entry);
        }
        break;
      }
      case 'message_delta':
        stopReason = event.delta?.stop_reason ?? stopReason;
        if (stopReason) streamComplete = true;
        outputTokens = event.usage?.output_tokens ?? outputTokens;
        break;
      case 'message_stop':
        streamComplete = true;
        break;
      case 'error':
        errorMessage = event.error?.message ?? 'stream error';
        break;
      default:
        break;
    }
  };

  try {
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        // `event:` lines carry the type; the JSON payload we need is on `data:`.
        if (line.startsWith('data:')) handleData(line.slice(5));
        newline = buffer.indexOf('\n');
      }
    }
    if (buffer.startsWith('data:')) handleData(buffer.slice(5));
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }

  if (errorMessage) throw new Error(`Anthropic stream error: ${errorMessage}`);

  const toolCalls: ToolCall[] = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, block]) => block.name)
    .map(([index, block]) => ({
      id: block.id || `toolu_${index}`,
      name: block.name,
      arguments: block.json.trim() || '{}',
    }));

  return {
    text,
    toolCalls,
    finishReason: stopReason,
    streamComplete,
    usage: inputTokens || outputTokens ? { inputTokens, outputTokens, ...(cachedTokens ? { cachedTokens } : {}) } : undefined,
    thinking: thinking || undefined,
  };
}

/**
 * Anthropic wants the system prompt lifted out of the message list, and every
 * tool result for one assistant turn batched into a single following user turn.
 * System messages become text blocks (not one joined string) so a message the
 * harness marked `cacheControl` can carry an ephemeral cache breakpoint after
 * the stable static prefix; later unmarked blocks (volatile context) stay
 * outside the cached prefix.
 */
export function toAnthropicMessages(messages: ChatMessage[]): {
  system: Array<Record<string, unknown>>;
  messages: unknown[];
} {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => ({
      type: 'text',
      text: m.content,
      ...(m.cacheControl ? { cache_control: { type: 'ephemeral' } } : {}),
    }));

  const out: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
  let pendingToolResults: Array<Record<string, unknown>> = [];

  const flushToolResults = () => {
    if (pendingToolResults.length === 0) return;
    out.push({ role: 'user', content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const m of messages) {
    if (m.role === 'system') continue;

    if (m.role === 'tool') {
      pendingToolResults.push({
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: m.content || '(no output)',
      });
      continue;
    }

    flushToolResults();

    if (m.role === 'assistant') {
      const content: Array<Record<string, unknown>> = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(c.arguments || '{}');
        } catch {
          input = { raw: c.arguments };
        }
        content.push({ type: 'tool_use', id: c.id, name: c.name, input });
      }
      if (content.length === 0) continue;
      out.push({ role: 'assistant', content });
      continue;
    }

    // Vision: images ride along as base64 blocks before the prompt text, the
    // order Anthropic recommends for "look at this, then do X" prompts.
    if (m.images?.length) {
      const content: Array<Record<string, unknown>> = m.images.map((image) => ({
        type: 'image',
        source: { type: 'base64', media_type: image.mediaType, data: image.data },
      }));
      if (m.content) content.push({ type: 'text', text: m.content });
      out.push({ role: 'user', content });
      continue;
    }

    out.push({ role: 'user', content: m.content });
  }

  flushToolResults();
  return { system, messages: out };
}
