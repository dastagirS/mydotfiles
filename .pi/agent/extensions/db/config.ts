import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent';
import type { ConfigSource, DbEngine, DbProfile, LoadedConfig, SshAuth, SshProfile, TlsConfig } from './types.ts';
import { DbToolError } from './types.ts';

const CONFIG_BYTES_MAX = 1024 * 1024;
const SECRET_BYTES_MAX = 1024 * 1024;
const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DEFAULT_PORTS: { [key in DbEngine]: number } = { postgres: 5432, mysql: 3306, sqlite: 0, redis: 6379 };

type UnknownObject = { [key: string]: unknown };

function isObject(value: unknown): value is UnknownObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new DbToolError('config', message);
}

function assertKnownKeys(value: UnknownObject, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${label} has unknown key "${key}".`);
  }
}

function readString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) fail(`${label} must be a nonempty string.`);
  return value;
}

function readOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return readString(value, label);
}

function readInteger(value: unknown, label: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail(`${label} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

function readOptionalInteger(value: unknown, label: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  return readInteger(value, label, minimum, maximum);
}

function readBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') fail(`${label} must be a boolean.`);
  return value;
}

function readOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  return readBoolean(value, label);
}

function isEnvReference(value: string): boolean {
  return ENV_REFERENCE.test(value);
}

function assertNoInlineSecret(value: string | undefined, source: ConfigSource, label: string): void {
  if (source === 'project' && value !== undefined && !isEnvReference(value)) {
    fail(`${label} in project config must be an environment reference such as \${NAME}.`);
  }
}

function readAuth(value: unknown, source: ConfigSource, label: string): SshAuth {
  if (!isObject(value)) fail(`${label} must be an object.`);
  assertKnownKeys(value, ['type', 'password', 'passwordFile', 'privateKey', 'privateKeyPath', 'passphrase', 'passphraseFile', 'agentSocket'], label);
  const type = readString(value.type, `${label}.type`);
  if (type !== 'password' && type !== 'privateKey' && type !== 'agent') fail(`${label}.type must be password, privateKey, or agent.`);
  const password = readOptionalString(value.password, `${label}.password`);
  const passwordFile = readOptionalString(value.passwordFile, `${label}.passwordFile`);
  const privateKey = readOptionalString(value.privateKey, `${label}.privateKey`);
  const privateKeyPath = readOptionalString(value.privateKeyPath, `${label}.privateKeyPath`);
  const passphrase = readOptionalString(value.passphrase, `${label}.passphrase`);
  const passphraseFile = readOptionalString(value.passphraseFile, `${label}.passphraseFile`);
  const agentSocket = readOptionalString(value.agentSocket, `${label}.agentSocket`);
  assertNoInlineSecret(password, source, `${label}.password`);
  assertNoInlineSecret(passphrase, source, `${label}.passphrase`);
  if (source === 'project' && privateKey !== undefined) fail(`${label}.privateKey is not allowed in project config; use privateKeyPath.`);
  if (password !== undefined && passwordFile !== undefined) fail(`${label} cannot set both password and passwordFile.`);
  if (passphrase !== undefined && passphraseFile !== undefined) fail(`${label} cannot set both passphrase and passphraseFile.`);
  if (privateKey !== undefined && privateKeyPath !== undefined) fail(`${label} cannot set both privateKey and privateKeyPath.`);
  if (type === 'password' && password === undefined && passwordFile === undefined) fail(`${label} requires password or passwordFile.`);
  if (type === 'privateKey' && privateKey === undefined && privateKeyPath === undefined) fail(`${label} requires privateKey or privateKeyPath.`);
  if (type === 'agent' && (password !== undefined || passwordFile !== undefined || privateKey !== undefined || privateKeyPath !== undefined)) {
    fail(`${label} agent auth cannot include password or key fields.`);
  }
  if (agentSocket !== undefined && !isAbsolute(agentSocket)) fail(`${label}.agentSocket must be an absolute path.`);
  if (passwordFile !== undefined && !isAbsolute(passwordFile)) fail(`${label}.passwordFile must be an absolute path.`);
  if (privateKeyPath !== undefined && !isAbsolute(privateKeyPath)) fail(`${label}.privateKeyPath must be an absolute path.`);
  if (passphraseFile !== undefined && !isAbsolute(passphraseFile)) fail(`${label}.passphraseFile must be an absolute path.`);
  return { type, password, passwordFile, privateKey, privateKeyPath, passphrase, passphraseFile, agentSocket };
}

function readTls(value: unknown, label: string): TlsConfig {
  if (!isObject(value)) fail(`${label} must be an object.`);
  assertKnownKeys(value, ['caFile', 'certFile', 'keyFile', 'serverName'], label);
  const caFile = readOptionalString(value.caFile, `${label}.caFile`);
  const certFile = readOptionalString(value.certFile, `${label}.certFile`);
  const keyFile = readOptionalString(value.keyFile, `${label}.keyFile`);
  const serverName = readOptionalString(value.serverName, `${label}.serverName`);
  if (certFile !== undefined && keyFile === undefined) fail(`${label}.certFile requires keyFile.`);
  if (keyFile !== undefined && certFile === undefined) fail(`${label}.keyFile requires certFile.`);
  for (const [name, file] of [['caFile', caFile], ['certFile', certFile], ['keyFile', keyFile]] as const) {
    if (file !== undefined && !isAbsolute(file)) fail(`${label}.${name} must be an absolute path.`);
  }
  return { caFile, certFile, keyFile, serverName };
}

