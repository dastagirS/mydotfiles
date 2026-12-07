import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { Client, type ConnectConfig } from 'ssh2';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { readSecretFile, resolveSecret } from './config.ts';
import type { SshAuth, SshProfile, SshTunnel } from './types.ts';
import { DbToolError } from './types.ts';

const HOST_KEYS_VERSION = 1;
const HOST_KEYS_BYTES_MAX = 1024 * 1024;
const SSH_CLOSE_TIMEOUT_MS = 5000;

type KnownHosts = { [key: string]: string };

interface HostKeyStore {
  version: number;
  hosts: KnownHosts;
}

export class UnknownHostKeyError extends DbToolError {
  readonly sshProfile: SshProfile;
  readonly fingerprint: string;

  constructor(sshProfile: SshProfile, fingerprint: string) {
    super('host-key', `Unknown SSH host key for ${sshProfile.host}:${sshProfile.port}: ${fingerprint}`);
    this.name = 'UnknownHostKeyError';
    this.sshProfile = sshProfile;
    this.fingerprint = fingerprint;
  }
}

export class HostKeyMismatchError extends DbToolError {
  constructor(sshProfile: SshProfile, expected: string, actual: string) {
    super('host-key', `SSH host key mismatch for ${sshProfile.host}:${sshProfile.port}: expected ${expected}, received ${actual}.`);
    this.name = 'HostKeyMismatchError';
  }
}

function hostKeyId(profile: SshProfile): string {
  return `${profile.host}:${profile.port}`;
}

function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

