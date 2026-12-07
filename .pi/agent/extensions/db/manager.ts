import { getAgentDir, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { configPaths, loadConfig, readSecretFile, resolveSecret } from './config.ts';
import { createPostgresSession } from './drivers/postgres.ts';
import { createMysqlSession } from './drivers/mysql.ts';
import { createSqliteSession } from './drivers/sqlite.ts';
import { createRedisSession } from './drivers/redis.ts';
import { openTunnel } from './ssh.ts';
import { loadTlsFiles } from './tls.ts';
import type { ConnectionView, DbProfile, DbSession, SshProfile, SshTunnel } from './types.ts';
import { DbToolError } from './types.ts';

interface ManagedConnection {
  name: string;
  signature: string;
  session: DbSession | undefined;
  tunnel: SshTunnel | undefined;
  queue: Promise<void>;
  busy: number;
  lastUsedAt: number | null;
  timer: NodeJS.Timeout | undefined;
  closing: boolean;
  closePromise: Promise<void> | undefined;
}

function profileSignature(profile: DbProfile): string {
  return JSON.stringify(profile);
}

function displayHost(profile: DbProfile): string {
  if (profile.engine === 'sqlite') return profile.path ?? '';
  if (profile.host?.startsWith('/')) return profile.host;
  return `${profile.host ?? ''}:${profile.port ?? ''}`;
}

async function resolveDatabasePassword(profile: DbProfile): Promise<DbProfile> {
  const password = profile.password !== undefined
    ? resolveSecret(profile.password, 'Database password')
    : await readSecretFile(profile.passwordFile, 'Database password file');
  return { ...profile, password, passwordFile: undefined };
}

function createManaged(profile: DbProfile): ManagedConnection {
  return {
    name: profile.name,
    signature: profileSignature(profile),
    session: undefined,
    tunnel: undefined,
    queue: Promise.resolve(),
    busy: 0,
    lastUsedAt: null,
    timer: undefined,
    closing: false,
    closePromise: undefined,
  };
}

export class DbManager {
  private readonly connections = new Map<string, ManagedConnection>();
  private readonly agentDir: string;

  constructor(agentDir = getAgentDir()) {
    this.agentDir = agentDir;
  }

  async run<T>(name: string, ctx: ExtensionContext, run: (session: DbSession, profile: DbProfile) => Promise<T>): Promise<T> {
    const config = await loadConfig(this.agentDir, ctx.cwd, ctx.isProjectTrusted());
    const profile = config.profiles.get(name);
    if (!profile) throw new DbToolError('profile', `Unknown database profile ${name}. Use /db list.`);
    const managed = await this.acquire(profile);
    const task = managed.queue.then(async () => {
      managed.busy += 1;
      managed.lastUsedAt = Date.now();
      this.clearTimer(managed);
      try {
        const session = await this.ensureSession(managed, profile, config.sshProfiles, ctx);
        return await run(session, profile);
      } finally {
        managed.busy -= 1;
        this.scheduleIdle(managed, profile);
      }
    });
    managed.queue = task.then(() => undefined, () => undefined);
    return await task;
  }

  private async acquire(profile: DbProfile): Promise<ManagedConnection> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let managed = this.connections.get(profile.name);
      if (managed && managed.signature !== profileSignature(profile)) {
        await this.closeManaged(profile.name);
        managed = undefined;
      }
      if (!managed) {
        managed = createManaged(profile);
        this.connections.set(profile.name, managed);
      }
      if (!managed.closing) return managed;
      await managed.closePromise;
    }
    throw new DbToolError('closed', 'Database profile is still disconnecting.');
  }

  private async ensureSession(managed: ManagedConnection, profile: DbProfile, sshProfiles: Map<string, SshProfile>, ctx: ExtensionContext): Promise<DbSession> {
    if (managed.closing) throw new DbToolError('closed', 'Database profile is disconnecting.');
    if (managed.tunnel?.closed) {
      await managed.session?.close().catch(() => undefined);
      managed.session = undefined;
      await managed.tunnel.close().catch(() => undefined);
      managed.tunnel = undefined;
    }
    if (managed.session) return managed.session;
    const effective = await resolveDatabasePassword(profile);
    const paths = configPaths(this.agentDir, ctx.cwd);
    const sshProfile = profile.sshProfile === undefined ? undefined : sshProfiles.get(profile.sshProfile);
    if (profile.sshProfile !== undefined && !sshProfile) throw new DbToolError('profile', `Unknown SSH profile ${profile.sshProfile}.`);
    if (sshProfile && (profile.engine === 'sqlite' || !profile.host || !profile.port)) {
      throw new DbToolError('profile', 'SSH tunnels require a network database host and port.');
    }
    const tlsFiles = await loadTlsFiles(profile.tls);
    let tunnel: SshTunnel | undefined;
    let host = profile.host;
    let port = profile.port ?? 0;
    if (sshProfile) {
      tunnel = await openTunnel(sshProfile, profile.host ?? '', profile.port ?? 0, paths.hostKeys, ctx);
      host = '127.0.0.1';
      port = tunnel.port;
    }
    try {
      const session = await this.createSession(effective, host ?? '', port, tlsFiles);
      managed.session = session;
      managed.tunnel = tunnel;
      return session;
    } catch (error) {
      await tunnel?.close().catch(() => undefined);
      throw error;
    }
  }

  private async createSession(profile: DbProfile, host: string, port: number, tlsFiles: Awaited<ReturnType<typeof loadTlsFiles>>): Promise<DbSession> {
    if (profile.engine === 'postgres') return await createPostgresSession(profile, host, port, tlsFiles);
    if (profile.engine === 'mysql') return await createMysqlSession(profile, host, port, tlsFiles);
    if (profile.engine === 'sqlite') return await createSqliteSession(profile);
    return await createRedisSession(profile, host, port, tlsFiles);
  }

  private clearTimer(managed: ManagedConnection): void {
    if (managed.timer) clearTimeout(managed.timer);
    managed.timer = undefined;
  }

  private scheduleIdle(managed: ManagedConnection, profile: DbProfile): void {
    this.clearTimer(managed);
    if (!managed.session || managed.busy > 0 || managed.closing) return;
    managed.timer = setTimeout(() => {
      if (managed.busy === 0 && !managed.closing) void this.closeManaged(managed.name);
    }, profile.idleTimeoutMinutes * 60 * 1000);
    managed.timer.unref();
  }

  async list(ctx: ExtensionContext): Promise<ConnectionView[]> {
    const config = await loadConfig(this.agentDir, ctx.cwd, ctx.isProjectTrusted());
    return [...config.profiles.values()]
      .sort((source, target) => source.name.localeCompare(target.name))
      .map(profile => {
        const managed = this.connections.get(profile.name);
        return {
          profile: profile.name,
          engine: profile.engine,
          source: profile.source,
          host: displayHost(profile),
          readOnly: profile.readOnly,
          connected: managed?.session !== undefined && managed.tunnel?.closed !== true,
          sshProfile: profile.sshProfile,
          busy: managed?.busy ?? 0,
          lastUsedAt: managed?.lastUsedAt ?? null,
        };
      });
  }

  async disconnect(name: string): Promise<boolean> {
    if (!this.connections.has(name)) return false;
    await this.closeManaged(name);
    return true;
  }

  private async closeManaged(name: string): Promise<void> {
    const managed = this.connections.get(name);
    if (!managed) return;
    if (managed.closePromise) return await managed.closePromise;
    managed.closing = true;
    this.clearTimer(managed);
    managed.closePromise = (async () => {
      await managed.queue.catch(() => undefined);
      await managed.session?.close().catch(() => undefined);
      await managed.tunnel?.close().catch(() => undefined);
      managed.session = undefined;
      managed.tunnel = undefined;
      if (this.connections.get(name) === managed) this.connections.delete(name);
    })();
    try {
      await managed.closePromise;
    } finally {
      if (this.connections.get(name) === managed) this.connections.delete(name);
    }
  }

  async shutdown(): Promise<void> {
    const names = [...this.connections.keys()];
    for (const name of names) await this.closeManaged(name);
  }
}
