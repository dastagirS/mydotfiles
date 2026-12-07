import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { Component, KeybindingsManager, TUI } from '@earendil-works/pi-tui';
import dbExtension from '../index.ts';

interface CapturedTool {
  execute: (toolCallId: string, parameters: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<unknown>;
}

interface ToolOutcome {
  structuredContent?: { rows?: { [key: string]: unknown }[]; path?: string; action?: string };
}

function sqliteUrl(path: string): string {
  return `sqlite://${path}`;
}

function fakeContext(root: string, decision: 'approve' | 'deny', approvals: string[]): ExtensionContext {
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text, getBgAnsi: (_color: string) => '\u001b[48;5;236m' } as unknown as Theme;
  const tui = { terminal: { rows: 30 }, requestRender: () => undefined } as unknown as TUI;
  const keybindings = {
    matches: (data: string, binding: string) => (binding === 'tui.select.cancel' && data === '\u001b') || (binding === 'tui.select.confirm' && data === '\r'),
  } as unknown as KeybindingsManager;
  const custom = (factory: (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (value: boolean) => void) => Component): Promise<boolean> => {
    return new Promise(resolve => {
      approvals.push('approval');
      const component = factory(tui, theme, keybindings, resolve);
      component.render(80);
      component.handleInput?.(decision === 'approve' ? '\t' : '\u001b');
      if (decision === 'approve') component.handleInput?.('\r');
    });
  };
  return {
    cwd: root,
    mode: 'tui',
    hasUI: true,
    isProjectTrusted: () => false,
    ui: { custom, notify: () => undefined },
  } as unknown as ExtensionContext;
}