function isLocalTransport(host: string | undefined): boolean {
  return host !== undefined && (host.startsWith('/') || host === 'localhost' || host === '127.0.0.1' || host === '::1');
}

function readProfile(name: string, value: unknown, source: ConfigSource, label: string): DbProfile {
  if (!PROFILE_NAME.test(name)) fail(`${label} name must contain only letters, digits, dot, dash, or underscore.`);
  if (!isObject(value)) fail(`${label} must be an object.`);
  assertKnownKeys(value, ['engine', 'host', 'port', 'database', 'path', 'username', 'password', 'passwordFile', 'readOnly', 'sshProfile', 'idleTimeoutMinutes', 'tls'], label);
  const engine = readString(value.engine, `${label}.engine`);
  if (engine !== 'postgres' && engine !== 'mysql' && engine !== 'sqlite' && engine !== 'redis') fail(`${label}.engine must be postgres, mysql, sqlite, or redis.`);
  const password = readOptionalString(value.password, `${label}.password`);
  assertNoInlineSecret(password, source, `${label}.password`);
  const passwordFile = readOptionalString(value.passwordFile, `${label}.passwordFile`);
  if (password !== undefined && passwordFile !== undefined) fail(`${label} cannot set both password and passwordFile.`);
  if (passwordFile !== undefined && !isAbsolute(passwordFile)) fail(`${label}.passwordFile must be an absolute path.`);
  const host = readOptionalString(value.host, `${label}.host`);
  const port = readOptionalInteger(value.port, `${label}.port`, 1, 65535);
  const databaseValue = value.database;
  let database: string | number | undefined;
  if (databaseValue !== undefined) {
    if (engine === 'redis') {
      database = readInteger(databaseValue, `${label}.database`, 0, 65535);
    } else {
      database = readString(databaseValue, `${label}.database`);
    }
  }
  const path = readOptionalString(value.path, `${label}.path`);
  if (engine !== 'sqlite' && path !== undefined) fail(`${label}.path is only valid for SQLite.`);
  const username = readOptionalString(value.username, `${label}.username`);
  const readOnly = readOptionalBoolean(value.readOnly, `${label}.readOnly`) ?? true;
  const sshProfile = readOptionalString(value.sshProfile, `${label}.sshProfile`);
  const idleTimeoutMinutes = readOptionalInteger(value.idleTimeoutMinutes, `${label}.idleTimeoutMinutes`, 2, 5) ?? 5;
  const tls = value.tls === undefined ? undefined : readTls(value.tls, `${label}.tls`);
  if (engine === 'sqlite') {
    if (!path) fail(`${label}.path is required for SQLite.`);
    if (!isAbsolute(path)) fail(`${label}.path must be an absolute path.`);
    if (host !== undefined || port !== undefined || tls !== undefined || database !== undefined) fail(`${label} SQLite cannot set host, port, database, or tls.`);
    if (sshProfile !== undefined) fail(`${label} SQLite cannot use SSH.`);
    if (username !== undefined || password !== undefined || passwordFile !== undefined) fail(`${label} SQLite cannot set username or password.`);
    return { name, source, engine, path, readOnly, idleTimeoutMinutes };
  }
  if (!host) fail(`${label}.host is required for ${engine}.`);
  const resolvedPort = port ?? DEFAULT_PORTS[engine];
  if (engine === 'redis' && username === undefined && (password !== undefined || passwordFile !== undefined)) fail(`${label} Redis password requires username (use "default" for Redis 6+).`);
  if (sshProfile !== undefined && host.startsWith('/')) fail(`${label} cannot use SSH with a Unix socket host.`);
  if (host.startsWith('/') && tls !== undefined) fail(`${label} cannot use TLS with a Unix socket host.`);
  if (tls === undefined && (sshProfile !== undefined || !isLocalTransport(host))) {
    fail(`${label}.tls is required for TCP database connections outside loopback.`);
  }
  return { name, source, engine, host, port: resolvedPort, database, username, password, passwordFile, readOnly, sshProfile, idleTimeoutMinutes, tls };
}

