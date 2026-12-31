import { editor } from 'monaco-editor/esm/vs/editor/editor.main.js';

const root = document.getElementById('root');
globalThis.MonacoEnvironment = {
  getWorker(_, label) {
    const name = label === 'json' ? 'json' : 'editor';
    const worker = new Worker(`${name}.worker.js`, { type: 'module', name: label });
    worker.addEventListener('message', () => {
      root.dataset[`${name}Ready`] = 'true';
    }, { once: true });
    return worker;
  },
};

const instance = editor.create(root, {
  language: 'json',
  value: '{"count":}',
  minimap: { enabled: false },
});
const model = instance.getModel();
const status = document.querySelector('output');
editor.onDidChangeMarkers(() => {
  const markers = editor.getModelMarkers({ resource: model.uri, owner: 'json' });
  status.textContent = markers.length ? 'Invalid JSON' : 'Valid JSON';
});
