import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BrowserManager,
  browserTool,
  REQUIRED_BROWSER_TOOL_NAMES,
  type BrowserInvocation,
  type BrowserToolArgs,
  type BrowserToolInvoker,
} from '../core/tools/browserTool';

class FakeInvoker implements BrowserToolInvoker {
  readonly calls: Array<{ name: string; input: Record<string, unknown> }> = [];

  constructor(private readonly available: readonly string[] = REQUIRED_BROWSER_TOOL_NAMES) {}

  async availableTools(): Promise<readonly string[]> {
    return this.available;
  }

  async invoke(name: string, input: Record<string, unknown>): Promise<BrowserInvocation> {
    this.calls.push({ name, input });
    if (name === 'open_browser_page') {
      return { text: `Page ID: page-1\n\nSummary:\nPage Title: Demo\nURL: ${String(input.url)}` };
    }
    if (name === 'navigate_page') {
      return { text: `Navigated to ${String(input.url)}` };
    }
    if (name === 'run_playwright_code') {
      const code = String(input.code);
      let value: unknown = { ok: true };
      if (code.includes('page.screenshot')) value = 'aGVsbG8=';
      else if (code.includes('data-cdh-ref')) {
        value = [{ role: 'button', name: 'Go', ref: 1, selector: '[data-cdh-ref="cdh1"]' }];
      } else if (code.includes('page.url()')) {
        value = { url: 'http://example.com/', title: 'Demo' };
      }
      return { text: `Result: ${JSON.stringify(value)}` };
    }
    return { text: '' };
  }

  find(name: string): Record<string, unknown> | undefined {
    return this.calls.find((call) => call.name === name)?.input;
  }
}

test('browser manager uses VS Code built-in browser tools for navigation and snapshots', async () => {
  const invoker = new FakeInvoker();
  const manager = new BrowserManager(invoker);

  const result = await manager.navigate('http://example.com/');

  assert.equal(result.ok, true);
  assert.equal(result.url, 'http://example.com/');
  assert.equal(result.title, 'Demo');
  assert.deepEqual(result.elements, [{ role: 'button', name: 'Go', ref: 1, selector: '[data-cdh-ref="cdh1"]' }]);
  assert.deepEqual(invoker.find('open_browser_page'), { url: 'http://example.com/', forceNew: true });

  const second = await manager.navigate('http://example.com/next');
  assert.equal(second.ok, true);
  assert.deepEqual(invoker.find('navigate_page'), { pageId: 'page-1', type: 'url', url: 'http://example.com/next' });
});

test('browser manager dispatches interaction actions through built-in tools', async () => {
  const invoker = new FakeInvoker();
  const manager = new BrowserManager(invoker);
  await manager.navigate('http://example.com/');

  const clicked = await manager.click('[data-cdh-ref="cdh1"]');
  assert.equal(clicked.ok, true);
  assert.deepEqual(invoker.find('click_element'), {
    pageId: 'page-1',
    element: '[data-cdh-ref="cdh1"]',
    selector: '[data-cdh-ref="cdh1"]',
  });

  const typed = await manager.type('#search', 'hello');
  assert.equal(typed.ok, true);
  assert.deepEqual(invoker.find('type_in_page'), {
    pageId: 'page-1',
    text: 'hello',
    element: '#search',
    selector: '#search',
  });

  const pressed = await manager.pressKey('Enter');
  assert.equal(pressed.ok, true);
  assert.ok(
    invoker.calls.some(
      (call) => call.name === 'type_in_page' && call.input.key === 'Enter' && !call.input.selector,
    ),
  );

  const pressedOnTarget = await manager.pressKey('Enter', '#search');
  assert.equal(pressedOnTarget.ok, true);
  assert.ok(
    invoker.calls.some(
      (call) =>
        call.name === 'type_in_page' &&
        call.input.key === 'Enter' &&
        call.input.selector === '#search' &&
        call.input.element === '#search',
    ),
  );
});

test('browser manager returns screenshots from the integrated browser page', async () => {
  const invoker = new FakeInvoker();
  const manager = new BrowserManager(invoker);
  await manager.navigate('http://example.com/');

  const result = await manager.screenshot(true);

  assert.equal(result.ok, true);
  assert.equal(result.screenshot, 'aGVsbG8=');
  assert.ok(
    invoker.calls.some(
      (call) => call.name === 'run_playwright_code' && String(call.input.code).includes('fullPage: true'),
    ),
  );
});

