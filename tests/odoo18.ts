import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startOdoo } from '@godoo-dev/testcontainers';
import { run, scenario } from '@godoo-dev/attest';

test('Odoo 18 gates writes, tags documents and checks access as the named user', async (t) => {
  const odoo = await startOdoo({ snapshot: false });
  t.after(() => odoo.cleanup());
  const { client, url, database } = odoo;
  const preflight = { username: 'admin', password: 'admin' };
  const sales = { username: 'sales-attest', password: 'sales-test' };
  const [{ res_id }] = await client.searchRead<{ res_id: number }>(
    'ir.model.data',
    [
      ['module', '=', 'base'],
      ['name', '=', 'group_user'],
    ],
    { fields: ['res_id'] },
  );
  await client.create('res.users', {
    login: sales.username,
    name: 'Sales',
    password: sales.password,
    groups_id: [[6, 0, [res_id]]],
  });
  const options = {
    connection: { url, database, preflight, personas: { sales, billing: preflight } },
    policy: [{ url, database }],
    revision: 'integration',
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
  const denied = await run([spec], options);
  assert.match(denied.reason!, /neutralized/);
  assert.equal(denied.cases.length, 0);
  // Only this disposable fixture simulates the marker normally supplied by the replica operator.
  await client.call('ir.config_parameter', 'set_param', ['database.is_neutralized', 'true']);
  const report = await run([spec], options);
  assert.equal(report.outcome, 'held', JSON.stringify(report));
  assert.match(report.serverVersion!, /^18\./);
  assert.equal(report.cases[0].records[0].id, report.cases[0].records[1].id);
});
