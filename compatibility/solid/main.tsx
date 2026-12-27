import { children, createSignal, For, Show } from 'solid-js';
import { render } from 'solid-js/web';

function Echo(props: { text: string }) {
  const content = children(() => props.text);
  return (
    <Show when={props.text}>
      <output>Typed: {content()}</output>
    </Show>
  );
}

function App() {
  const [text, setText] = createSignal('');
  let input: HTMLInputElement;
  const attrs = () => ({ title: `${text().length} letters`, value: text() });
  let refs = 0;
  function buttonRef() {
    refs++;
    return (button: HTMLButtonElement) => { button.dataset.refs = String(refs); };
  }
  return (
    <>
      <input ref={input} title="Empty" {...attrs()} on:input={event => setText(event.currentTarget.value)} />
      <Echo text={text()} />
      <ul><For each={text().split('')}>{letter => <li>{letter}</li>}</For></ul>
      <svg><circle r={text().length} /></svg>
      <button ref={buttonRef()} onClick={() => { setText(''); input.focus(); }}>Reset</button>
    </>
  );
}

render(() => <App />, document.getElementById('root')!);
