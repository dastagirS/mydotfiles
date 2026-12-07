import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, visibleWidth, type Component, type KeybindingsManager, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from '@earendil-works/pi-tui';
import { highlightRedisLines, highlightSqlLines } from './highlight.ts';
import type { DbEngine } from './types.ts';
import { DbToolError } from './types.ts';

export interface ApprovalDetails {
  profile: string;
  engine: DbEngine;
  source: 'global' | 'project';
  target: string;
  sql: string;
  writeWords: string[];
  transactionWarning: string | undefined;
}

type Focus = 'deny' | 'allow';
type ApprovalResult = boolean | 'timeout';
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

class ApprovalComponent implements Component {
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly details: ApprovalDetails;
  private readonly done: (result: ApprovalResult) => void;
  private readonly background: string;
  private readonly timer: ReturnType<typeof setTimeout>;
  private settled = false;
  private focus: Focus = 'deny';
  private offset = 0;
  private cachedLines: string[] = [];
  private cacheKey = '';

  constructor(tui: TUI, theme: Theme, keybindings: KeybindingsManager, details: ApprovalDetails, done: (result: ApprovalResult) => void, timeoutMs: number) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.details = details;
    this.done = done;
    this.background = this.resolveBackground(theme);
    this.timer = setTimeout(() => this.finish('timeout'), timeoutMs);
    this.timer.unref();
  }

  private finish(result: ApprovalResult): void {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    this.done(result);
  }

  private resolveBackground(theme: Theme): string {
    for (const token of ['customMessageBg', 'toolPendingBg', 'selectedBg'] as const) {
      const ansi = theme.getBgAnsi(token);
      if (ansi) return ansi;
    }
    return '';
  }

  private header(width: number): string[] {
    const detail = (label: string, value: string): string => `${this.theme.fg('muted', label)} ${this.theme.fg('customMessageText', value)}`;
    const lines = [
      this.theme.fg('warning', this.theme.bold('DATABASE WRITE APPROVAL')),
      truncateToWidth(`${detail('Profile', this.details.profile)}  ${detail('Engine', this.details.engine)}  ${detail('Scope', this.details.source)}`, width),
      truncateToWidth(detail('Target', this.details.target), width),
      truncateToWidth(detail('Write', this.details.writeWords.join(', ') || 'write'), width),
    ];
    if (this.details.transactionWarning) lines.push(truncateToWidth(this.theme.fg('warning', this.details.transactionWarning), width));
    return lines;
  }

  private code(width: number): string[] {
    const key = `${width}:${this.details.engine}:${this.details.sql}`;
    if (key === this.cacheKey) return this.cachedLines;
    this.cacheKey = key;
    this.cachedLines = this.details.engine === 'redis'
      ? highlightRedisLines(this.details.sql, width, this.theme)
      : highlightSqlLines(this.details.sql, width, this.theme, this.details.engine);
    return this.cachedLines;
  }

  private footer(width: number): string[] {
    const deny = this.focus === 'deny' ? this.theme.bold(this.theme.fg('error', '▸ Deny')) : this.theme.fg('muted', '  Deny');
    const allow = this.focus === 'allow' ? this.theme.bold(this.theme.fg('success', '▸ Allow')) : this.theme.fg('muted', '  Allow');
    return [
      truncateToWidth(`${deny}     ${allow}`, width),
      truncateToWidth(this.theme.fg('muted', 'Up/Down scroll  Tab switch  Enter confirm  Esc deny'), width),
    ];
  }

  private row(text: string, width: number): string {
    return this.theme.fg('border', '│ ') + truncateToWidth(text, width, '…', true) + ' ' + this.theme.fg('border', '│');
  }

  private paint(line: string, width: number): string {
    const padded = line + ' '.repeat(Math.max(0, width - visibleWidth(line)));
    if (!this.background) return padded;
    return this.background + padded.replace(/\x1b\[(?:0|49)m/g, (reset) => reset + this.background) + '\x1b[49m';
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(20, width);
    const contentWidth = Math.max(10, safeWidth - 4);
    const header = this.header(contentWidth);
    const footer = this.footer(contentWidth);
    const code = this.code(contentWidth);
    const rows = Math.max(8, Math.min(this.tui.terminal.rows - 2, Math.floor(this.tui.terminal.rows * 0.6)));
    const bodyHeight = Math.max(1, rows - header.length - footer.length - 8);
    this.offset = Math.min(this.offset, Math.max(0, code.length - bodyHeight));
    const body = Array.from({ length: bodyHeight }, (_, index) => code[this.offset + index] ?? '');
    const counter = code.length > bodyHeight
      ? this.theme.fg('muted', `lines ${this.offset + 1}-${this.offset + body.length} of ${code.length}`)
      : this.theme.fg('muted', `lines 1-${code.length} of ${code.length}`);
    const top = this.theme.fg('border', `┌${'─'.repeat(safeWidth - 2)}┐`);
    const bottom = this.theme.fg('border', `└${'─'.repeat(safeWidth - 2)}┘`);
    const divider = this.row(this.theme.fg('borderMuted', '─'.repeat(contentWidth)), contentWidth);
    return [
      top,
      ...header.map((line) => this.row(line, contentWidth)),
      this.row('', contentWidth),
      divider,
      this.row('', contentWidth),
      ...body.map((line) => this.row(line, contentWidth)),
      this.row('', contentWidth),
      this.row(counter, contentWidth),
      this.row('', contentWidth),
      ...footer.map((line) => this.row(line, contentWidth)),
      bottom,
    ].map((line) => this.paint(line, safeWidth));
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, 'tui.select.cancel') || matchesKey(data, 'escape')) {
      this.finish(false);
      return;
    }
    if (this.keybindings.matches(data, 'tui.select.confirm') || matchesKey(data, 'enter')) {
      this.finish(this.focus === 'allow');
      return;
    }
    if (matchesKey(data, 'tab') || matchesKey(data, 'right') || matchesKey(data, 'shift+tab') || matchesKey(data, 'left')) {
      this.focus = this.focus === 'deny' ? 'allow' : 'deny';
      this.tui.requestRender();
      return;
    }
    const page = Math.max(3, this.tui.terminal.rows - 12);
    if (matchesKey(data, 'down')) this.offset += 1;
    else if (matchesKey(data, 'up')) this.offset -= 1;
    else if (matchesKey(data, 'pageDown')) this.offset += page;
    else if (matchesKey(data, 'pageUp')) this.offset -= page;
    else if (matchesKey(data, 'home')) this.offset = 0;
    else if (matchesKey(data, 'end')) this.offset = Math.max(0, this.cachedLines.length - 1);
    else return;
    this.offset = Math.max(0, this.offset);
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== 'wheel') return undefined;
    this.offset = Math.max(0, this.offset + (event.wheelDelta ?? 0));
    this.tui.requestRender();
    return { handled: true };
  }

  invalidate(): void {
    this.cacheKey = '';
    this.cachedLines = [];
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

export async function showApproval(ctx: ExtensionContext, details: ApprovalDetails, timeoutMs = APPROVAL_TIMEOUT_MS): Promise<boolean> {
  if (ctx.mode !== 'tui' || !ctx.hasUI) throw new DbToolError('permission', 'Write approval requires an interactive Pi TUI.');
  let component: ApprovalComponent | undefined;
  try {
    const result = await ctx.ui.custom<ApprovalResult>(
      (tui, theme, keybindings, done) => {
        component = new ApprovalComponent(tui, theme, keybindings, details, done, timeoutMs);
        return component;
      },
      { overlay: true, overlayOptions: { anchor: 'center', width: '60%', maxHeight: '90%', margin: 1 }, blocked: { kind: 'permission', message: 'Review database write' } },
    );
    if (result === 'timeout') throw new DbToolError('timeout', `Write approval timed out after ${Math.ceil(timeoutMs / 1000)} seconds. Nothing was executed.`);
    return result === true;
  } catch (error) {
    if (error instanceof DbToolError) throw error;
    throw new DbToolError('permission', `Write approval was not completed: ${error instanceof Error ? error.message : 'unknown error'}`);
  } finally {
    component?.dispose();
  }
}
