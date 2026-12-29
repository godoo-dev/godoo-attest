import type { OdooClient, OdooRpcErrorKind } from '@godoo-dev/client';

export type Value =
  string | number | boolean | null | readonly Value[] | { readonly [key: string]: Value };
type Values = Record<string, unknown>;
type Params = Readonly<Record<string, Value>>;
type Result<T> = T | Promise<T>;
const businessErrors = [
  'OdooValidationError',
  'OdooAccessError',
  'OdooMissingError',
] as const satisfies readonly OdooRpcErrorKind[];
export type BusinessError = (typeof businessErrors)[number];

export interface Context<P extends Params, S> {
  readonly state: Readonly<S>;
  readonly params: P;
  readonly clients: Readonly<Record<string, OdooClient>>;
  readonly tag: string;
  create(persona: string, model: string, values: Values, tagField?: string): Promise<number>;
  read(persona: string, model: string, id: number, specification: Values): Promise<Values>;
  trace(model: string, id: number): void;
}

export function label(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Expected non-empty text');
  return value;
}

// Copy author data so the catalog and evidence cannot drift as callbacks run.
export function snapshot<T>(value: T): T {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    Number.isFinite(value)
  )
    return value;
  if (Array.isArray(value)) return Object.freeze(Array.from(value, snapshot)) as T;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.freeze(
      Object.fromEntries(Object.entries(value).map(([k, v]) => [k, snapshot(v)])),
    ) as T;
  }
  throw new TypeError('Expected JSON data');
}

interface Definition<P extends Params> {
  id: string;
  title: string;
  source: string;
  requiredAddons?: readonly string[];
  params?: Readonly<Record<string, P>>;
}

type Action<C> = (ctx: C) => unknown;
// A step can only be invoked by the runner after its predecessors have built its state.
export interface Step<C = never, E = never> {
  readonly kind: 'step' | 'expect' | 'expectError';
  readonly title: string;
  readonly execute: Action<C>;
  readonly expected?: Value | ((ctx: E) => Value);
}

export interface Scenario {
  readonly type: 'attest.scenario';
  readonly id: string;
  readonly title: string;
  readonly source: string;
  readonly requiredAddons: readonly string[];
  readonly params: Readonly<Record<string, Params>>;
  readonly steps: readonly Step[];
}

export interface Chain<P extends Params, S> extends Scenario {
  step<T extends Values>(
    title: string,
    execute: (ctx: Context<P, S>) => Result<T>,
  ): Chain<P, Omit<S, keyof T> & T>;
  expect(
    title: string,
    expected: Value | ((ctx: Pick<Context<P, S>, 'params' | 'state'>) => Value),
    actual: (ctx: Context<P, S>) => Result<unknown>,
  ): Chain<P, S>;
  expectError(title: string, expected: BusinessError, execute: Action<Context<P, S>>): Chain<P, S>;
}

function chain<P extends Params, S>(definition: Scenario): Chain<P, S> {
  function append<Next>(step: Step): Chain<P, Next> {
    label(step.title);
    if (typeof step.execute !== 'function') throw new TypeError('Expected a step function');
    const steps = Object.freeze([...definition.steps, Object.freeze(step)]);
    return chain({ ...definition, steps });
  }
  const builder: Chain<P, S> = {
    ...definition,
    step: (title, execute) => append({ kind: 'step', title, execute }),
    expect: (title, expected, execute) =>
      append({
        kind: 'expect',
        title,
        execute,
        expected: typeof expected === 'function' ? expected : snapshot(expected),
      }),
    expectError: (title, expected, execute) => {
      if (!businessErrors.includes(expected)) throw new TypeError('Expected a business error kind');
      return append({ kind: 'expectError', title, execute, expected });
    },
  };
  return Object.freeze(builder);
}

/** Build a new immutable scenario with each call. Omitted params give one default case. */
export function scenario<P extends Params = Params>(definition: Definition<P>): Chain<P, object> {
  const { id, title, source, requiredAddons = [], params = { default: {} } } = definition;
  if (!Object.keys(params).length || Array.isArray(params))
    throw new TypeError('Expected named cases');
  for (const [name, values] of Object.entries(params)) {
    label(name);
    if (!values || typeof values !== 'object' || Array.isArray(values))
      throw new TypeError('Expected case data');
  }
  return chain({
    type: 'attest.scenario',
    id: label(id),
    title: label(title),
    source: label(source),
    requiredAddons: Object.freeze(requiredAddons.map(label)),
    params: snapshot(params),
    steps: Object.freeze([]),
  });
}

export function inspect(scenarios: readonly Scenario[]) {
  const ids = new Set<string>();
  if (!scenarios.length) throw new Error('No scenarios');
  return scenarios.map(({ id, title, source, requiredAddons, params, steps }) => {
    if (ids.has(id)) throw new Error('Duplicate scenario ID');
    ids.add(id);
    if (
      !Object.keys(params).length ||
      !steps.some((s) => s.kind === 'expect' || s.kind === 'expectError')
    )
      throw new Error('An agreement needs at least one assertion');
    return {
      id,
      title,
      source,
      requiredAddons,
      params,
      steps: steps.map(({ kind, title }) => ({ kind, title })),
    };
  });
}
export type Catalog = ReturnType<typeof inspect>;