async function loadKnownHosts(path: string): Promise<HostKeyStore> {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new DbToolError('host-key', `${path} must not be a symbolic link.`);
    if (!entry.isFile()) throw new DbToolError('host-key', `${path} must be a regular file.`);
    if ((entry.mode & 0o077) !== 0) throw new DbToolError('host-key', `${path} must have mode 0600.`);
    if (entry.size > HOST_KEYS_BYTES_MAX) throw new DbToolError('host-key', `${path} exceeds the 1 MiB limit.`);
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DbToolError('host-key', `${path} must contain a JSON object.`);
    const record = value as { version?: unknown; hosts?: unknown };
    if (record.version !== HOST_KEYS_VERSION) throw new DbToolError('host-key', `${path} has an unsupported version.`);
    if (typeof record.hosts !== 'object' || record.hosts === null || Array.isArray(record.hosts)) {
      throw new DbToolError('host-key', `${path} has invalid hosts.`);
    }
    const hosts: KnownHosts = Object.create(null) as KnownHosts;
    for (const [host, storedFingerprint] of Object.entries(record.hosts)) {
      if (typeof storedFingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(storedFingerprint)) {
        throw new DbToolError('host-key', `${path} has an invalid fingerprint for ${host}.`);
      }
      hosts[host] = storedFingerprint;
    }
    return { version: HOST_KEYS_VERSION, hosts };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { version: HOST_KEYS_VERSION, hosts: Object.create(null) as KnownHosts };
    if (error instanceof DbToolError) throw error;
    throw new DbToolError('host-key', `Cannot read ${path}: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

async function saveKnownHosts(path: string, store: HostKeyStore): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.known-hosts-${process.pid}-${Date.now()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function approveHostKey(ctx: ExtensionContext, profile: SshProfile, hostKey: string, path: string): Promise<void> {
  if (ctx.mode !== 'tui' || !ctx.hasUI) {
    throw new DbToolError('host-key', `Cannot prompt for SSH host key in ${ctx.mode} mode. Add ${hostKey} to ${path} as ${hostKeyId(profile)} before retrying.`);
  }
  const approved = await ctx.ui.confirm(
    `Trust SSH host key for ${profile.host}:${profile.port}?`,
    `${hostKey}`,
    { blockedKind: 'permission' },
  );
  if (!approved) throw new DbToolError('host-key', 'SSH host key was not approved.');
  const store = await loadKnownHosts(path);
  store.hosts[hostKeyId(profile)] = hostKey;
  await saveKnownHosts(path, store);
}

async function resolveAuth(auth: SshAuth): Promise<ConnectConfig> {
  if (auth.type === 'agent') {
    const agent = auth.agentSocket === undefined ? process.env.SSH_AUTH_SOCK : resolveSecret(auth.agentSocket, 'SSH agent socket');
    if (!agent) throw new DbToolError('ssh', 'SSH agent auth requires agentSocket or SSH_AUTH_SOCK.');
    return { agent };
  }
  const passphrase = auth.passphrase !== undefined ? resolveSecret(auth.passphrase, 'SSH passphrase') : await readSecretFile(auth.passphraseFile, 'SSH passphrase file');
  if (auth.type === 'password') {
    const password = auth.password !== undefined ? resolveSecret(auth.password, 'SSH password') : await readSecretFile(auth.passwordFile, 'SSH password file');
    if (password === undefined) throw new DbToolError('ssh', 'SSH password is unavailable.');
    return { password };
  }
  const privateKey = auth.privateKey !== undefined ? resolveSecret(auth.privateKey, 'SSH private key') : await readSecretFile(auth.privateKeyPath, 'SSH private key');
  if (privateKey === undefined) throw new DbToolError('ssh', 'SSH private key is unavailable.');
  return { privateKey, passphrase };
}

async function connectClient(profile: SshProfile, hostKeysPath: string): Promise<Client> {
  const knownHosts = await loadKnownHosts(hostKeysPath);
  const expected = profile.hostKey ?? knownHosts.hosts[hostKeyId(profile)];
  let observed: string | undefined;
  let mismatch = false;
  const auth = await resolveAuth(profile.auth);
  const config: ConnectConfig = {
    ...auth,
    host: profile.host,
    port: profile.port,
    username: profile.username,
    readyTimeout: profile.connectTimeoutMs,
    keepaliveInterval: profile.keepaliveIntervalMs,
    keepaliveCountMax: 3,
    hostVerifier: (key: Buffer) => {
      observed = fingerprint(key);
      if (expected === undefined) return false;
      if (expected !== observed) {
        mismatch = true;
        return false;
      }
      return true;
    },
  };
  const client = new Client();
  return await new Promise<Client>((resolve, reject) => {
    const cleanup = (): void => {
      client.removeListener('ready', onReady);
      client.removeListener('error', onError);
      client.removeListener('close', onClose);
    };
    const onReady = (): void => {
      cleanup();
      resolve(client);
    };
    const onError = (error: Error): void => {
      cleanup();
      try { client.end(); } catch {}
      if (mismatch && observed) reject(new HostKeyMismatchError(profile, expected ?? '', observed));
      else if (observed && expected === undefined) reject(new UnknownHostKeyError(profile, observed));
      else reject(new DbToolError('ssh', `SSH connection to ${profile.host}:${profile.port} failed: ${error.message}`));
    };
    const onClose = (): void => {
      cleanup();
      reject(new DbToolError('ssh', `SSH connection to ${profile.host}:${profile.port} closed before authentication completed.`));
    };
    client.once('ready', onReady);
    client.once('error', onError);
    client.once('close', onClose);
    try {
      client.connect(config);
    } catch (error) {
      cleanup();
      reject(error instanceof Error ? error : new DbToolError('ssh', 'SSH connection failed.'));
    }
  });
}

async function ensureClient(profile: SshProfile, hostKeysPath: string, ctx: ExtensionContext): Promise<Client> {
  try {
    return await connectClient(profile, hostKeysPath);
  } catch (error) {
    if (!(error instanceof UnknownHostKeyError)) throw error;
    await approveHostKey(ctx, profile, error.fingerprint, hostKeysPath);
    return await connectClient(profile, hostKeysPath);
  }
}

async function closeClient(client: Client): Promise<void> {
  await new Promise<void>(resolve => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    client.once('close', done);
    try {
      client.end();
    } catch {
      done();
    }
    timer = setTimeout(done, SSH_CLOSE_TIMEOUT_MS);
    timer.unref();
  });
}

export async function openTunnel(profile: SshProfile, targetHost: string, targetPort: number, hostKeysPath: string, ctx: ExtensionContext): Promise<SshTunnel> {
  const client = await ensureClient(profile, hostKeysPath, ctx);
  const sockets = new Set<Socket>();
  let closed = false;
  let server: Server | undefined;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (server) {
      await new Promise<void>(resolve => {
        try {
          server?.close(() => resolve());
        } catch {
          resolve();
        }
        const timer = setTimeout(resolve, SSH_CLOSE_TIMEOUT_MS);
        timer.unref();
      });
    }
    await closeClient(client);
  };
  client.on('error', () => { void close().catch(() => undefined); });
  client.on('close', () => { void close().catch(() => undefined); });
  const listening = createServer((socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    client.forwardOut('127.0.0.1', 0, targetHost, targetPort, (error, stream) => {
      if (error) {
        socket.destroy(error);
        return;
      }
      stream.on('error', () => socket.destroy());
      socket.on('error', () => stream.destroy());
      stream.pipe(socket);
      socket.pipe(stream);
    });
  });
  server = listening;
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      listening.once('error', reject);
      listening.listen(0, '127.0.0.1', () => {
        listening.removeListener('error', reject);
        const address = listening.address();
        if (typeof address === 'string' || address === null || closed) {
          reject(new DbToolError('ssh', 'SSH tunnel failed to bind a local port.'));
          return;
        }
        resolve(address.port);
      });
    });
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  listening.on('error', () => { void close().catch(() => undefined); });
  return { port, get closed() { return closed; }, close };
}
