import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import palettes from './palettes.json';
import mark from './mark.svg';
import { Landscape } from './landscape';
import './style.css';

const icons = {
  copy: <><rect x="8" y="8" width="13" height="13" rx="2" /><path d="M16 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1" /></>,
  edit: <path d="m15.5 5.5 3 3M4 20l4-1L21 6l-3-3L5 16Z" />,
  next: <path d="M4 12h16m-7-7 7 7-7 7" />,
  prev: <path d="M20 12H4m7-7-7 7 7 7" />,
  download: <path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />,
  reset: <path d="M3 11a9 9 0 1 1 2 7M3 4v7h7" />,
};

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{icons[name]}</svg>;
}

function contrast(hex: string) {
  const [r, g, b] = hex.slice(1).match(/../g)!.map(value => parseInt(value, 16));
  return (299 * r + 587 * g + 114 * b) / 1000 > 145 ? '#171613' : 'white';
}

function Studio() {
  const [index, setIndex] = useState(0);
  const [edits, setEdits] = useState<Partial<Record<number, string[]>>>({});
  const [status, setStatus] = useState('');
  const timer = React.useRef<number | undefined>(undefined);
  const palette = palettes[index];
  const colors = edits[index] ?? palette.colors;

  function move(step: number) {
    setIndex((index + step + palettes.length) % palettes.length);
  }

  async function copy(text: string, message: string) {
    try {
      await navigator.clipboard.writeText(text);
      setStatus(message);
    } catch {
      window.prompt('Copy with your keyboard', text);
    }
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus(''), 1800);
  }

  function download() {
    const svg = document.querySelector('.landscape')!.outerHTML;
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = palette.name.toLowerCase().replaceAll(' ', '-') + '.svg';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const css = [':root {', ...colors.map((hex, i) => `  --color-${i + 1}: ${hex};`), '}'].join('\n');

  return <>
    <header>
      <div className="brand"><img src={mark} alt="" />Pigment</div>
      <button onClick={download}><Icon name="download" />Download SVG</button>
    </header>
    <main>
      <nav aria-label="Palette">
        <button aria-label="Previous palette" onClick={() => move(-1)}><Icon name="prev" /></button>
        <span>{String(index + 1).padStart(2, '0')} / {String(palettes.length).padStart(2, '0')}</span>
        <button aria-label="Next palette" onClick={() => move(1)}><Icon name="next" /></button>
      </nav>
      <h1>{palette.name}</h1>
      <Landscape colors={colors} />
      <div className="toolbar">
        <h2>Palette</h2>
        {edits[index] && <button onClick={() => setEdits({ ...edits, [index]: undefined })}>
          <Icon name="reset" />Reset
        </button>}
        <button className="primary" onClick={() => copy(css, 'CSS copied')}><Icon name="copy" />Copy CSS</button>
      </div>
      <div className="swatches">
        {colors.map((hex, i) => (
          <div className="swatch" key={i} style={{ background: hex, color: contrast(hex) }}>
            <label title="Edit color">
              <Icon name="edit" />
              <input type="color" aria-label={`Edit color ${i + 1}`} value={hex}
                onChange={event => {
                  const color = event.currentTarget.value.toUpperCase();
                  setEdits({ ...edits, [index]: colors.map((v, n) => i === n ? color : v) });
                }} />
            </label>
            <button aria-label={`Copy ${hex}`} onClick={() => copy(hex, `${hex} copied`)}>
              {hex}<Icon name="copy" />
            </button>
          </div>
        ))}
      </div>
    </main>
    <div role="status">{status}</div>
  </>;
}

document.title = 'Pigment — Palette Studio';
createRoot(document.getElementById('root')!).render(<Studio />);
