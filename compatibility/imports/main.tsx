import { createRoot } from 'react-dom/client';

const hot = import.meta.hot;

async function load() {
  const source = new Blob(['export const value = 40'], { type: 'text/javascript' });
  const url = URL.createObjectURL(source);
  try {
    const local = await import(/* @vite-ignore */ url);
    const literal = await import(/* webpackIgnore: true */ 'data:text/javascript,export default 2');
    createRoot(document.getElementById('root')!).render(
      <p data-hot={typeof hot?.accept}>Result: {local.value + literal.default}</p>
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

load();
