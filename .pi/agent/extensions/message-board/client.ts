import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, openSync, closeSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, availability, identifier, readJson, writePrivate } from './protocol.ts';
import type { Availability, BoardConfig, BoardConnection, BoardEndpoint, CommandResult } from './types.ts';

interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface EnsureBoardOptions {
  agentDir: string;
  parentId: string;
  cwd: string;
  packageRoot: string;
  environment?: NodeJS.ProcessEnv;
}

interface EndpointStatus {
  parentId: string;
}

interface AvailabilityEvent {
  type?: string;
  pending?: number;
  stalled?: unknown;
  agents?: unknown;
}

export interface ConnectedBoard extends BoardConnection {
  path: string;
  configuration: BoardConfig;
}

function validateConnection(connection: unknown): asserts connection is BoardConnection {
  const candidate = connection as Partial<BoardConnection> | null;
  if (!candidate || typeof candidate.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(candidate.url) ||
      Number(new URL(candidate.url).port) < 1 || Number(new URL(candidate.url).port) > 65535 ||
      typeof candidate.token !== 'string' || candidate.token.length < 32 || candidate.token.length > 256) {
    throw new Error('Invalid local board connection');
  }
}

export async function request<T = CommandResult>(connection: BoardConnection, action: string, payload: object = {}, options: RequestOptions = {}): Promise<T> {
  validateConnection(connection);
  const timeoutMs = options.timeoutMs ?? LIMITS.request_ms;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LIMITS.wait_ms_max + 5000) throw new Error('Invalid board request timeout');
  const response = await fetch(connection.url + '/command', {
    method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  if (!response.body) throw new Error('Board returned no response');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let count = 0;
  try {
    for (let index = 0; index < LIMITS.response_bytes; index += 1) {
      const part = await reader.read();
      if (part.done) {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as T & { error?: string };
        if (!response.ok) throw new Error(value.error ?? 'Board request rejected');
        return value;
      }
      count += part.value.length;
      if (count > LIMITS.response_bytes) throw new Error('Board response exceeds limit');
      chunks.push(Buffer.from(part.value));
    }
    throw new Error('Board response read limit exceeded');
  } finally { await reader.cancel().catch(() => {}); }
}

export async function subscribe(connection: BoardConnection, signal: AbortSignal, onAvailable: (state: Availability) => void): Promise<void> {
  validateConnection(connection);
  const consumer = identifier(connection.consumer);
  const response = await fetch(connection.url + '/events?consumer=' + encodeURIComponent(consumer), {
    headers: { authorization: 'Bearer ' + connection.token }, signal, redirect: 'error',
  });
  if (!response.ok || !response.body) throw new Error('Parent board subscription refused');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (let index = 0; index < LIMITS.notifications; index += 1) {
      const part = await reader.read();
      if (part.done) return;
      buffer += decoder.decode(part.value, { stream: true });
      if (buffer.length > LIMITS.body_bytes) throw new Error('Board notification limit exceeded');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) if (line) {
        const event = JSON.parse(line) as AvailabilityEvent;
        if (event.type === 'available') {
          // A coordinator already running before the upgrade emits availability without a count.
          const pending = event.pending === undefined ? (await request<{ pending: number }>(connection, 'status', {}, { signal })).pending : event.pending;
          onAvailable(availability({ ...event, pending }));
        }
      }
    }
    throw new Error('Board notification budget exhausted');
  } finally { await reader.cancel().catch(() => {}); }
}

export async function ensureBoard({ agentDir, parentId, cwd, packageRoot, environment = process.env }: EnsureBoardOptions): Promise<ConnectedBoard> {
  identifier(parentId);
  const path = join(agentDir, 'boards', parentId);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const configPath = join(path, 'config.json');
  if (!existsSync(configPath)) {
    try {
      writeFileSync(configPath, JSON.stringify({ parentId, cwd, agentDir, packageRoot,
        token: randomBytes(32).toString('hex'), umask: process.umask() }), { mode: 0o600, flag: 'wx' });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  let configuration = readJson<BoardConfig>(configPath);
  if (configuration.parentId !== parentId) throw new Error('Board belongs to another parent');
  chmodSync(configPath, 0o600);
  if (configuration.packageRoot !== packageRoot) {
    configuration = { ...configuration, packageRoot };
    writePrivate(configPath, configuration);
  }
  const endpointPath = join(path, 'endpoint.json');
  if (existsSync(endpointPath)) {
    const endpoint = readJson<BoardEndpoint>(endpointPath);
    try {
      const connection: ConnectedBoard = { ...endpoint, token: configuration.token, path, configuration };
      const status = await request<EndpointStatus>(connection, 'status');
      if (status.parentId !== parentId) throw new Error('Connected board belongs to another parent');
      return connection;
    } catch {
      try { process.kill(endpoint.pid, 0); throw new Error('Existing board process is alive but unreachable; refusing duplicate service'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
  }
  const lockPath = join(path, 'starting.lock');
  let lock: number;
  try { lock = openSync(lockPath, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const owner = readJson<{ pid: number }>(lockPath);
    try { process.kill(owner.pid, 0); throw new Error('Another process is starting this board'); }
    catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') throw failure; }
    unlinkSync(lockPath);
    lock = openSync(lockPath, 'wx', 0o600);
  }
  closeSync(lock);
  writePrivate(lockPath, { pid: process.pid });
  try {
    const log = openSync(join(path, 'service.log'), 'a', 0o600);
    const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'service.ts'), path], {
      detached: true, stdio: ['ignore', log, log], env: environment,
    });
    closeSync(log);
    if (child.pid === undefined) throw new Error('Could not start board service');
    let startupError: Error | undefined;
    child.on('error', error => { startupError = error; });
    child.unref();
    for (let index = 0; index < LIMITS.startup_checks; index += 1) {
      if (startupError) throw new Error('Could not start board service');
      if (existsSync(endpointPath)) {
        const endpoint = readJson<BoardEndpoint>(endpointPath);
        if (endpoint.pid === child.pid) {
          const connection: ConnectedBoard = { ...endpoint, token: configuration.token, path, configuration };
          const status = await request<EndpointStatus>(connection, 'status');
          if (status.parentId !== parentId) throw new Error('Connected board belongs to another parent');
          return connection;
        }
      }
      if (child.exitCode !== null) throw new Error('Board service exited during startup; inspect its private log');
      await new Promise<void>(resolve => setTimeout(resolve, LIMITS.startup_interval_ms));
    }
    child.kill('SIGTERM');
    throw new Error('Board service startup deadline exceeded');
  } finally { unlinkSync(lockPath); }
}
