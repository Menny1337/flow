const moduleId = 'worker';
const url = new URL(`${moduleId}.js`, 'https://example.test/').href;
globalThis.result = import(`${url}`);