test('browser manager reports a clear error when built-in browser tools are missing', async () => {
  const manager = new BrowserManager(new FakeInvoker([]));

  const result = await manager.navigate('http://example.com/');

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /built-in browser tools are not available/i);
  assert.match(result.error ?? '', /workbench\.browser\.enableChatTools/);
});

test('browser manager action failures carry action, target, and retryable context', async () => {
  class FailingInvoker extends FakeInvoker {
    override async invoke(name: string, input: Record<string, unknown>): Promise<BrowserInvocation> {
      if (name === 'navigate_page') throw new Error('net::ERR_NAME_NOT_RESOLVED');
      return super.invoke(name, input);
    }
  }
  const invoker = new FailingInvoker();
  const manager = new BrowserManager(invoker);

  // First navigate establishes the page; second hits navigate_page and fails.
  await manager.navigate('http://example.com/');
  const result = await manager.navigate('http://bad-example.invalid/');

  assert.equal(result.ok, false);
  assert.match(String(result.error ?? ''), /navigate to http:\/\/bad-example\.invalid\/ failed:/);
  assert.equal(result.action, 'navigate');
  assert.equal(result.target, 'http://bad-example.invalid/');
  assert.equal(result.retryable, true);
});

test('browser manager click failures carry action and target context', async () => {
  class FailingInvoker extends FakeInvoker {
    override async invoke(name: string, input: Record<string, unknown>): Promise<BrowserInvocation> {
      if (name === 'click_element') throw new Error('Element not found');
      return super.invoke(name, input);
    }
  }
  const invoker = new FailingInvoker();
  const manager = new BrowserManager(invoker);
  await manager.navigate('http://example.com/');

  const result = await manager.click('[data-cdh-ref="missing"]');

  assert.equal(result.ok, false);
  assert.match(String(result.error ?? ''), /click failed:/);
  assert.equal(result.action, 'click');
  assert.equal(result.target, '[data-cdh-ref="missing"]');
  assert.equal(result.retryable, true);
});

test('browser manager click without selector or coordinates reports non-retryable failure', async () => {
  const invoker = new FakeInvoker();
  const manager = new BrowserManager(invoker);
  await manager.navigate('http://example.com/');

  const result = await manager.click(undefined, undefined, undefined);

  assert.equal(result.ok, false);
  assert.match(String(result.error ?? ''), /click requires a selector or x\/y coordinates/);
  assert.equal(result.action, 'click');
  assert.equal(result.retryable, false);
});

