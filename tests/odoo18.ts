import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startOdoo } from '@godoo-dev/testcontainers';
import { install } from '@godoo-dev/sudo';
import { run, scenario } from '@godoo-dev/attest';

test('Odoo 18 gates writes, tags documents and checks access for static and Sudo personas', async (t) => {
  const odoo = await startOdoo({ snapshot: false });
  t.after(() => odoo.cleanup());
  const { client, url, database } = odoo;
  const preflight = { username: 'admin', password: 'admin' };
  const sales = { username: 'sales-attest', password: 'sales-test' };
  const billing = { username: 'billing-attest', password: 'billing-test' };
  const issuer = { username: 'issuer-attest', password: 'issuer-secret-test' };

  const [{ res_id: internalGroup }] = await client.searchRead<{ res_id: number }>(
    'ir.model.data',
    [
      ['module', '=', 'base'],
      ['name', '=', 'group_user'],
    ],
    { fields: ['res_id'] },
  );
  const [{ res_id: partnerManagerGroup }] = await client.searchRead<{ res_id: number }>(
    'ir.model.data',
    [
      ['module', '=', 'base'],
      ['name', '=', 'group_partner_manager'],
    ],
    { fields: ['res_id'] },
  );
  const salesId = await client.create('res.users', {
    login: sales.username,
    name: 'Sales',
    password: sales.password,
    groups_id: [[6, 0, [internalGroup]]],
  });
  const billingId = await client.create('res.users', {
    login: billing.username,
    name: 'Billing',
    password: billing.password,
    groups_id: [[6, 0, [internalGroup, partnerManagerGroup]]],
  });
  const issuerId = await client.create('res.users', {
    login: issuer.username,
    name: 'Sudo Issuer',
    password: issuer.password,
    groups_id: [[6, 0, [internalGroup]]],
  });

  const { actionId } = await install(client, {
    admin: 2,
    issuers: [{ uid: issuerId }],
  });

  const countSudoState = async () => {
    const params = await client.searchCount('ir.config_parameter', [
      ['key', '=like', 'gsudo.v1.%'],
    ]);
    const keys = await client.searchCount('res.users.apikeys', [
      ['user_id', 'in', [salesId, billingId]],
    ]);
    return { params, keys };
  };

  const staticOptions = {
    connection: { url, database, preflight, personas: { sales, billing: preflight } },
    policy: [{ url, database }],
    revision: 'integration',
  };
  const sudoOptions = {
    connection: {
      url,
      database,
      preflight,
      sudo: { issuer, actionId },
      personas: { sales: sales.username, billing: billingId },
    },
    policy: [{ url, database }],
    revision: 'integration-sudo',
  };

  const spec = scenario({
    id: 'contacts',
    title: 'Contact handover',
    source: 'Operations',
    requiredAddons: ['base'],
  })
    .step('Create a contact', async ({ create }) => ({
      id: await create('billing', 'res.partner', { name: 'Attest' }),
    }))
    .expect(
      'Read the tag',
      true,
      async ({ read, state, tag }) =>
        (await read('sales', 'res.partner', state.id, { name: {} })).name === tag + ' Attest',
    )
    .expectError('Sales cannot read system parameters', 'OdooAccessError', ({ clients }) =>
      clients.sales.call('ir.config_parameter', 'get_param', ['database.is_neutralized']),
    );

  // Neutralization gate must block BEFORE any Sudo issuance.
  const deniedStatic = await run([spec], staticOptions);
  assert.match(deniedStatic.reason!, /neutralized/);
  assert.equal(deniedStatic.cases.length, 0);

  const deniedSudo = await run([spec], sudoOptions);
  assert.match(deniedSudo.reason!, /neutralized/);
  assert.equal(deniedSudo.cases.length, 0);
  assert.deepEqual(await countSudoState(), { params: 0, keys: 0 });

  // Only this disposable fixture simulates the marker normally supplied by the replica operator.
  await client.call('ir.config_parameter', 'set_param', ['database.is_neutralized', 'true']);

  // Existing static credentials still work.
  const staticReport = await run([spec], staticOptions);
  assert.equal(staticReport.outcome, 'held', JSON.stringify(staticReport));
  assert.match(staticReport.serverVersion!, /^18\./);
  assert.equal(staticReport.cases[0].records[0].id, staticReport.cases[0].records[1].id);

  // Sudo issuer-backed personas run multi-persona agreement and revoke all keys on normal exit.
  const sudoReport = await run([spec], sudoOptions);
  assert.equal(sudoReport.outcome, 'held', JSON.stringify(sudoReport));
  assert.match(sudoReport.serverVersion!, /^18\./);
  assert.equal(sudoReport.cases[0].records[0].id, sudoReport.cases[0].records[1].id);
  assert.deepEqual(await countSudoState(), { params: 0, keys: 0 });
  assert.doesNotMatch(JSON.stringify(sudoReport), new RegExp(issuer.password));

  // Sudo issuer-backed personas revoke all keys on agreement failure exit path too.
  const failingSpec = scenario({
    id: 'failing-sudo',
    title: 'Revokes on error',
    source: 'Operations',
    requiredAddons: ['base'],
  })
    .step('Fail mid-run', async ({ clients }) => {
      assert.deepEqual(Object.keys(clients).sort(), ['billing', 'sales']);
      throw new Error('simulated failure ' + issuer.password);
    })
    .expect('Unreachable', true, () => true);

  const failedReport = await run([failingSpec], sudoOptions);
  assert.equal(failedReport.outcome, 'blocked');
  assert.deepEqual(await countSudoState(), { params: 0, keys: 0 });
  assert.doesNotMatch(JSON.stringify(failedReport), new RegExp(issuer.password));
});
