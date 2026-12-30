const dataType = 'outbreak';
const v2 = true;
const id = 'item';
const suffix = '';
globalThis.result = require(`./${dataType}/${v2 ? 'v2/' : ''}${id}${suffix}.json`);
globalThis.load = (dataType, v2, id = 'item', suffix = '') =>
  require(`./${dataType}/${v2 ? 'v2/' : ''}${id}${suffix}.json`);
globalThis.fixed = (dataType, v2, id, suffix) =>
  require(`./${dataType}/${v2 ? 'v2/' : ''}fixed-${id}-${suffix}.json`);
globalThis.missing = () => globalThis.load('missing', v2);
