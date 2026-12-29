import { OdooClient } from '@godoo-dev/client';
import { label } from './scenario.js';

export interface Target {
  url: string;
  database: string;
}
export interface Credentials {
  username: string;
  password: string;
}
export interface Connection extends Target {
  preflight: Credentials;
  personas: Readonly<Record<string, Credentials>>;
}
export type Policy = readonly Target[];
export type Clients = Readonly<Record<string, OdooClient>>;

export function targetOf({ url, database }: Target): Target {
  const origin = new URL(label(url)).origin;
  if (!/^https?:\/\//.test(origin) || (url !== origin && url !== origin + '/'))
    throw new Error('Expected HTTP(S) origin');
  return { url: origin, database: label(database) };
}

function credentials({ username, password }: Credentials): Credentials {
  return { username: label(username), password: label(password) };
}

export interface Session {
  clients: Clients;
  preflight: OdooClient;
}

export async function connect(
  target: Target,
  policy: Policy,
  connection: Connection,
  info: { serverVersion?: string; reason?: string },
  execute: (session: Session) => Promise<void>,
) {
  const opened: OdooClient[] = [];
  async function login(auth: Credentials) {
    const client = new OdooClient({
      ...target,
      ...auth,
      fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
    });
    opened.push(client);
    await client.authenticate();
    return client;
  }
  try {
    info.reason = 'Invalid policy';
    if (!Array.isArray(policy)) return;
    const allowed = policy.map(targetOf);
    info.reason = 'Target denied by policy';
    if (!allowed.some(({ url, database }) => target.url === url && target.database === database))
      return;
    info.reason = 'Invalid connection';
    const admin = credentials(connection.preflight);
    const personas = Object.entries(connection.personas).map(
      ([name, value]) => [label(name), credentials(value)] as const,
    );
    if (!personas.length) return;

    info.reason = 'Preflight login or server version unavailable';
    const preflight = await login(admin);
    const { version } = await preflight.getServerInfo();
    if (!version) return;
    info.serverVersion = label(version);
    info.reason = 'Could not confirm database.is_neutralized';
    const marker = await preflight.call('ir.config_parameter', 'get_param', [
      'database.is_neutralized',
    ]);
    if (marker !== 'true') return;

    const clients: Record<string, OdooClient> = Object.create(null);
    for (const [name, auth] of personas) {
      info.reason = 'Persona login failed: ' + name;
      clients[name] = await login(auth);
    }
    delete info.reason;
    await execute({ clients: Object.freeze(clients), preflight });
  } finally {
    for (const client of opened) client.logout();
  }
}
