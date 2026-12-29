import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { OdooAccessError, OdooValidationError } from '@godoo-dev/client';
import { inspect, scenario, run, loadScenarios } from '@godoo-dev/attest';

const target = { url: 'https://replica.example', database: 'copy' };
const options = {
  connection: {
    ...target,
    preflight: { username: 'gate', password: 'private' },
    personas: {
      sales: { username: 'seller', password: 'private' },
      billing: { username: 'buyer', password: 'private' },
    },
  },
  revision: 'abc123',
  policy: [target],
};
const definition = { id: 'handover', title: 'Contacts', source: 'Agreement A' };

function rpc(t: TestContext, marker: unknown = 'true', installed = true) {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, target.url + '/jsonrpc');
    assert.equal(init.redirect, 'error');
    const {
      id,
      params: { args, method },
    } = JSON.parse(String(init.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'version') return reply({ server_version: '18.0' });
    assert.equal(args[0], target.database);
    if (method === 'login') {
      calls.push(args[1]);
      return reply({ gate: 1, seller: 2, buyer: 3 }[args[1] as string]);
    }
    const [, uid, , model, operation, input] = args;
    calls.push([uid, model, operation].join('.'));
    if (operation === 'get_param') {
      assert.deepEqual(input, ['database.is_neutralized']);
      if (marker === 'denied')
        return Response.json({
          jsonrpc: '2.0',
          id,
          error: { code: 200, message: 'private', data: { name: 'odoo.exceptions.AccessError' } },
        });
      return reply(marker);
    }
    if (operation === 'search_read') return reply(installed ? [{ id: 1 }] : []);
    if (operation === 'web_save') {
      assert.match(input[1].name, /^attest-\S+ Sample$/);
      return reply([{ id: 42 }]);
    }
    if (operation === 'web_read') return reply([{ id: 42, ref: 'A' }]);
    throw new Error('Unexpected RPC');
  });
  return calls;
}

test('inspection uses frozen data and never executes a step', () => {
  const params = { first: { count: 2 } };
  const base = scenario({ ...definition, params });
  const spec = base
    .step('Prepare', ({ params }) => ({ total: params.count + 1 }))
    .expect('Count', 3, ({ state }) => {
      const total: number = state.total;
      // @ts-expect-error a later step cannot use an undeclared field
      return state.unknown ?? total;
    });
  params.first.count = 9;
  assert.equal(base.steps.length, 0);
  assert.ok(Object.isFrozen(spec) && Object.isFrozen(spec.steps) && Object.isFrozen(spec.steps[0]));
  assert.equal(inspect([spec])[0].params.first.count, 2);
  assert.throws(() => inspect([base]));
  assert.throws(() => inspect([spec, spec]));
  assert.throws(() => inspect([]));
  assert.throws(() => scenario({ ...definition, params: {} }));
  // @ts-expect-error untyped modules can request unsupported kinds
  assert.throws(() => base.expectError('Login', 'OdooAuthError', () => {}), /business error/);
});

test('policy requires a single matching origin and database before any RPC', async (t) => {
  const calls = rpc(t);
  const spec = scenario(definition).expect('OK', true, () => true);
  const denied = [
    { ...target, database: 'elsewhere' },
    { ...target, url: 'http://replica.example' },
  ];
  for (const [url, policy] of [
    [target.url, denied],
    ['https://user@replica.example', [target]],
    ['https://replica.example/ignored', [target]],
    [target.url, []],
  ] as const) {
    const report = await run([spec], {
      ...options,
      connection: { ...options.connection, url },
      policy,
    });
    assert.equal(report.outcome, 'blocked');
  }
  const invalid = await run([spec], {
    ...options,
    policy: [target, { ...target, url: 'bad' }],
  });
  assert.equal(invalid.reason, 'Invalid policy');
  assert.deepEqual(calls, []);
});

for (const marker of [false, null, 'false', '1', 'denied']) {
  test('no persona or step without proof: ' + marker, async (t) => {
    const calls = rpc(t, marker);
    let ran = false;
    const spec = scenario(definition).expect('OK', true, () => (ran = true));
    const report = await run([spec], options);
    assert.equal(report.outcome, 'blocked');
    assert.match(report.reason!, /neutralized/);
    assert.deepEqual(calls, ['gate', '1.ir.config_parameter.get_param']);
    assert.equal(ran, false);
    assert.doesNotMatch(JSON.stringify(report), /private/);
  });
}

