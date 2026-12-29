import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { classifyOdooRpcError, documentRead, documentSave } from '@godoo-dev/client';
import {
  connect,
  targetOf,
  type Connection,
  type Policy,
  type Clients,
  type Target,
} from './connection.js';
import {
  inspect,
  label,
  snapshot,
  type Catalog,
  type Context,
  type Scenario,
  type Step,
  type Value,
} from './scenario.js';

export type Outcome = 'held' | 'changed' | 'blocked';
interface Trace {
  model: string;
  id: number;
  url: string;
}
interface Evidence {
  title: string;
  outcome: Outcome;
  expected?: Value;
  actual?: Value;
  reason?: string;
}
interface CaseResult {
  scenario: string;
  name: string;
  outcome: Outcome;
  reason?: string;
  steps: Evidence[];
  records: Trace[];
}
export interface Report {
  outcome: Outcome;
  reason?: string;
  target?: Target;
  serverVersion?: string;
  revision: string;
  tag: string;
  catalog: Catalog;
  cases: CaseResult[];
}
export interface RunOptions {
  connection: Connection;
  policy: Policy;
  revision: string;
}

type Runtime = Context<Scenario['params'][string], object>;
type Runnable = Step<Runtime, Pick<Runtime, 'params' | 'state'>>;

function operations(clients: Clients, tag: string, url: string, records: Trace[]) {
  // Use the approved replica origin even if web.base.url still names its source.
  // atlas: base/url-record-basic
  function trace(model: string, id: number) {
    if (!Number.isSafeInteger(id) || id < 1) throw new TypeError('Expected record ID');
    const query = new URLSearchParams({ model: label(model), res_id: String(id) });
    records.push({ model, id, url: url + '/mail/view?' + query });
  }

  return {
    clients,
    tag,
    trace,
    // atlas: base/web-document-read-save
    async create(
      persona: string,
      model: string,
      values: Record<string, unknown>,
      tagField = 'name',
    ) {
      const text = values[label(tagField)] ?? '';
      if (typeof text !== 'string') throw new TypeError('Expected a text tag field');
      const [row] = await documentSave<{ id: number }>(
        clients[persona],
        model,
        { ...values, [tagField]: [tag, text].join(' ').trim() },
        { specification: { id: {} } },
      );
      trace(model, row.id);
      return row.id;
    },
    async read(persona: string, model: string, id: number, specification: Record<string, unknown>) {
      const [row] = await documentRead(clients[persona], model, id, { specification });
      if (!row) throw new Error('Missing document');
      trace(model, id);
      return row;
    },
  };
}

async function errorEvidence(step: Runnable, ctx: Runtime): Promise<Evidence> {
  const { title, expected } = step;
  if (typeof expected !== 'string') throw new TypeError('Expected an RPC kind');
  try {
    await step.execute(ctx);
    return { title, expected, actual: 'No error', outcome: 'changed' };
  } catch (error) {
    const rpc = classifyOdooRpcError(error);
    // Local validation and transport failures cannot prove a business rejection.
    if (!rpc?.exceptionName || rpc.kind === 'OdooRpcError' || rpc.kind === 'OdooAuthError') {
      return { title, expected, outcome: 'blocked', reason: 'No business RPC response' };
    }
    return {
      title,
      expected,
      actual: rpc.kind,
      outcome: rpc.kind === expected ? 'held' : 'changed',
    };
  }
}

async function runCase(result: CaseResult, steps: readonly Step[], context: Runtime) {
  let state: object = {};
  // The fluent chain checks the input type of each callback. At runtime the
  // next callback is reached only after all preceding steps succeeded.
  for (const step of steps as readonly Runnable[]) {
    const ctx = { ...context, state: Object.freeze(state) };
    const evidence: Evidence = { title: step.title, outcome: 'blocked' };
    result.steps.push(evidence);
    try {
      if (step.kind === 'step') {
        const patch = await step.execute(ctx);
        if (
          !patch ||
          typeof patch !== 'object' ||
          Object.getPrototypeOf(patch) !== Object.prototype
        )
          throw new TypeError('Expected state fields');
        state = { ...state, ...patch };
        evidence.outcome = 'held';
      } else if (step.kind === 'expectError') {
        Object.assign(evidence, await errorEvidence(step, ctx));
      } else {
        const value =
          typeof step.expected === 'function'
            ? step.expected({ params: ctx.params, state: ctx.state })
            : step.expected;
        evidence.expected = snapshot(value);
        evidence.actual = snapshot((await step.execute(ctx)) as Value);
        evidence.outcome = isDeepStrictEqual(evidence.expected, evidence.actual)
          ? 'held'
          : 'changed';
      }
    } catch (error) {
      evidence.reason = classifyOdooRpcError(error)?.kind ?? 'Step failed or returned invalid data';
    }
    result.outcome = evidence.outcome;
    if (result.outcome !== 'held') break;
  }
}

export function blocked(revision: string, reason: string): Report {
  return {
    outcome: 'blocked',
    reason,
    revision,
    tag: 'attest-' + randomUUID(),
    catalog: [],
    cases: [],
  };
}

/** Run every case sequentially. A blocked case takes precedence over a changed one. */
export async function run(scenarios: readonly Scenario[], options: RunOptions): Promise<Report> {
  const report = blocked(options.revision, 'Invalid revision or suite');
  try {
    label(options.revision);
    const suite = [...scenarios];
    report.catalog = inspect(suite);
    report.reason = 'Invalid replica target';
    const target = targetOf(options.connection);
    report.target = target;
    await connect(
      target,
      options.policy,
      options.connection,
      report,
      async ({ clients, preflight }) => {
        for (const scenario of suite) {
          let reason: string | undefined;
          for (const addon of scenario.requiredAddons) {
            reason = 'Required addon unavailable: ' + addon;
            try {
              if (!(await preflight.modules.isModuleInstalled(addon))) break;
            } catch {
              break;
            }
            reason = undefined;
          }
          for (const [name, params] of Object.entries(scenario.params)) {
            const result: CaseResult = {
              scenario: scenario.id,
              name,
              outcome: 'blocked',
              steps: [],
              records: [],
            };
            report.cases.push(result);
            if (reason) result.reason = reason;
            else
              await runCase(result, scenario.steps, {
                ...operations(clients, report.tag, target.url, result.records),
                params,
                state: {},
              });
          }
        }
        report.outcome = report.cases.some((c) => c.outcome === 'blocked')
          ? 'blocked'
          : report.cases.some((c) => c.outcome === 'changed')
            ? 'changed'
            : 'held';
      },
    );
  } catch {
    report.reason ??= 'Run failed';
    report.outcome = 'blocked';
  }
  return report;
}
