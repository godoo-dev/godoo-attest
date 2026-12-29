import { OdooClient } from '@godoo-dev/client';
import { Sudo, type Target as SudoTarget } from '@godoo-dev/sudo';
import { label } from './scenario.js';

export type { SudoTarget };
export interface Target {
  url: string;
  database: string;
}
export interface Credentials {
  username: string;
  password: string;
}
export type Persona = Credentials | SudoTarget;
export interface SudoConfig {
  issuer: Credentials;
  actionId: number;
  ttl?: number;
}
export interface Connection extends Target {
  preflight: Credentials;
  sudo?: SudoConfig;
  personas: Readonly<Record<string, Persona>>;
}
export type Policy = readonly Target[];
export type Clients = Readonly<Record<string, OdooClient>>;

const MAX_INT32 = 2_147_483_647;
const MAX_SUDO_LOGIN = 256;
const MAX_SUDO_BATCH = 64;
const noRedirect: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' });

export function targetOf({ url, database }: Target): Target {
  const origin = new URL(label(url)).origin;
  if (!/^https?:\/\//.test(origin) || (url !== origin && url !== origin + '/'))
    throw new Error('Expected HTTP(S) origin');
  return { url: origin, database: label(database) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInt32(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_INT32)
    throw new TypeError('Expected positive 32-bit integer');
  return value;
}

function credentials(value: unknown): Credentials {
  if (!isRecord(value)) throw new TypeError('Expected credentials');
  return {
    username: label(value.username as string),
    password: label(value.password as string),
  };
}

function parseSudo(value: unknown): SudoConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new TypeError('Expected sudo configuration');
  return {
    issuer: credentials(value.issuer),
    actionId: positiveInt32(value.actionId),
    ttl: value.ttl === undefined ? undefined : positiveInt32(value.ttl),
  };
}

function parseSudoTarget(value: string | number): SudoTarget {
  if (typeof value === 'number') return positiveInt32(value);
  const login = label(value);
  if (login.length > MAX_SUDO_LOGIN) throw new TypeError('Expected Sudo login');
  return login;
}

function parsePersonas(raw: unknown, sudo?: SudoConfig) {
  if (!isRecord(raw)) throw new TypeError('Expected personas');
  const staticPersonas: [string, Credentials][] = [];
  const sudoPersonas: Record<string, SudoTarget> = Object.create(null);
  let sudoCount = 0;
  for (const [name, value] of Object.entries(raw)) {
    const key = label(name);
    if (typeof value === 'string' || typeof value === 'number') {
      sudoPersonas[key] = parseSudoTarget(value);
      sudoCount += 1;
    } else {
      const auth = credentials(value);
      if (sudo && auth.username === sudo.issuer.username)
        throw new Error('Issuer cannot be a static persona');
      staticPersonas.push([key, auth]);
    }
  }
  if (!staticPersonas.length && !sudoCount) throw new TypeError('Expected at least one persona');
  if (sudoCount && (!sudo || sudoCount > MAX_SUDO_BATCH))
    throw new TypeError('Invalid Sudo personas');
  return { staticPersonas, sudoPersonas, sudoCount };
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
      url: target.url,
      database: target.database,
      username: auth.username,
      password: auth.password,
      fetch: noRedirect,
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
    const sudoConfig = parseSudo(connection.sudo);
    const { staticPersonas, sudoPersonas, sudoCount } = parsePersonas(
      connection.personas,
      sudoConfig,
    );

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

    const staticClients: Record<string, OdooClient> = Object.create(null);
    for (const [name, auth] of staticPersonas) {
      info.reason = 'Persona login failed: ' + name;
      staticClients[name] = await login(auth);
    }

    if (!sudoCount) {
      delete info.reason;
      await execute({ clients: Object.freeze(staticClients), preflight });
      return;
    }

    const sudo = new Sudo(
      {
        url: target.url,
        database: target.database,
        username: sudoConfig!.issuer.username,
        password: sudoConfig!.issuer.password,
        fetch: noRedirect,
      },
      sudoConfig!.actionId,
    );
    info.reason = 'Sudo persona issuance, login, or revocation failed';
    await sudo.asPersonas(
      sudoPersonas,
      async (sudoClients) => {
        const clients: Record<string, OdooClient> = Object.create(null);
        for (const [name, client] of Object.entries(staticClients)) clients[name] = client;
        for (const [name, client] of Object.entries(sudoClients)) clients[name] = client;
        delete info.reason;
        await execute({ clients: Object.freeze(clients), preflight });
        info.reason = 'Sudo credential revocation failed';
      },
      sudoConfig!.ttl,
    );
    delete info.reason;
  } finally {
    for (const client of opened) client.logout();
  }
}
