import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { OdooAccessError, OdooValidationError } from '@godoo-dev/client';
import { inspect, scenario, run, loadScenarios, type Connection } from '@godoo-dev/attest';
import { render } from '../dist/render.js';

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

interface SudoMockOptions {
  marker?: unknown;
  failIssue?: boolean;
  failRevoke?: boolean;
  failPersonaLogin?: string;
}

const SUDO_SECRETS = {
  preflight: 'preflight-secret-pw',
  issuer: 'issuer-secret-pw',
  salesKey: 'issued-sales-key-secret-0123456789',
  billingKey: 'issued-billing-key-secret-9876543210',
};

const sudoOptions = {
  connection: {
    ...target,
    preflight: { username: 'gate', password: SUDO_SECRETS.preflight },
    sudo: {
      issuer: { username: 'issuer', password: SUDO_SECRETS.issuer },
      actionId: 99,
      ttl: 1200,
    },
    personas: {
      sales: 'seller',
      billing: 3,
    },
  } satisfies Connection,
  revision: 'abc123',
  policy: [target],
};

function mockSudoLogin(login: string, password: string, failPersonaLogin?: string) {
  if (login === failPersonaLogin) return false;
  if (login === 'gate' && password === SUDO_SECRETS.preflight) return 1;
  if (login === 'issuer' && password === SUDO_SECRETS.issuer) return 17;
  if (login === 'seller' && (password === 'private' || password === SUDO_SECRETS.salesKey))
    return 2;
  if (login === 'buyer' && (password === 'private' || password === SUDO_SECRETS.billingKey))
    return 3;
  return false;
}

function issueSudoKeys(targets: Array<string | number>) {
  return targets.map((targetUser) => {
    if (targetUser === 'seller' || targetUser === 2)
      return { id: 101, uid: 2, login: 'seller', key: SUDO_SECRETS.salesKey };
    if (targetUser === 'buyer' || targetUser === 3)
      return { id: 102, uid: 3, login: 'buyer', key: SUDO_SECRETS.billingKey };
    throw new Error('Unexpected sudo target');
  });
}

function sudoRpc(t: TestContext, opts: SudoMockOptions = {}) {
  const { marker = 'true', failIssue = false, failRevoke = false, failPersonaLogin } = opts;
  const calls: string[] = [];
  const issuedRefs: string[] = [];
  const revokedRefs: string[] = [];
  const seenTtls: unknown[] = [];

  function handleSudoAction(uid: number, input: unknown, req: Record<string, unknown>) {
    assert.equal(uid, 17);
    assert.deepEqual(input, [[99]]);
    calls.push('sudo:' + String(req.op) + ':' + String(req.kind));
    if (req.op === 'issue') {
      issuedRefs.push(String(req.ref));
      seenTtls.push(req.ttl);
      if (failIssue) throw new Error('lost response ' + SUDO_SECRETS.issuer);
      return { v: 1, keys: issueSudoKeys(req.targets as Array<string | number>) };
    }
    if (req.op === 'revoke') {
      revokedRefs.push(String(req.ref));
      if (failRevoke) throw new Error('revoke failed ' + SUDO_SECRETS.issuer);
      return { v: 1 };
    }
    throw new Error('Unexpected sudo op');
  }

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
      calls.push('login:' + String(args[1]));
      return reply(mockSudoLogin(args[1] as string, args[2] as string, failPersonaLogin));
    }
    const [, uid, , model, operation, input, kwargs] = args;
    if (model === 'ir.actions.server' && operation === 'run') {
      return reply(handleSudoAction(uid as number, input, kwargs?.context?.godoo_sudo));
    }
    calls.push([uid, model, operation].join('.'));
    if (operation === 'get_param') {
      assert.deepEqual(input, ['database.is_neutralized']);
      if (marker === 'denied')
        return Response.json({
          jsonrpc: '2.0',
          id,
          error: {
            code: 200,
            message: SUDO_SECRETS.preflight,
            data: { name: 'odoo.exceptions.AccessError' },
          },
        });
      return reply(marker);
    }
    if (operation === 'search_read') return reply([{ id: 1 }]);
    if (operation === 'web_save') return reply([{ id: 42 }]);
    if (operation === 'web_read') return reply([{ id: 42, ref: 'A' }]);
    throw new Error('Unexpected RPC');
  });

  return { calls, issuedRefs, revokedRefs, seenTtls };
}