test('browser manager failures with undefined error details produce a clear message', async () => {
  class UndefinedErrInvoker extends FakeInvoker {
    override async invoke(name: string, input: Record<string, unknown>): Promise<BrowserInvocation> {
      if (name === 'type_in_page') throw undefined;
      return super.invoke(name, input);
    }
  }
  const invoker = new UndefinedErrInvoker();
  const manager = new BrowserManager(invoker);
  await manager.navigate('http://example.com/');

  const result = await manager.type('#search', 'hello');

  assert.equal(result.ok, false);
  assert.match(String(result.error ?? ''), /type\(#search\) failed:/);
  assert.equal(result.action, 'type');
  assert.equal(result.target, '#search');
});

test('browserTool requires approval under ask policy for state-changing actions', async () => {
  const state = { prompts: 0 };
  const ctx = {
    host: { browser: new BrowserManager(new FakeInvoker()), log: () => {} },
    config: { browsePolicy: 'ask' },
    signal: undefined,
    approval: async () => { state.prompts++; return 'apply'; },
  } as unknown as Parameters<typeof browserTool.run>[1];
  const args: BrowserToolArgs = { action: 'navigate', url: 'http://example.com/' };

  const result = await browserTool.run(args, ctx);

  assert.equal(result.ok, true);
  assert.equal(state.prompts, 1, 'ask policy should prompt once per state-changing action');
});

test('browserTool does not prompt under auto-safe policy (default)', async () => {
  const state = { prompts: 0 };
  const ctx = {
    host: { browser: new BrowserManager(new FakeInvoker()), log: () => {} },
    config: { browsePolicy: 'auto-safe' },
    signal: undefined,
    approval: async () => { state.prompts++; return 'apply'; },
  } as unknown as Parameters<typeof browserTool.run>[1];
  const args: BrowserToolArgs = { action: 'navigate', url: 'http://example.com/' };

  const result = await browserTool.run(args, ctx);

  assert.equal(result.ok, true);
  assert.equal(state.prompts, 0, 'auto-safe should not prompt for routine navigation');
});

test('browserTool blocks all actions under deny-all policy', async () => {
  const state = { prompts: 0 };
  const ctx = {
    host: { browser: new BrowserManager(new FakeInvoker()), log: () => {} },
    config: { browsePolicy: 'deny-all' },
    signal: undefined,
    approval: async () => { state.prompts++; return 'apply'; },
  } as unknown as Parameters<typeof browserTool.run>[1];
  const args: BrowserToolArgs = { action: 'navigate', url: 'http://example.com/' };

  const result = await browserTool.run(args, ctx);

  assert.equal(result.ok, false);
  assert.match(String(result.summary ?? ''), /browser disabled/i);
  assert.equal(state.prompts, 0, 'deny-all should not prompt');
});

test('browserTool.run navigate failure returns actionable content and meta', async () => {
  class FailingInvoker extends FakeInvoker {
    override async invoke(name: string, input: Record<string, unknown>): Promise<BrowserInvocation> {
      if (name === 'navigate_page') throw new Error('net::ERR_NAME_NOT_RESOLVED');
      return super.invoke(name, input);
    }
  }
  const invoker = new FailingInvoker();
  const manager = new BrowserManager(invoker);
  await manager.navigate('http://example.com/'); // establish page

  const ctx = {
    host: { browser: manager, log: () => {} },
    config: { browsePolicy: 'auto-safe' },
    signal: undefined,
    approval: async () => 'apply',
  } as unknown as Parameters<typeof browserTool.run>[1];

  const result = await browserTool.run({ action: 'navigate', url: 'http://bad-example.invalid/' }, ctx);

  assert.equal(result.ok, false);
  assert.match(String(result.content ?? ''), /net::ERR_NAME_NOT_RESOLVED/);
  assert.match(String(result.content ?? ''), /retry/);
  assert.match(String(result.summary ?? ''), /browser error/);
  assert.equal(result.meta?.action, 'navigate');
  assert.equal(result.meta?.target, 'http://bad-example.invalid/');
  assert.equal(result.meta?.retryable, true);
});

test('browserTool.run click failure with undefined error produces clear content', async () => {
  class UndefinedErrInvoker extends FakeInvoker {
    override async invoke(name: string, input: Record<string, unknown>): Promise<BrowserInvocation> {
      if (name === 'click_element') throw undefined;
      return super.invoke(name, input);
    }
  }
  const invoker = new UndefinedErrInvoker();
  const manager = new BrowserManager(invoker);
  await manager.navigate('http://example.com/');

  const ctx = {
    host: { browser: manager, log: () => {} },
    config: { browsePolicy: 'auto-safe' },
    signal: undefined,
    approval: async () => 'apply',
  } as unknown as Parameters<typeof browserTool.run>[1];

  const result = await browserTool.run({ action: 'click', selector: '[data-cdh-ref="x"]' }, ctx);

  assert.equal(result.ok, false);
  assert.match(String(result.content ?? ''), /click/);
  assert.match(String(result.content ?? ''), /unknown error/);
  assert.equal(result.meta?.action, 'click');
  assert.equal(result.meta?.retryable, true);
});

test('browserTool.run non-retryable failure does not suggest retry', async () => {
  const invoker = new FakeInvoker();
  const manager = new BrowserManager(invoker);
  await manager.navigate('http://example.com/');

  const ctx = {
    host: { browser: manager, log: () => {} },
    config: { browsePolicy: 'auto-safe' },
    signal: undefined,
    approval: async () => 'apply',
  } as unknown as Parameters<typeof browserTool.run>[1];

  // click without selector or coordinates -> non-retryable
  const result = await browserTool.run({ action: 'click' }, ctx);

  assert.equal(result.ok, false);
  assert.match(String(result.content ?? ''), /click/);
  assert.equal(result.meta?.retryable, false);
});
