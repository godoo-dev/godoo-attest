#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConnection, loadScenarios } from './loader.js';
import { inspect, type Catalog } from './scenario.js';
import { blocked, run, type Report } from './run.js';
import { render } from './render.js';

const help = `attest inspect agreements.mts --out catalog
attest run agreements.mts --connection replica.mts --policy allowed.json --revision abc123 --out audit

Use trusted ESM files. Run commits changes to an allowlisted neutralized replica.
Outputs JSON and Markdown, plus HTML for run. Exit 0 held, 1 changed, 2 blocked or invalid input.`;

async function save(out: string, data: Catalog | Report) {
  await mkdir(out, { recursive: true });
  const base = join(out, Array.isArray(data) ? 'catalog' : 'report');
  await writeFile(base + '.json', JSON.stringify(data, null, 2) + '\n');
  await writeFile(base + '.md', render(data, 'md'));
  if (!Array.isArray(data)) await writeFile(base + '.html', render(data, 'html'));
  console.log(JSON.stringify({ out, outcome: Array.isArray(data) ? 'inspected' : data.outcome }));
}

function fail(code: string, message: string) {
  console.error(JSON.stringify({ error: { code, message } }));
  process.exitCode = 2;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      version: { type: 'boolean' },
      out: { type: 'string' },
      policy: { type: 'string' },
      connection: { type: 'string' },
      revision: { type: 'string' },
    },
  });
  if (values.help) return console.log(help);
  if (values.version) {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    return console.log(JSON.stringify({ version: pkg.version }));
  }
  const [command, path] = positionals;
  const { out, connection, policy, revision } = values;
  if (positionals.length !== 2 || !path || !out) return fail('USAGE', help);
  if (command === 'inspect') {
    if (connection || policy || revision) return fail('USAGE', help);
    await save(out, inspect(await loadScenarios(path)));
    return;
  }
  if (command !== 'run' || !connection || !policy || !revision) return fail('USAGE', help);
  let report: Report;
  try {
    const allowed = JSON.parse(await readFile(policy, 'utf8'));
    const scenarios = await loadScenarios(path);
    report = await run(scenarios, {
      revision,
      policy: allowed,
      connection: await loadConnection(connection),
    });
  } catch {
    report = blocked(revision, 'Could not load policy, suite or connection');
  }
  await save(out, report);
  process.exitCode = { held: 0, changed: 1, blocked: 2 }[report.outcome];
}

process.stdout.on('error', (error) => {
  if ((error as NodeJS.ErrnoException).code !== 'EPIPE') throw error;
});
main().catch(() =>
  fail('ATTEST_ERROR', 'Check arguments, trusted modules and output directory. Try --help.'),
);
