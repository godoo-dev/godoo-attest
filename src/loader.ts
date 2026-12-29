import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import type { Scenario } from './scenario.js';
import type { Connection } from './connection.js';

async function trustedModule(path: string) {
  if (!/\.(?:m?[jt]s)$/.test(path) || /\.d\.m?ts$/.test(path))
    throw new Error('Expected an ESM file');
  const scope = register({ namespace: randomUUID() });
  try {
    return (await scope.import(pathToFileURL(resolve(path)).href, import.meta.url)) as Record<
      string,
      unknown
    >;
  } finally {
    await scope.unregister();
  }
}

/** Import trusted code. Keep connections and all effects inside step callbacks. */
export async function loadScenarios(path: string): Promise<Scenario[]> {
  const values = Object.values(await trustedModule(path)).flat();
  return [
    ...new Set(
      values.filter(
        (value): value is Scenario =>
          (value as Partial<Scenario> | null)?.type === 'attest.scenario',
      ),
    ),
  ];
}

export async function loadConnection(path: string): Promise<Connection> {
  return (await trustedModule(path)).default as Connection;
}
