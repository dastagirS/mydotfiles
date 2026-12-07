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

test('loads and merges global and trusted project profiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-config-'));
  try {
    const paths = configPaths(root, root);
    await writeConfig(paths.global, {
      sshProfiles: { bastion: { host: 'bastion', username: 'deploy', auth: { type: 'password', password: '${SSH_PASSWORD}' } } },
      profiles: {
        prod: { engine: 'postgres', host: 'db.internal', username: 'app', password: '${DB_PASSWORD}', tls: TLS },
      },
    });
    await writeConfig(paths.project, {
      profiles: { prod: { engine: 'postgres', host: 'project-db', username: 'app', password: '${DB_PASSWORD}', tls: TLS } },
    });
    const config = await loadConfig(root, root, true);
    assert.equal(config.profiles.get('prod')?.host, 'project-db');
    assert.equal(config.profiles.get('prod')?.source, 'project');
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
    await writeConfig(paths.global, { profiles: { prod: { engine: 'sqlite', path: join(root, 'db.sqlite') } } });
    await writeConfig(paths.project, { profiles: { prod: { engine: 'sqlite', path: join(root, 'other.sqlite') } } });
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
    await writeConfig(paths.global, { profiles: { local: { engine: 'sqlite', path: join(root, 'db.sqlite') } } }, 0o644);
    await assert.rejects(() => loadConfig(root, root, true), /mode 0600/);
    await writeConfig(paths.global, {});
    await writeConfig(paths.project, { profiles: { prod: { engine: 'postgres', host: 'db', username: 'app', password: 'secret', tls: TLS } } });
    await assert.rejects(() => loadConfig(root, root, true), /environment reference/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('requires TLS for network databases and validates bounds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-config-'));
  try {
    const paths = configPaths(root, root);
    await writeConfig(paths.global, { profiles: { prod: { engine: 'postgres', host: 'db', username: 'app' } } });
    await assert.rejects(() => loadConfig(root, root, false), /tls is required/);
    await writeConfig(paths.global, {
      profiles: { prod: { engine: 'postgres', host: 'db', username: 'app', tls: TLS, idleTimeoutMinutes: 1 } },
    });
    await assert.rejects(() => loadConfig(root, root, false), /idleTimeoutMinutes/);
    await writeConfig(paths.global, { profiles: { prod: { engine: 'postgres', host: '127.0.0.1', username: 'app' } } });
    const config = await loadConfig(root, root, false);
    assert.equal(config.profiles.get('prod')?.tls, undefined);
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