function assertNoSecrets(report: unknown) {
  const serialized =
    JSON.stringify(report) +
    '\n' +
    render(report as Parameters<typeof render>[0], 'md') +
    '\n' +
    render(report as Parameters<typeof render>[0], 'html');
  for (const secret of Object.values(SUDO_SECRETS)) {
    assert.ok(!serialized.includes(secret), 'Found leaked secret in report');
  }
}

test('Sudo policy denial blocks before any RPC or issuance', async (t) => {
  const { calls, issuedRefs } = sudoRpc(t);
  const spec = scenario(definition).expect('OK', true, () => true);
  const report = await run([spec], { ...sudoOptions, policy: [] });
  assert.equal(report.outcome, 'blocked');
  assert.equal(report.reason, 'Target denied by policy');
  assert.deepEqual(calls, []);
  assert.deepEqual(issuedRefs, []);
  assertNoSecrets(report);
});

for (const marker of [false, null, 'false', '1', 'denied']) {
  test('Sudo never issues before neutralization proof: ' + marker, async (t) => {
    const { calls, issuedRefs } = sudoRpc(t, { marker });
    const spec = scenario(definition).expect('OK', true, () => true);
    const report = await run([spec], sudoOptions);
    assert.equal(report.outcome, 'blocked');
    assert.match(report.reason!, /neutralized/);
    assert.deepEqual(calls, ['login:gate', '1.ir.config_parameter.get_param']);
    assert.deepEqual(issuedRefs, []);
    assertNoSecrets(report);
  });
}

test('invalid Sudo connections are rejected before any RPC', async (t) => {
  const { calls } = sudoRpc(t);
  const spec = scenario(definition).expect('OK', true, () => true);
  const tooMany: Record<string, string> = {};
  for (let i = 0; i < 65; i += 1) tooMany['p' + i] = 'seller';

  const invalidConnections: Connection[] = [
    { ...sudoOptions.connection, sudo: undefined },
    { ...sudoOptions.connection, sudo: { ...sudoOptions.connection.sudo!, actionId: 0 } },
    {
      ...sudoOptions.connection,
      sudo: { ...sudoOptions.connection.sudo!, actionId: 2_147_483_648 },
    },
    { ...sudoOptions.connection, sudo: { ...sudoOptions.connection.sudo!, ttl: -1 } },
    { ...sudoOptions.connection, personas: { sales: 0 } },
    { ...sudoOptions.connection, personas: { sales: 'a'.repeat(257) } },
    { ...sudoOptions.connection, personas: tooMany },
    // Static persona reusing issuer username must be rejected to keep issuer isolated.
    {
      ...sudoOptions.connection,
      personas: {
        sales: 'seller',
        leaked: { username: 'issuer', password: SUDO_SECRETS.issuer },
      },
    },
  ];

  for (const connection of invalidConnections) {
    const report = await run([spec], { ...sudoOptions, connection });
    assert.equal(report.outcome, 'blocked');
    assert.equal(report.reason, 'Invalid connection');
    assertNoSecrets(report);
  }
  assert.deepEqual(calls, []);
});

test('Sudo personas issue after neutralization, expose only persona clients, and revoke on exit', async (t) => {
  const { calls, issuedRefs, revokedRefs, seenTtls } = sudoRpc(t);
  const spec = scenario({ ...definition, requiredAddons: ['base'] })
    .step('Create', async ({ create, clients }) => {
      assert.deepEqual(Object.keys(clients).sort(), ['billing', 'sales']);
      assert.equal(Object.getPrototypeOf(clients), null);
      assert.ok(Object.isFrozen(clients));
      return { id: await create('sales', 'res.partner', { name: 'Sample' }) };
    })
    .expect(
      'Read',
      'A',
      async ({ read, state }) => (await read('billing', 'res.partner', state.id, { ref: {} })).ref,
    );

  const report = await run([spec], sudoOptions);
  assert.equal(report.outcome, 'held');
  assert.equal(issuedRefs.length, 1);
  assert.deepEqual(revokedRefs, issuedRefs);
  assert.deepEqual(seenTtls, [1200]);
  assert.deepEqual(calls, [
    'login:gate',
    '1.ir.config_parameter.get_param',
    'login:issuer',
    'sudo:issue:job',
    'login:seller',
    'login:buyer',
    '1.ir.module.module.search_read',
    '2.res.partner.web_save',
    '3.res.partner.web_read',
    'login:issuer',
    'sudo:revoke:job',
  ]);
  assertNoSecrets(report);
});

