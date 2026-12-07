import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { Component, KeybindingsManager, TUI, TuiMouseEvent } from '@earendil-works/pi-tui';
import { showApproval, type ApprovalDetails } from '../approval.ts';
import { DbToolError } from '../types.ts';

const details: ApprovalDetails = {
  profile: 'prod',
  engine: 'postgres',
  source: 'global',
  target: 'db.internal:5432 via bastion',
  sql: 'DELETE FROM users WHERE id = 1;',
  writeWords: ['DELETE'],
  transactionWarning: undefined,
};

function context(inputs: string[], rendered: string[], mouseEvents: TuiMouseEvent[] = [], onResult?: (value: unknown) => void): ExtensionContext {
  const background = '\u001b[48;5;236m';
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    getBgAnsi: (_color: string) => background,
  } as unknown as Theme;
  const tui = {
    terminal: { rows: 30 },
    requestRender: () => undefined,
  } as unknown as TUI;
  const keybindings = {
    matches: (data: string, binding: string) => (binding === 'tui.select.cancel' && data === '\u001b') || (binding === 'tui.select.confirm' && data === '\r'),
  } as unknown as KeybindingsManager;
  const custom = (factory: (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (value: unknown) => void) => Component): Promise<unknown> => {
    return new Promise(resolve => {
      const finish = (value: unknown): void => { onResult?.(value); resolve(value); };
      const component = factory(tui, theme, keybindings, finish);
      for (const event of mouseEvents) component.handleMouse?.(event);
      rendered.push(...component.render(80));
      for (const input of inputs) component.handleInput?.(input);
    });
  };
  return { mode: 'tui', hasUI: true, ui: { custom } } as unknown as ExtensionContext;
}

test('approval defaults to deny and requires an explicit allow', async () => {
  const rendered: string[] = [];
  assert.equal(await showApproval(context(['\r'], rendered), details), false);
  assert.match(rendered.join('\n'), /DATABASE WRITE APPROVAL/);
  assert.match(rendered.join('\n'), /DELETE FROM users/);
  assert.ok(rendered[0]?.startsWith('\u001b[48;5;236m'));
  assert.match(rendered.join('\n'), /┌─+┐/);
  assert.equal(rendered.length, 18, 'approval keeps a fixed height independent of SQL length');
});

test('mouse wheel scrolls the query body', async () => {
  const rendered: string[] = [];
  const longDetails = { ...details, sql: Array.from({ length: 30 }, (_, index) => `SELECT ${index + 1};`).join('\n') };
  const wheel = { type: 'wheel', wheelDelta: 3 } as TuiMouseEvent;
  assert.equal(await showApproval(context(['\u001b'], rendered, [wheel]), longDetails), false);
  assert.match(rendered.join('\n'), /SELECT 4;/);
});

test('approval allows after tab then enter and escape denies', async () => {
  assert.equal(await showApproval(context(['\t', '\r'], []), details), true);
  assert.equal(await showApproval(context(['\u001b'], []), details), false);
});

test('approval timeout is a timeout error, not deny or allow', async () => {
  let result: unknown;
  await assert.rejects(
    () => showApproval(context([], [], [], value => { result = value; }), details, 10),
    (error) => error instanceof DbToolError && error.code === 'timeout' && /timed out/.test(error.message),
  );
  assert.equal(result, 'timeout');
});

test('non-interactive approval fails closed', async () => {
  const ctx = { mode: 'rpc', hasUI: true, ui: { custom: () => Promise.resolve(true) } } as unknown as ExtensionContext;
  await assert.rejects(() => showApproval(ctx, details), /interactive Pi TUI/);
});
