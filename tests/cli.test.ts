import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('CLI imports trusted TypeScript offline and emits escaped blocked audit on denial', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'attest-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const cli = (command: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      ['dist/cli.js', command, 'tests/agreements.mts', '--out', out, ...args],
      { encoding: 'utf8' },
    );
  const read = (name: string) => readFile(join(out, name), 'utf8');
  const result = cli('inspect');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(await read('catalog.json'))[0].steps[0].kind, 'expectError');
  assert.match(await read('catalog.md'), /Billing cannot edit settings/);
  assert.equal(cli('run').status, 2);
  const file = join(out, 'replica.mts');
  await writeFile(file, "export default {url:'https://example.invalid',database:'copy'} as const;");
  await writeFile(join(out, 'allowed.json'), '[]');
  const denied = cli(
    'run',
    '--connection',
    file,
    '--policy',
    join(out, 'allowed.json'),
    '--revision',
    'abc',
  );
  assert.equal(denied.status, 2, denied.stderr);
  assert.match(JSON.parse(await read('report.json')).reason, /policy/);
  assert.match(await read('report.md'), /abc/);
  const html = await read('report.html');
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script/i);

  const sudoFile = join(out, 'sudo-replica.mts');
  await writeFile(
    sudoFile,
    `export default {
      url: 'https://example.invalid',
      database: 'copy',
      preflight: { username: 'gate', password: 'preflight-secret-value' },
      sudo: { issuer: { username: 'issuer', password: 'issuer-secret-value' }, actionId: 42 },
      personas: { sales: 'seller', billing: 3 },
    } as const;`,
  );
  const sudoDenied = cli(
    'run',
    '--connection',
    sudoFile,
    '--policy',
    join(out, 'allowed.json'),
    '--revision',
    'abc',
  );
  assert.equal(sudoDenied.status, 2, sudoDenied.stderr);
  const outputs = [
    sudoDenied.stdout,
    sudoDenied.stderr,
    await read('report.json'),
    await read('report.md'),
    await read('report.html'),
  ].join('\n');
  assert.doesNotMatch(outputs, /preflight-secret-value|issuer-secret-value/);
});
