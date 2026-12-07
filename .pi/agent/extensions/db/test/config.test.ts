import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configPaths, loadConfig, resolveSecret } from '../config.ts';

const TLS = { caFile: '/etc/ssl/ca.pem' };

async function writeConfig(path: string, value: unknown, mode = 0o600): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(value), { mode });
  await chmod(path, mode);
}

function sqliteUrl(path: string): string {
  return `sqlite://${path}`;
}

test('loads and merges global and trusted project profiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-config-'));
  try {
    const paths = configPaths(root, root);
    await writeConfig(paths.global, {
      sshProfiles: { bastion: { host: 'bastion', username: 'deploy', auth: { type: 'password', password: '${SSH_PASSWORD}' } } },
      profiles: {
        prod: { url: 'postgresql://app:${DB_PASSWORD}@db.internal:5432/app?ssl=true', tls: TLS },
      },
    });
    await writeConfig(paths.project, {
      profiles: { prod: { url: 'postgresql://app:${DB_PASSWORD}@project-db:5432/app?ssl=true' } },
    });
    const config = await loadConfig(root, root, true);
    assert.equal(config.profiles.get('prod')?.host, 'project-db');
    assert.equal(config.profiles.get('prod')?.source, 'project');
    assert.equal(config.profiles.get('prod')?.password, '${DB_PASSWORD}');
    assert.equal(config.sshProfiles.get('bastion')?.source, 'global');
    assert.equal(config.profiles.get('prod')?.readOnly, true);
    assert.equal(config.profiles.get('prod')?.idleTimeoutMinutes, 5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ignores untrusted project config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-config-'));
  try {
    const paths = configPaths(root, root);
    await writeConfig(paths.global, { profiles: { prod: { url: sqliteUrl(join(root, 'db.sqlite')) } } });
    await writeConfig(paths.project, { profiles: { prod: { url: sqliteUrl(join(root, 'other.sqlite')) } } });
    const config = await loadConfig(root, root, false);
    assert.equal(config.profiles.get('prod')?.path, join(root, 'db.sqlite'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects insecure global permissions and project inline secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-config-'));
  try {
    const paths = configPaths(root, root);
    await writeConfig(paths.global, { profiles: { local: { url: sqliteUrl(join(root, 'db.sqlite')) } } }, 0o644);
    await assert.rejects(() => loadConfig(root, root, true), /mode 0600/);
    await writeConfig(paths.global, {});
    await writeConfig(paths.project, { profiles: { prod: { url: 'postgresql://app:secret@db/app', tls: TLS } } });
    await assert.rejects(() => loadConfig(root, root, true), /environment reference/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('allows optional TLS only for loopback or SSH profiles and validates bounds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-config-'));
  try {
    const paths = configPaths(root, root);
    await writeConfig(paths.global, { profiles: { prod: { url: 'postgresql://app@db/app' } } });
    await assert.rejects(() => loadConfig(root, root, false), /tls is required/);
    await writeConfig(paths.global, { profiles: { prod: { url: 'postgresql://app@db/app', tls: TLS, idleTimeoutMinutes: 1 } } });
    await assert.rejects(() => loadConfig(root, root, false), /idleTimeoutMinutes/);
    await writeConfig(paths.global, { profiles: { prod: { url: 'postgresql://app@127.0.0.1/app' } } });
    const loopback = await loadConfig(root, root, false);
    assert.equal(loopback.profiles.get('prod')?.tls, undefined);
    await writeConfig(paths.global, {
      sshProfiles: { bastion: { host: 'bastion', username: 'deploy', auth: { type: 'privateKey', privateKeyPath: '/home/me/.ssh/id_ed25519' } } },
      profiles: { prod: { url: 'postgresql://app@127.0.0.1/app', sshProfile: 'bastion' } },
    });
    const tunneled = await loadConfig(root, root, false);
    assert.equal(tunneled.profiles.get('prod')?.tls, undefined);
    await writeConfig(paths.global, {
      sshProfiles: { bastion: { host: 'bastion', username: 'deploy', auth: { type: 'privateKey', privateKeyPath: '/home/me/.ssh/id_ed25519' } } },
      profiles: { infloso: { url: 'jdbc:postgresql://postgres@localhost:5432/mydb', passwordFile: '/home/me/db-password', sshProfile: 'bastion' } },
    });
    const jdbc = await loadConfig(root, root, false);
    assert.equal(jdbc.profiles.get('infloso')?.host, 'localhost');
    assert.equal(jdbc.profiles.get('infloso')?.port, 5432);
    assert.equal(jdbc.profiles.get('infloso')?.database, 'mydb');
    assert.equal(jdbc.profiles.get('infloso')?.username, 'postgres');
    assert.equal(jdbc.profiles.get('infloso')?.tls, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parses URL TLS flags and password files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-config-'));
  try {
    const paths = configPaths(root, root);
    await writeConfig(paths.global, { profiles: {
      implicit: { url: 'postgresql://app@db/app?ssl=true' },
      explicit: { url: 'postgresql://app@db/app', tls: TLS },
      rediss: { url: 'rediss://default:secret@redis/0' },
      passwordFile: { url: 'postgresql://app@db/app', passwordFile: '/home/me/db-password', tls: TLS },
    } });
    const config = await loadConfig(root, root, false);
    assert.deepEqual(config.profiles.get('implicit')?.tls, {});
    assert.equal(config.profiles.get('explicit')?.tls?.caFile, TLS.caFile);
    assert.deepEqual(config.profiles.get('rediss')?.tls, {});
    assert.equal(config.profiles.get('passwordFile')?.passwordFile, '/home/me/db-password');
    await assert.rejects(async () => {
      await writeConfig(paths.global, { profiles: { conflict: { url: 'postgresql://app@db/app?ssl=false', tls: TLS } } });
      await loadConfig(root, root, false);
    }, /disables TLS/);
    await assert.rejects(async () => {
      await writeConfig(paths.global, { profiles: { both: { url: 'postgresql://app:secret@db/app', passwordFile: '/home/me/db-password' } } });
      await loadConfig(root, root, false);
    }, /both a URL password and passwordFile/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('accepts a padded SHA256 host key and resolves env secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-config-'));
  try {
    const path = configPaths(root, root).global;
    await writeConfig(path, {
      sshProfiles: { bastion: { host: 'bastion', username: 'deploy', auth: { type: 'password', password: '${SSH_PASSWORD}' }, hostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } },
    });
    const config = await loadConfig(root, root, false);
    assert.match(config.sshProfiles.get('bastion')?.hostKey ?? '', /^SHA256:/);
    process.env.PI_DB_TEST_SECRET = 'value';
    assert.equal(resolveSecret('${PI_DB_TEST_SECRET}', 'test'), 'value');
    delete process.env.PI_DB_TEST_SECRET;
    assert.throws(() => resolveSecret('${PI_DB_TEST_MISSING}', 'test'), /unset environment variable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
