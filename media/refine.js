/* Coding Harness — Refine Prompt panel script */

const vscode = acquireVsCodeApi();

const initialPromptEl = document.getElementById('initialPrompt');
const useRepoFilesEl = document.getElementById('useRepoFiles');
const frameworkEl = document.getElementById('framework');
const btnRefine = document.getElementById('btnRefine');
const btnCancel = document.getElementById('btnCancel');
const refinedSection = document.getElementById('refinedSection');
const refinedPromptEl = document.getElementById('refinedPrompt');
const submitRow = document.getElementById('submitRow');
const btnSubmit = document.getElementById('btnSubmit');
const btnCancel2 = document.getElementById('btnCancel2');
const errorEl = document.getElementById('error');

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.classList.remove('hidden');
}

function hideError() {
  errorEl.classList.add('hidden');
}

function setLoading(loading) {
  btnRefine.disabled = loading;
  btnRefine.textContent = loading ? 'Refining…' : 'Refine';
  document.body.classList.toggle('loading', loading);
}

window.addEventListener('message', (event) => {
  const message = event.data;
  switch (message.type) {
    case 'refined':
      hideError();
      refinedPromptEl.value = message.text;
      refinedPromptEl.readOnly = false;
      refinedSection.classList.remove('hidden');
      submitRow.classList.remove('hidden');
      btnRefine.disabled = true;
      break;
    case 'loading':
      setLoading(message.loading);
      break;
    case 'error':
      showError(message.message);
      setLoading(false);
      break;
    default:
      console.warn('Unknown message type:', message.type);
  }
});

btnRefine.addEventListener('click', () => {
  hideError();
  const text = initialPromptEl.value.trim();
  if (!text) {
    showError('Please enter a request before refining.');
    return;
  }
  vscode.postMessage({
    type: 'refine',
    text: initialPromptEl.value,
    useRepoFiles: useRepoFilesEl.checked,
    framework: frameworkEl.value || null,
  });
});

btnSubmit.addEventListener('click', () => {
  hideError();
  const text = refinedPromptEl.value.trim();
  vscode.postMessage({
    type: 'submit',
    text,
  });
});

btnCancel.addEventListener('click', () => {
  vscode.postMessage({ type: 'cancel' });
});

btnCancel2.addEventListener('click', () => {
  vscode.postMessage({ type: 'cancel' });
});