function readSshProfile(name: string, value: unknown, source: ConfigSource, label: string): SshProfile {
  if (!PROFILE_NAME.test(name)) fail(`${label} name must contain only letters, digits, dot, dash, or underscore.`);
  if (!isObject(value)) fail(`${label} must be an object.`);
  assertKnownKeys(value, ['host', 'port', 'username', 'auth', 'hostKey', 'connectTimeoutMs', 'keepaliveIntervalMs'], label);
  const host = readString(value.host, `${label}.host`);
  const port = readOptionalInteger(value.port, `${label}.port`, 1, 65535) ?? 22;
  const username = readString(value.username, `${label}.username`);
  const auth = readAuth(value.auth, source, `${label}.auth`);
  const hostKey = readOptionalString(value.hostKey, `${label}.hostKey`);
  if (hostKey !== undefined && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKey)) fail(`${label}.hostKey must be a SHA256 fingerprint.`);
  const connectTimeoutMs = readOptionalInteger(value.connectTimeoutMs, `${label}.connectTimeoutMs`, 1000, 60000) ?? 15000;
  const keepaliveIntervalMs = readOptionalInteger(value.keepaliveIntervalMs, `${label}.keepaliveIntervalMs`, 5000, 60000) ?? 30000;
  return { name, source, host, port, username, auth, hostKey, connectTimeoutMs, keepaliveIntervalMs };
}

async function readConfigFile(path: string, requirePrivate: boolean): Promise<unknown | undefined> {
  let entry;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw new DbToolError('config', `Cannot inspect ${path}: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  if (entry.isSymbolicLink()) throw new DbToolError('config', `${path} must not be a symbolic link.`);
  if (!entry.isFile()) throw new DbToolError('config', `${path} must be a regular file.`);
  if (requirePrivate && (entry.mode & 0o077) !== 0) throw new DbToolError('config', `${path} must have mode 0600.`);
  if (entry.size > CONFIG_BYTES_MAX) throw new DbToolError('config', `${path} exceeds the 1 MiB config limit.`);
  const text = await readFile(path, 'utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new DbToolError('config', `${path} is not valid JSON: ${error instanceof Error ? error.message : 'parse error'}`);
  }
}

function readDocument(value: unknown, source: ConfigSource): { profiles: Map<string, DbProfile>; sshProfiles: Map<string, SshProfile> } {
  const profiles = new Map<string, DbProfile>();
  const sshProfiles = new Map<string, SshProfile>();
  if (value === undefined) return { profiles, sshProfiles };
  if (!isObject(value)) fail('Config root must be an object.');
  assertKnownKeys(value, ['profiles', 'sshProfiles'], 'Config root');
  const profileObject = value.profiles;
  if (profileObject !== undefined) {
    if (!isObject(profileObject)) fail('Config profiles must be an object.');
    for (const [name, profile] of Object.entries(profileObject)) {
      profiles.set(name, readProfile(name, profile, source, `profiles.${name}`));
    }
  }
  const sshObject = value.sshProfiles;
  if (sshObject !== undefined) {
    if (!isObject(sshObject)) fail('Config sshProfiles must be an object.');
    for (const [name, profile] of Object.entries(sshObject)) {
      sshProfiles.set(name, readSshProfile(name, profile, source, `sshProfiles.${name}`));
    }
  }
  return { profiles, sshProfiles };
}

export function configPaths(agentDir: string, cwd: string): { global: string; project: string; hostKeys: string } {
  return {
    global: join(agentDir, 'db', 'config.json'),
    project: join(cwd, CONFIG_DIR_NAME, 'db', 'config.json'),
    hostKeys: join(agentDir, 'db', 'known_hosts.json'),
  };
}

export async function loadConfig(agentDir: string, cwd: string, projectTrusted: boolean): Promise<LoadedConfig> {
  const paths = configPaths(agentDir, cwd);
  const globalValue = await readConfigFile(paths.global, true);
  const projectValue = projectTrusted ? await readConfigFile(paths.project, false) : undefined;
  const globalConfig = readDocument(globalValue, 'global');
  const projectConfig = readDocument(projectValue, 'project');
  const profiles = new Map(globalConfig.profiles);
  for (const [name, profile] of projectConfig.profiles) profiles.set(name, profile);
  const sshProfiles = new Map(globalConfig.sshProfiles);
  for (const [name, profile] of projectConfig.sshProfiles) sshProfiles.set(name, profile);
  for (const profile of profiles.values()) {
    if (profile.sshProfile !== undefined && !sshProfiles.has(profile.sshProfile)) {
      fail(`Profile ${profile.name} references unknown SSH profile ${profile.sshProfile}.`);
    }
  }
  return { profiles, sshProfiles };
}

export function resolveSecret(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  const match = ENV_REFERENCE.exec(value);
  if (!match) return value;
  const environmentValue = process.env[match[1]];
  if (environmentValue === undefined || environmentValue === '') throw new DbToolError('secret', `${label} references unset environment variable ${match[1]}.`);
  return environmentValue;
}

export async function readSecretFile(path: string | undefined, label: string): Promise<string | undefined> {
  if (path === undefined) return undefined;
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new DbToolError('secret', `${label} must not be a symbolic link.`);
    if (!entry.isFile()) throw new DbToolError('secret', `${label} must be a regular file.`);
    if ((entry.mode & 0o077) !== 0) throw new DbToolError('secret', `${label} must have mode 0600.`);
    if (entry.size > SECRET_BYTES_MAX) throw new DbToolError('secret', `${label} exceeds the 1 MiB limit.`);
    const value = await readFile(path, 'utf8');
    return value.replace(/\r?\n$/, '');
  } catch (error) {
    if (error instanceof DbToolError) throw error;
    throw new DbToolError('secret', `Cannot read ${label}: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}
