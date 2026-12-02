import * as vscode from 'vscode';
import { PROMPT_FRAMEWORKS } from '../core/agent';
import type { HarnessController } from './controller';
import type { Logger } from './log';

/**
 * Manages a compact, standalone webview panel for prompt refinement.
 *
 * The user enters an initial request, optionally enables repository file
 * access, clicks "Refine" to have the model rewrite it into a clear coding
 * task prompt, can edit the result, then clicks "Submit" to start the work.
 *
 * Everything stateful (the refined prompt text) lives in this class; the
 * HTML/CSS/JS is purely presentational.
 */
export class RefineView {
  private panel?: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private refinedPrompt = '';

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: HarnessController,
    private readonly log: Logger,
  ) {}

  /** Show the refinement panel, creating it if necessary. */
  async show(): Promise<void> {
    if (this.panel) {
      this.panel.reveal();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'codingHarness.refine',
      'Coding Harness — Refine Prompt',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
      },
    );

    this.panel.webview.html = this.getHtml();
    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.refinedPrompt = '';
    });

    this.panel.webview.onDidReceiveMessage((message) => {
      void this.handle(message).catch((err) =>
        this.log.warn(`refine panel message failed: ${(err as Error).message}`),
      );
    });
  }

  private getHtml(): string {
    const nonce = makeNonce();
    const asset = (name: string) =>
      this.panel!.webview.asWebviewUri(
        vscode.Uri.joinPath(this.extensionUri, 'media', name),
      ).toString();
    const csp = [
      "default-src 'none'",
      `style-src ${this.panel!.webview.cspSource}`,
      `img-src ${this.panel!.webview.cspSource} data:`,
      `font-src ${this.panel!.webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <title>Refine Prompt — Coding Harness</title>
  <link rel="stylesheet" href="${asset('refine.css')}" nonce="${nonce}" />
</head>
<body>
  <div class="container">
    <header class="header">
      <h1>Refine Prompt</h1>
      <div class="subtitle">Turn your request into a clear coding task</div>
    </header>

    <section class="section">
      <label class="label">Your request</label>
      <textarea id="initialPrompt" placeholder="e.g. add input validation to the signup endpoint and run the tests"></textarea>
      <div class="hint">What would you like the agent to do?</div>
    </section>

    <section class="section">
      <label class="checkbox-label">
        <input type="checkbox" id="useRepoFiles" />
        Use repository files as context
      </label>
      <div class="hint">When enabled, open files and workspace structure are used to make the refined prompt more specific.</div>
    </section>

    <section class="section">
      <label class="label">Framework</label>
      <select id="framework">
        <option value="">None (general refinement)</option>
${PROMPT_FRAMEWORKS.map(
  (f) => `        <option value="${f.id}">${f.name} — ${f.description}</option>`,
).join('\n')}
      </select>
      <div class="hint">Choose a proven structure (APE, RACE, CARE, …) for the refined prompt.</div>
    </section>

    <div class="button-row">
      <button id="btnRefine" class="btn btn-primary">Refine</button>
      <button id="btnCancel" class="btn btn-secondary">Cancel</button>
    </div>

    <section class="section hidden" id="refinedSection">
      <label class="label">Refined prompt (editable)</label>
      <textarea id="refinedPrompt" readonly></textarea>
      <div class="hint">Edit the refined prompt if needed, then submit.</div>
    </section>

    <div class="button-row hidden" id="submitRow">
      <button id="btnSubmit" class="btn btn-success">Submit — Start Work</button>
      <button id="btnCancel2" class="btn btn-secondary">Cancel</button>
    </div>

    <div id="error" class="error hidden"></div>
  </div>

  <script nonce="${nonce}" src="${asset('refine.js')}"></script>
</body>
</html>`;
  }

  private async handle(message: any): Promise<void> {
    if (!message || typeof message.type !== 'string') return;

    switch (message.type) {
      case 'refine': {
        const initial = String(message.text ?? '').trim();
        if (!initial) {
          this.post({ type: 'error', message: 'Please enter a request before refining.' });
          return;
        }
        const useRepoFiles = Boolean(message.useRepoFiles);
        const framework = message.framework ?? null;
        try {
          this.post({ type: 'loading', loading: true });
          const refined = await this.controller.refinePrompt(initial, useRepoFiles, framework);
          this.refinedPrompt = refined;
          this.post({
            type: 'refined',
            text: refined,
          });
        } catch (err) {
          this.log.error(`refine prompt failed: ${(err as Error).message}`);
          this.post({
            type: 'error',
            message: (err as Error).message || 'Refinement failed. Check the Coding Harness log for details.',
          });
        } finally {
          this.post({ type: 'loading', loading: false });
        }
        break;
      }

      case 'submit': {
        const text = String(message.text ?? this.refinedPrompt).trim();
        if (!text) {
          this.post({ type: 'error', message: 'Nothing to submit. Refine a prompt first.' });
          return;
        }
        this.panel?.dispose();
        await this.controller.run(text);
        break;
      }

      case 'cancel': {
        this.panel?.dispose();
        break;
      }

      default:
        this.log.debug(`unhandled refine panel message: ${message.type}`);
    }
  }

  private post(message: unknown): void {
    void this.panel?.webview.postMessage(message);
  }

  /** Dispose the panel and clean up. */
  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
