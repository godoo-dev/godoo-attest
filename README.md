# Attest

Run TypeScript agreements with Node 24 or later. The live test targets Odoo 18.

Validate agreements against a disposable, neutralized Odoo replica. RPC exercises
server-side ORM operations, wizards and access controls. View visibility and
UI-only `onchange` behavior are outside its scope.

## Write an agreement

Save this as `agreements.mts` in an ESM project with `@godoo-dev/attest` installed.
Use only trusted modules. Importing the spec or connection executes its top-level
code. Keep network calls and writes inside steps so inspection stays offline.

```ts
import { scenario } from '@godoo-dev/attest';

export default scenario({
  id: 'contacts',
  title: 'Billing can see the reference Sales entered',
  source: 'Billing handover agreement',
  requiredAddons: ['base'],
  params: { local: { ref: 'A' }, export: { ref: 'B' } },
})
  .step('Sales creates a contact', async ({ create, params }) => ({
    id: await create('sales', 'res.partner', { name: 'Sample', ref: params.ref }),
  }))
  .expect('Billing reads the same reference', ({ params }) => params.ref,
    async ({ read, state }) => (await read('billing', 'res.partner', state.id, { ref: {} })).ref);
```

Export scenarios individually or as an array. Give each a unique ID, a title
and a source that lets readers find the agreement. Each named parameter case
runs sequentially with fresh state. Omit `params` to run a single default case.
Keep case data and comparison values JSON-compatible.

- `step(title, callback)` merges the returned object into the next step's typed
  `state`. Return `{}` when a step has no output.
- `expect(title, expected, actual)` compares by value. Supply the expectation
  directly or calculate it synchronously from `params` and `state`.
- `expectError(title, kind, callback)` checks for a server rejection. For example,
  `.expectError('Sales cannot read settings', 'OdooAccessError', ({ clients }) =>
  clients.sales.call('ir.config_parameter', 'get_param', ['web.base.url']))`.
  Supported kinds are `OdooAccessError`, `OdooMissingError` and `OdooValidationError`.
  Each agreement needs at least one assertion.

## Inspect without connecting

```sh
npx attest inspect agreements.mts --out catalog
```

This imports the spec and writes `catalog.json` and `catalog.md` with agreement
metadata, required addons, cases and ordered steps. It loads no connection and
invokes no step callbacks.

## Run on a replica

**Each RPC can commit changes.** Supply a disposable or refreshable replica
that you have already neutralized. Attest does no provisioning, neutralization,
rollback or cleanup. Never use a production target or change a marker to
bypass the check.

Create a trusted `replica.mts` with a default export. Replace the illustrative
secret reader with your own. Keep secrets out of the spec and its evidence.

```ts
import type { Connection } from '@godoo-dev/attest';
import { credentials } from './secrets.mjs';

export default {
  url: 'https://replica.example',
  database: 'acceptance',
  preflight: await credentials('reader'),
  personas: {
    sales: await credentials('sales'),
    billing: await credentials('billing'),
  },
} satisfies Connection;
```

Each credential is a `{ username, password }` pair. To avoid storing per-persona
passwords, configure an optional `sudo` block backed by
[Godoo Sudo](https://github.com/godoo-dev/godoo-sudo) and pass a user login
string or positive numeric user ID for any issuer-backed persona. Static and
issuer-backed personas can be mixed in the same connection, but a static persona
cannot reuse the Sudo issuer's username. Keep RPC debug logging disabled on
credential-bearing runs.

```ts
import type { Connection } from '@godoo-dev/attest';
import { credentials } from './secrets.mjs';

export default {
  url: 'https://replica.example',
  database: 'acceptance',
  preflight: await credentials('reader'),
  sudo: {
    issuer: await credentials('attest-issuer'),
    actionId: 42,
  },
  personas: {
    sales: 'sales@example.com',
    billing: 24,
  },
} satisfies Connection;
```

List approved origin and database pairs in `allowed.json`.

```json
[{ "url": "https://replica.example", "database": "acceptance" }]
```

Use a canonical HTTP or HTTPS origin, including any non-default port.
Before connecting, Attest matches both values against one entry. Redirects
are refused. There is no environment fallback. The preflight account must
read the server version, get the exact string `true` for `database.is_neutralized`
from `ir.config_parameter` and check required addons. Only after the policy
allowlist and neutralization check pass does Attest authenticate static personas
or request short-lived job credentials from Sudo. Attest exposes only persona
`OdooClient` instances as `clients` (never the issuer client or raw keys;
agreements are still trusted code) and attempts to revoke the issued job batch
on every exit path. Network failure or abrupt process termination can prevent
confirmed revocation, leaving Sudo's cleanup job to expire those keys. Use a
separate account for each department.

```sh
npx attest run agreements.mts --connection replica.mts --policy allowed.json \
  --revision "$(git rev-parse HEAD)" --out audit
```

Supply the revision of the spec you are running. The CLI writes `report.json`,
`report.md` and script-free `report.html`. Use a fresh directory to keep each
run. Treat reports as business data. They include case inputs, expected and
actual values, the run tag, target and version when available, and links to
traced records on the replica.

`create(persona, model, values, tagField = 'name')` uses `documentSave`, prefixes
a writable text field with the run tag and returns the new ID.
`read(persona, model, id, specification)` uses `documentRead` and returns one
record. Both trace the record. When calling a persona's RPC methods directly,
include `tag` in records you create and call `trace(model, id)` for evidence.

| Outcome | Exit | Meaning |
| --- | --- | --- |
| held | 0 | All assertions passed. |
| changed | 1 | A value differed or the expected business rejection differed or never occurred. |
| blocked | 2 | Setup, an addon, an unexpected error or transport failure prevented validation. |

The first failure stops the case. A blocked case takes precedence over a
changed one. Invalid invocation also exits 2. For programmatic use, import
`loadScenarios(path)`, `inspect(scenarios)`, `loadConnection(path)` and
`run(scenarios, { connection, policy, revision })` from the package root.

## Development

Run `npm ci --ignore-scripts` and `npm run check` for the build, type checks,
lint, formatting and offline tests. `npm run check:odoo18` needs Docker and
starts a disposable Odoo and PostgreSQL pair.
