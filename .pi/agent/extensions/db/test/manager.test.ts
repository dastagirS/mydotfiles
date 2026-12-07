import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { DbManager } from '../manager.ts';

function context(cwd: string): ExtensionContext {
  return {
    cwd,
    mode: 'rpc',
    hasUI: true,
    isProjectTrusted: () => false,
    ui: { notify: () => undefined },
  } as unknown as ExtensionContext;
}

test('manager lazily opens, serializes, and disconnects a SQLite profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-manager-'));
  try {
    const database = join(root, 'local.sqlite');
    const databaseUrl = `sqlite://${database}`;
    const { DatabaseSync } = await import('node:sqlite');
    const file = new DatabaseSync(database);
    file.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t(name) VALUES (\'a\'), (\'b\');');
    file.close();
    const configDir = join(root, 'db');
    await mkdir(configDir, { recursive: true });
    const configPath = join(configDir, 'config.json');
    await writeFile(configPath, JSON.stringify({ profiles: { local: { url: databaseUrl, readOnly: false, idleTimeoutMinutes: 2 } } }), { mode: 0o600 });
    await chmod(configPath, 0o600);
    const manager = new DbManager(root);
    const ctx = context(root);
    assert.equal((await manager.list(ctx))[0]?.connected, false);
    const rows = await manager.run('local', ctx, async session => await session.queryPage('SELECT * FROM t ORDER BY id', 1, new AbortController().signal));
    assert.deepEqual(rows.rows, [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
    assert.equal((await manager.list(ctx))[0]?.connected, true);
    const first = manager.run('local', ctx, async session => await session.queryPage('SELECT 1 AS n', 1, new AbortController().signal));
    const second = manager.run('local', ctx, async session => await session.queryPage('SELECT 2 AS n', 1, new AbortController().signal));
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.rows[0]?.n, 1);
    assert.equal(two.rows[0]?.n, 2);
    assert.equal(await manager.disconnect('local'), true);
    assert.equal((await manager.list(ctx))[0]?.connected, false);
    assert.equal(await manager.disconnect('local'), false);
    await manager.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
