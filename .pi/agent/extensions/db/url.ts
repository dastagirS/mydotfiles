import { isAbsolute } from 'node:path';
import type { DbEngine } from './types.ts';
import { DbToolError } from './types.ts';

const URL_CHARACTERS_MAX = 4096;
const JDBC_PREFIX = /^jdbc:/i;
const SCHEMES: { [key: string]: DbEngine } = {
  'postgres:': 'postgres',
  'postgresql:': 'postgres',
  'mysql:': 'mysql',
  'mariadb:': 'mysql',
  'redis:': 'redis',
  'rediss:': 'redis',
  'sqlite:': 'sqlite',
};

export interface ParsedConnectionUrl {
  engine: DbEngine;
  host?: string;
  port?: number;
  database?: string | number;
  path?: string;
  username?: string;
  password?: string;
  tlsRequested?: boolean;
}

function fail(label: string, message: string): never {
  throw new DbToolError('config', `${label} ${message}`);
}

function decode(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    fail(label, 'has invalid percent encoding.');
  }
}

function optionalDecoded(value: string, label: string): string | undefined {
  if (value === '') return undefined;
  const decoded = decode(value, label);
  return decoded === '' ? undefined : decoded;
}

function readTlsRequest(url: URL, label: string): boolean | undefined {
  let requested: boolean | undefined = url.protocol === 'rediss:' ? true : undefined;
  for (const key of new Set(url.searchParams.keys())) {
    if (key !== 'ssl') fail(label, `has unsupported query parameter "${key}".`);
    if (url.searchParams.getAll(key).length !== 1) fail(label, `repeats query parameter "${key}".`);
    const value = url.searchParams.get(key);
    if (value !== 'true' && value !== 'false') fail(label, 'query parameter "ssl" must be true or false.');
    const parsed = value === 'true';
    if (requested !== undefined && requested !== parsed) fail(label, 'has conflicting TLS settings.');
    requested = parsed;
  }
  return requested;
}

function parseSqlite(url: URL, label: string): ParsedConnectionUrl {
  if (url.hostname !== '' || url.username !== '' || url.password !== '' || url.port !== '') {
    fail(label, 'SQLite URLs cannot include a host, port, username, or password.');
  }
  if (url.search !== '') fail(label, 'SQLite URLs cannot include query parameters.');
  const path = decode(url.pathname, label);
  if (!path || !isAbsolute(path) || path.startsWith('//')) fail(label, 'SQLite path must be an absolute path.');
  return { engine: 'sqlite', path };
}

function parseDatabase(url: URL, engine: DbEngine, label: string): string | number | undefined {
  const text = decode(url.pathname, label).replace(/^\//, '');
  if (text === '') return undefined;
  if (engine !== 'redis') return text;
  if (!/^\d+$/.test(text)) fail(label, 'Redis database must be a number from 0 to 65535.');
  const database = Number(text);
  if (!Number.isSafeInteger(database) || database < 0 || database > 65535) fail(label, 'Redis database must be a number from 0 to 65535.');
  return database;
}

export function parseConnectionUrl(value: string, label: string): ParsedConnectionUrl {
  if (value.length > URL_CHARACTERS_MAX) fail(label, `exceeds the ${URL_CHARACTERS_MAX} character limit.`);
  if (value.trim() !== value) fail(label, 'must not have leading or trailing whitespace.');
  const stripped = value.replace(JDBC_PREFIX, '');
  let url: URL;
  try {
    url = new URL(stripped);
  } catch {
    fail(label, 'is not a valid URL.');
  }
  if (url.hash !== '') fail(label, 'cannot include a fragment.');
  const engine = SCHEMES[url.protocol];
  if (!engine) fail(label, `uses an unsupported scheme "${url.protocol}".`);
  if (engine === 'sqlite') return parseSqlite(url, label);
  if (url.hostname === '') fail(label, 'requires a host.');
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  const port = url.port === '' ? undefined : Number(url.port);
  if (port !== undefined && (!Number.isSafeInteger(port) || port < 1 || port > 65535)) fail(label, 'has an invalid port.');
  return {
    engine,
    host,
    port,
    database: parseDatabase(url, engine, label),
    username: optionalDecoded(url.username, label),
    password: optionalDecoded(url.password, label),
    tlsRequested: readTlsRequest(url, label),
  };
}