test('SQLite read-only and writable profiles fail closed across write shapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-security-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    const database = join(root, 'security.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const file = new DatabaseSync(database);
    file.exec("CREATE TABLE guard(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO guard(note) VALUES ('one'), ('two');");
    file.close();
    await mkdir(join(root, 'db'), { recursive: true });
    const configPath = join(root, 'db', 'config.json');
    await writeFile(configPath, JSON.stringify({ profiles: {
      ro: { url: sqliteUrl(database), readOnly: true, idleTimeoutMinutes: 2 },
      rw: { url: sqliteUrl(database), readOnly: false, idleTimeoutMinutes: 2 },
    } }), { mode: 0o600 });
    await chmod(configPath, 0o600);

    let tool: CapturedTool | undefined;
    let shutdown: (() => Promise<void>) | undefined;
    const api = {
      registerTool: (definition: CapturedTool) => { tool = definition; },
      registerCommand: () => undefined,
      on: (event: string, handler: () => Promise<void>) => { if (event === 'session_shutdown') shutdown = handler; },
    } as unknown as ExtensionAPI;
    dbExtension(api);
    assert.ok(tool);
    const signal = new AbortController().signal;
    const count = async (): Promise<number> => {
      const direct = new DatabaseSync(database, { readOnly: true });
      try { return Number((direct.prepare('SELECT count(*) AS n FROM guard').get() as { n: number }).n); } finally { direct.close(); }
    };

    const readOnlyWrites = [
      'DELETE FROM guard',
      'WITH x AS (DELETE FROM guard RETURNING *) SELECT * FROM x',
      'PRAGMA journal_mode = WAL',
      'EXPLAIN ANALYZE SELECT * FROM guard',
      'CREATE TABLE should_not_exist(id INTEGER)',
      "ATTACH DATABASE '/tmp/pi-should-not-attach.sqlite' AS attached",
      'SELECT * INTO should_not_exist FROM guard',
      'SELECT * FROM guard FOR UPDATE',
      'VACUUM',
    ];
    for (const sql of readOnlyWrites) {
      const approvals: string[] = [];
      await assert.rejects(
        () => tool?.execute('ro-write', { action: 'execute', profile: 'ro', sql }, signal, undefined, fakeContext(root, 'approve', approvals)) ?? Promise.resolve(),
        /read-only/,
        sql,
      );
      assert.deepEqual(approvals, [], `read-only must reject before approval: ${sql}`);
      assert.equal(await count(), 2, sql);
    }

    for (const action of ['query', 'export'] as const) {
      const approvals: string[] = [];
      const parameters = action === 'export' ? { action, profile: 'ro', sql: 'DELETE FROM guard', path: join(root, 'blocked.csv') } : { action, profile: 'ro', sql: 'DELETE FROM guard' };
      await assert.rejects(
        () => tool?.execute('ro-read', parameters, signal, undefined, fakeContext(root, 'approve', approvals)) ?? Promise.resolve(),
        /write tokens/,
      );
      assert.deepEqual(approvals, []);
      assert.equal(await count(), 2);
      await assert.rejects(() => stat(join(root, 'blocked.csv')), /ENOENT/);
    }

    const readOnlyReadApprovals: string[] = [];
    const readOnlyRead = await tool?.execute('ro-read-ok', { action: 'execute', profile: 'ro', sql: 'SELECT count(*) AS n FROM guard' }, signal, undefined, fakeContext(root, 'approve', readOnlyReadApprovals)) as ToolOutcome;
    assert.equal(readOnlyRead.structuredContent?.action, 'execute');
    assert.deepEqual(readOnlyReadApprovals, []);

    const denyApprovals: string[] = [];
    await assert.rejects(
      () => tool?.execute('rw-deny', { action: 'execute', profile: 'rw', sql: 'DELETE FROM guard WHERE id = 1' }, signal, undefined, fakeContext(root, 'deny', denyApprovals)) ?? Promise.resolve(),
      /denied/,
    );
    assert.equal(denyApprovals.length, 1);
    assert.equal(await count(), 2);

    const allowApprovals: string[] = [];
    await tool?.execute('rw-allow', { action: 'execute', profile: 'rw', sql: 'DELETE FROM guard WHERE id = 1' }, signal, undefined, fakeContext(root, 'approve', allowApprovals));
    assert.equal(allowApprovals.length, 1);
    assert.equal(await count(), 1);

    const rollbackApprovals: string[] = [];
    await assert.rejects(
      () => tool?.execute('rw-rollback', { action: 'execute', profile: 'rw', sql: "INSERT INTO guard(note) VALUES ('rollback'); INSERT INTO missing VALUES (1);" }, signal, undefined, fakeContext(root, 'approve', rollbackApprovals)) ?? Promise.resolve(),
      /rolled back/,
    );
    assert.equal(rollbackApprovals.length, 1);
    assert.equal(await count(), 1);

    const ddlApprovals: string[] = [];
    await assert.rejects(
      () => tool?.execute('rw-ddl', { action: 'execute', profile: 'rw', sql: 'CREATE TABLE partial(id INTEGER); INSERT INTO missing VALUES (1);' }, signal, undefined, fakeContext(root, 'approve', ddlApprovals)) ?? Promise.resolve(),
      /no such table|no such column/,
    );
    assert.equal(ddlApprovals.length, 1);
    const partial = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal((partial.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'partial'").get() as { n: number }).n, 1);
    } finally {
      partial.close();
    }

    const queryApprovals: string[] = [];
    await assert.rejects(
      () => tool?.execute('rw-query', { action: 'query', profile: 'rw', sql: 'DELETE FROM guard' }, signal, undefined, fakeContext(root, 'approve', queryApprovals)) ?? Promise.resolve(),
      /write tokens/,
    );
    assert.deepEqual(queryApprovals, []);
    assert.equal(await count(), 1);

    const exportPath = join(root, 'blocked.json');
    const exportApprovals: string[] = [];
    await assert.rejects(
      () => tool?.execute('rw-export', { action: 'export', profile: 'rw', sql: 'DELETE FROM guard', path: exportPath, format: 'json' }, signal, undefined, fakeContext(root, 'approve', exportApprovals)) ?? Promise.resolve(),
      /write tokens/,
    );
    assert.deepEqual(exportApprovals, []);
    await assert.rejects(() => readFile(exportPath), /ENOENT/);

    const noApproval: string[] = [];
    await tool?.execute('rw-read', { action: 'execute', profile: 'rw', sql: 'SELECT count(*) AS n FROM guard' }, signal, undefined, fakeContext(root, 'approve', noApproval));
    assert.deepEqual(noApproval, []);

    await shutdown?.();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
    await rm('/tmp/pi-should-not-attach.sqlite', { force: true });
  }
});
