import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { Component, KeybindingsManager, TUI } from '@earendil-works/pi-tui';
import dbExtension from '../index.ts';

interface CapturedTool {
  name: string;
  exposure?: string;
  execute: (toolCallId: string, parameters: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<unknown>;
}

interface CapturedCommand {
  handler: (args: string | undefined, ctx: ExtensionContext) => Promise<void>;
}

interface ToolOutcome {
  structuredContent?: { rows?: { [key: string]: unknown }[]; items?: { [key: string]: unknown }[]; path?: string; shown?: number; profile?: string; connected?: boolean };
}

function fakeContext(cwd: string, approve: boolean, notifications: string[]): ExtensionContext {
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text, getBgAnsi: (_color: string) => '\u001b[48;5;236m' } as unknown as Theme;
  const tui = { terminal: { rows: 30 }, requestRender: () => undefined } as unknown as TUI;
  const keybindings = {
    matches: (data: string, binding: string) => (binding === 'tui.select.cancel' && data === '\u001b') || (binding === 'tui.select.confirm' && data === '\r'),
  } as unknown as KeybindingsManager;
  const custom = (factory: (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (value: boolean) => void) => Component): Promise<boolean> => {
    return new Promise(resolve => {
      const component = factory(tui, theme, keybindings, resolve);
      component.render(80);
      component.handleInput?.(approve ? '\t' : '\u001b');
      if (approve) component.handleInput?.('\r');
    });
  };
  return {
    cwd,
    mode: 'tui',
    hasUI: true,
    isProjectTrusted: () => false,
    ui: { custom, notify: (message: string) => notifications.push(message) },
  } as unknown as ExtensionContext;
}

test('db tool and slash commands operate end to end on SQLite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-db-tool-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    const database = join(root, 'tool.sqlite');
    const databaseUrl = `sqlite://${database}`;
    const { DatabaseSync } = await import('node:sqlite');
    const file = new DatabaseSync(database);
    file.exec('CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users(name) VALUES (\'a\'), (\'b\');');
    file.close();
    await mkdir(join(root, 'db'), { recursive: true });
    const configPath = join(root, 'db', 'config.json');
    await writeFile(configPath, JSON.stringify({ profiles: {
      local: { url: databaseUrl, readOnly: false, idleTimeoutMinutes: 2 },
      locked: { url: databaseUrl, readOnly: true, idleTimeoutMinutes: 2 },
    } }), { mode: 0o600 });
    await chmod(configPath, 0o600);

    let tool: CapturedTool | undefined;
    let command: CapturedCommand | undefined;
    let shutdown: (() => Promise<void>) | undefined;
    const api = {
      registerTool: (definition: CapturedTool) => { tool = definition; },
      registerCommand: (_name: string, definition: CapturedCommand) => { command = definition; },
      on: (event: string, handler: () => Promise<void>) => { if (event === 'session_shutdown') shutdown = handler; },
    } as unknown as ExtensionAPI;
    dbExtension(api);
    assert.ok(tool);
    assert.ok(command);
    assert.equal(tool.exposure, 'codemode');
    const notifications: string[] = [];
    const ctx = fakeContext(root, true, notifications);

    const query = await tool.execute('q', { action: 'query', profile: 'local', sql: 'SELECT * FROM users ORDER BY id', page: 1 }, new AbortController().signal, undefined, ctx) as ToolOutcome;
    assert.deepEqual(query.structuredContent?.rows, [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);

    const deniedCtx = fakeContext(root, false, notifications);
    await assert.rejects(() => tool?.execute('w', { action: 'execute', profile: 'locked', sql: 'DELETE FROM users' }, new AbortController().signal, undefined, deniedCtx) ?? Promise.resolve(), /read-only/);
    await assert.rejects(() => tool?.execute('w', { action: 'execute', profile: 'local', sql: 'DELETE FROM users' }, new AbortController().signal, undefined, deniedCtx) ?? Promise.resolve(), /denied/);
    await tool.execute('r', { action: 'execute', profile: 'locked', sql: 'SELECT count(*) AS n FROM users' }, new AbortController().signal, undefined, ctx);
    assert.deepEqual((await tool.execute('q2', { action: 'query', profile: 'local', sql: 'SELECT count(*) AS n FROM users' }, new AbortController().signal, undefined, ctx) as ToolOutcome).structuredContent?.rows, [{ n: 2 }]);

    const pragma = await tool.execute('p', { action: 'query', profile: 'local', sql: 'PRAGMA table_info(users)' }, new AbortController().signal, undefined, ctx) as ToolOutcome;
    assert.equal(pragma.structuredContent?.rows?.some(row => row.name === 'name'), true);
    const explained = await tool.execute('x', { action: 'query', profile: 'local', sql: 'EXPLAIN SELECT * FROM users' }, new AbortController().signal, undefined, ctx) as ToolOutcome;
    assert.equal((explained.structuredContent?.rows?.length ?? 0) > 0, true);
    await assert.rejects(() => tool?.execute('xa', { action: 'query', profile: 'local', sql: 'EXPLAIN ANALYZE SELECT * FROM users' }, new AbortController().signal, undefined, ctx) ?? Promise.resolve(), /write tokens/);

    const executed = await tool.execute('w2', { action: 'execute', profile: 'local', sql: "INSERT INTO users(name) VALUES ('c');" }, new AbortController().signal, undefined, ctx) as ToolOutcome;
    assert.equal(executed.structuredContent?.rows, undefined);

    const exportResult = await tool.execute('e', { action: 'export', profile: 'local', sql: 'SELECT * FROM users ORDER BY id', page: 1, format: 'json' }, new AbortController().signal, undefined, ctx) as ToolOutcome;
    assert.ok(exportResult.structuredContent?.path);
    assert.equal(JSON.parse(await readFile(exportResult.structuredContent.path ?? '', 'utf8')).length, 3);

    const inspected = await tool.execute('i', { action: 'inspect', profile: 'local', target: 'tables' }, new AbortController().signal, undefined, ctx) as ToolOutcome;
    assert.equal(inspected.structuredContent?.items?.some(item => item.name === 'users'), true);

    await command.handler('list', ctx);
    await command.handler('status', ctx);
    await command.handler('disconnect local', ctx);
    assert.equal(notifications.some(message => message.includes('local')), true);
    await shutdown?.();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