test('cases run in order with isolated state, approved clients and tagged traces', async (t) => {
  const calls = rpc(t);
  const spec = scenario({
    ...definition,
    requiredAddons: ['base'],
    params: { first: { ref: 'A' }, second: { ref: 'B' } },
  })
    .step('Create', async ({ create, state }) => {
      assert.deepEqual(state, {});
      return { id: await create('sales', 'res.partner', { name: 'Sample' }) };
    })
    .expect(
      'Read',
      ({ params }) => params.ref,
      async ({ read, state }) => (await read('billing', 'res.partner', state.id, { ref: {} })).ref,
    );
  const report = await run([spec], options);
  assert.equal(report.outcome, 'changed');
  assert.equal(report.serverVersion, '18.0');
  assert.deepEqual(
    report.cases.map((c) => c.outcome),
    ['held', 'changed'],
  );
  assert.deepEqual(report.cases[1].steps[1], {
    title: 'Read',
    expected: 'B',
    actual: 'A',
    outcome: 'changed',
  });
  assert.equal(
    report.cases[0].records[0].url,
    target.url + '/mail/view?model=res.partner&res_id=42',
  );
  assert.deepEqual(calls, [
    'gate',
    '1.ir.config_parameter.get_param',
    'seller',
    'buyer',
    '1.ir.module.module.search_read',
    '2.res.partner.web_save',
    '3.res.partner.web_read',
    '2.res.partner.web_save',
    '3.res.partner.web_read',
  ]);
});

test('missing addon blocks only its own agreement and wins over changed', async (t) => {
  rpc(t, 'true', false);
  let ran = false;
  const needs = scenario({ ...definition, requiredAddons: ['sale'] }).expect(
    'Needs Sale',
    true,
    () => (ran = true),
  );
  const other = scenario({ ...definition, id: 'other' }).expect('False', false, () => true);
  const report = await run([needs, other], options);
  assert.equal(ran, false);
  assert.equal(report.outcome, 'blocked');
  assert.deepEqual(
    report.cases.map((c) => c.outcome),
    ['blocked', 'changed'],
  );
});

test('expectError distinguishes foreign server rejections, differences and infrastructure', async (t) => {
  rpc(t);
  const foreign = await loadScenarios('tests/agreements.mts');
  const spec = scenario({
    ...definition,
    params: { wrong: { i: 0 }, none: { i: 1 }, local: { i: 2 }, network: { i: 3 } },
  }).expectError('Check', 'OdooValidationError', ({ params }) => {
    if (params.i === 0)
      throw new OdooAccessError('private', { data: { name: 'odoo.exceptions.AccessError' } });
    if (params.i === 2) throw new OdooValidationError('private');
    if (params.i === 3) throw new Error('private');
  });
  const report = await run([...foreign, spec], options);
  assert.deepEqual(
    report.cases.map((c) => c.outcome),
    ['held', 'changed', 'changed', 'blocked', 'blocked'],
  );
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test('a failed persona login blocks the whole suite before callbacks', async (t) => {
  const calls = rpc(t);
  const spec = scenario(definition).expect('OK', true, () => true);
  const report = await run([spec], {
    ...options,
    connection: {
      ...options.connection,
      personas: {
        ...options.connection.personas,
        warehouse: { username: 'unknown', password: 'private' },
      },
    },
  });
  assert.equal(report.outcome, 'blocked');
  assert.match(report.reason!, /warehouse/);
  assert.deepEqual(report.cases, []);
  assert.equal(calls.at(-1), 'unknown');
});

test('one failure stops its case and keeps earlier evidence intact', async (t) => {
  rpc(t);
  const original = { count: 1 };
  const spec = scenario(definition)
    .expect('First', { count: 1 }, () => original)
    .step('Setup', () => {
      original.count = 2;
      throw new Error('private');
    })
    .expect('Unreachable', true, () => true);
  const report = await run([spec], options);
  assert.equal(report.outcome, 'blocked');
  assert.equal(report.cases[0].steps.length, 2);
  assert.deepEqual(report.cases[0].steps[0].actual, { count: 1 });
  assert.doesNotMatch(JSON.stringify(report), /private/);
});
