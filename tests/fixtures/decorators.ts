const events: string[] = [];
const keys = { first: Symbol('first'), second: Symbol('second') };

function record(name: string, target: any, key?: any, descriptor?: any) {
  events.push(`${name}:${key === undefined ? 'class' : String(key)}:${descriptor === undefined ? 'field' : descriptor.value ? 'method' : 'accessor'}`);
}

function factory(name: string) {
  events.push(`factory:${name}`);
  return (target: any, key?: any, descriptor?: any) => {
    record(name, target, key, descriptor);
    if (name === 'replace' && key === undefined) {
      return class extends target { replacement = true; };
    }
    if (name === 'method' && descriptor) {
      const original = descriptor.value;
      descriptor.value = function (...args: any[]) { return original.apply(this, args) + 1; };
      return descriptor;
    }
  };
}

function field(target: any, key: string) {
  (target.fields ??= []).push(key);
}

const decorators = { observer: factory('observer') };

@factory('outer')
@factory('replace')
export class Box {
  @field
  public value: string;

  @field
  get title(): string { return this.value; }

  @factory('method')
  read(n: number): number { return n; }

  @decorators['observer']
  static ready = true;

  @field
  [keys.first]: string;
}

class Other {
  @field
  [keys.second]: string;
}

globalThis.result = {
  events,
  fields: (Box.prototype as any).fields.map(String),
  other: (Other.prototype as any).fields.map(String),
  read: new Box().read(4),
  replacement: (new Box() as any).replacement,
  own: Object.hasOwn(Box.prototype, 'value'),
  ready: Box.ready,
};
