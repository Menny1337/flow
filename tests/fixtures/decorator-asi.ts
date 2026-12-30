const calls = [];
const parsers = {};
function field(options: any) {
  calls.push('factory:' + options.data);
  return (target: any, key: string) => {
    calls.push('apply:' + key + ':' + (target === Model.prototype));
    parsers[key] = options.parse;
  };
}

class Model {
  @field({ data: 'items', parse: (field: any, data: any) => {
    if (data.TenantId) {
      data.Items?.Users?.forEach(item => item.TenantId = data.TenantId)
      data.Items?.Machines?.forEach(item => item.TenantId = data.TenantId)
    }
    return data.Items;
  } })
  items?: any;
}

const data = { TenantId: 'tenant', Items: { Users: [{ TenantId: 'old' }], Machines: [{ TenantId: 'old' }] } };
const empty = { TenantId: 'tenant' };
const untouched = { Items: { Users: [{ TenantId: 'keep' }], Machines: [{ TenantId: 'keep' }] } };
const first = parsers.items('items', data);
const second = parsers.items('items', empty);
const third = parsers.items('items', untouched);
const mappedMarker = 'after';
globalThis.result = {
  calls, first: first === data.Items, second: second === undefined, third: third === untouched.Items, data, untouched,
  mappedMarker,
};