test('Sudo revokes run keys on agreement failure, setup failure, lost issuance, and blocks on revocation failure', async (t) => {
  // 1. Agreement step failure still revokes.
  {
    const { issuedRefs, revokedRefs } = sudoRpc(t);
    const spec = scenario(definition)
      .step('Explode', () => {
        throw new Error(SUDO_SECRETS.salesKey);
      })
      .expect('Unreachable', true, () => true);
    const report = await run([spec], sudoOptions);
    assert.equal(report.outcome, 'blocked');
    assert.equal(issuedRefs.length, 1);
    assert.deepEqual(revokedRefs, issuedRefs);
    assertNoSecrets(report);
  }

  // 2. Second persona login failure after issuance still revokes.
  {
    const { issuedRefs, revokedRefs } = sudoRpc(t, { failPersonaLogin: 'buyer' });
    const spec = scenario(definition).expect('OK', true, () => true);
    const report = await run([spec], sudoOptions);
    assert.equal(report.outcome, 'blocked');
    assert.equal(report.reason, 'Sudo persona issuance, login, or revocation failed');
    assert.equal(issuedRefs.length, 1);
    assert.deepEqual(revokedRefs, issuedRefs);
    assertNoSecrets(report);
  }

  // 3. Simultaneous setup failure + revocation failure reports uncertain cleanup safely.
  {
    const { issuedRefs, revokedRefs } = sudoRpc(t, {
      failPersonaLogin: 'buyer',
      failRevoke: true,
    });
    const spec = scenario(definition).expect('OK', true, () => true);
    const report = await run([spec], sudoOptions);
    assert.equal(report.outcome, 'blocked');
    assert.equal(report.reason, 'Sudo persona issuance, login, or revocation failed');
    assert.equal(issuedRefs.length, 1);
    assert.deepEqual(revokedRefs, issuedRefs);
    assertNoSecrets(report);
  }

  // 4. Lost issuance response attempts revocation and reports safely.
  {
    const { issuedRefs, revokedRefs } = sudoRpc(t, { failIssue: true });
    const spec = scenario(definition).expect('OK', true, () => true);
    const report = await run([spec], sudoOptions);
    assert.equal(report.outcome, 'blocked');
    assert.equal(report.reason, 'Sudo persona issuance, login, or revocation failed');
    assert.equal(issuedRefs.length, 1);
    assert.deepEqual(revokedRefs, issuedRefs);
    assertNoSecrets(report);
  }

  // 5. Revocation failure after held agreement blocks the report.
  {
    const { issuedRefs, revokedRefs } = sudoRpc(t, { failRevoke: true });
    const spec = scenario(definition).expect('OK', true, () => true);
    const report = await run([spec], sudoOptions);
    assert.equal(report.outcome, 'blocked');
    assert.equal(report.reason, 'Sudo credential revocation failed');
    assert.equal(issuedRefs.length, 1);
    assert.deepEqual(revokedRefs, issuedRefs);
    assertNoSecrets(report);
  }
});

test('mixed static and Sudo personas fail fast on static login and support null-prototype maps and aliases', async (t) => {
  // Static login failure prevents Sudo issuance.
  {
    const { calls, issuedRefs } = sudoRpc(t, { failPersonaLogin: 'seller' });
    const spec = scenario(definition).expect('OK', true, () => true);
    const report = await run([spec], {
      ...sudoOptions,
      connection: {
        ...sudoOptions.connection,
        personas: {
          sales: { username: 'seller', password: 'private' },
          billing: 3,
        },
      },
    });
    assert.equal(report.outcome, 'blocked');
    assert.match(report.reason!, /sales/);
    assert.deepEqual(issuedRefs, []);
    assert.ok(!calls.includes('login:issuer'));
  }

  // Mixed static + Sudo + null-prototype map with __proto__, constructor, and aliased target.
  {
    const { issuedRefs, revokedRefs } = sudoRpc(t);
    const personas = Object.create(null) as Record<string, Connection['personas'][string]>;
    personas.staticSales = { username: 'seller', password: 'private' };
    personas['__proto__'] = 'buyer';
    Object.defineProperty(personas, 'constructor', { value: 3, enumerable: true });
    const spec = scenario(definition).expect('Clients isolated', true, ({ clients }) => {
      assert.equal(Object.getPrototypeOf(clients), null);
      assert.deepEqual(Object.keys(clients).sort(), ['__proto__', 'constructor', 'staticSales']);
      return true;
    });
    const report = await run([spec], {
      ...sudoOptions,
      connection: { ...sudoOptions.connection, personas },
    });
    assert.equal(report.outcome, 'held');
    assert.deepEqual(revokedRefs, issuedRefs);
    assertNoSecrets(report);
  }
});
