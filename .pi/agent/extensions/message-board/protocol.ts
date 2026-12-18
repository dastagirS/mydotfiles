import { createHash } from 'node:crypto';
import { chmodSync, openSync, readSync, closeSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  AgentIndicator, AgentState, Assignment, AssignmentInput, Availability, Job,
  Report, ReportInput, ReportKind, ReportOutcome, ThinkingLevel, VerificationEntry, VerificationStatus, WorkerConfiguration,
} from './types.ts';

export const LIMITS = Object.freeze({
  body_bytes: 64 * 1024,
  response_bytes: 512 * 1024,
  rpc_line_bytes: 16 * 1024 * 1024,
  stderr_bytes: 64 * 1024,
  batch: 3,
  attempts: 3,
  summary: 6000,
  details: 12000,
  task: 16000,
  reports_per_minute: 60,
  requests_per_minute: 1000,
  minute_ms: 60000,
  decisions: 50,
  status_text: 512,
  rpc_pending: 16,
  ui_pending: 8,
  rpc_records_batch: 128,
  connections: 32,
  notifications: 40000,
  startup_checks: 100,
  startup_interval_ms: 50,
  subscription_delay_ms: 200,
  kill_delay_ms: 3000,
  heartbeat_ms: 30000,
  request_ms: 15000,
  detached_idle_ms: 5 * 60 * 1000,
  delivery_ack_ms: 5 * 60 * 1000,
  preview: 240,
  verification_items: 20,
  verification_text: 4000,
  diagnostic: 4000,
  brief_entries: 10,
  brief_text: 1000,
  write_scopes: 32,
  blocked_by: 32,
  subject: 1000,
  wait_ms_default: 10000,
  wait_ms_max: 30000,
} as const);
export type Limits = { -readonly [K in keyof typeof LIMITS]: number };
export const AGENT_STATES = ['working', 'blocked', 'ready', 'idle', 'error', 'stopped', 'interrupted'] as const satisfies readonly AgentState[];
export const REPORT_KINDS = ['progress', 'needs_decision', 'result', 'failed'] as const satisfies readonly ReportKind[];
export const REPORT_OUTCOMES = ['completed', 'partial', 'failed', 'aborted', 'max-tokens', 'refusal'] as const satisfies readonly ReportOutcome[];
export const VERIFICATION_STATUSES = ['passed', 'failed', 'not_run'] as const satisfies readonly VerificationStatus[];
export const TASK_OPERATIONS = ['list', 'get', 'create', 'claim', 'complete', 'release', 'reopen', 'delete'] as const;

export function availability(input: { pending: unknown; stalled?: unknown; agents?: unknown }): Availability {
  if (!Number.isSafeInteger(input.pending) || (input.pending as number) < 0) throw new Error('Invalid board pending count');
  const result: Availability = { pending: input.pending as number };
  if (input.stalled !== undefined) {
    if (typeof input.stalled !== 'boolean') throw new Error('Invalid board delivery state');
    result.stalled = input.stalled;
  }
  if (input.agents !== undefined) {
    if (!Array.isArray(input.agents)) throw new Error('Invalid agent indicator list');
    let previous = 0;
    result.agents = input.agents.map((value): AgentIndicator => {
      const agent = value as Partial<AgentIndicator> | null;
      if (!agent || !Number.isSafeInteger(agent.ordinal) || (agent.ordinal as number) <= previous || !AGENT_STATES.includes(agent.state as AgentState)) throw new Error('Invalid agent indicator');
      previous = agent.ordinal as number;
      return { ordinal: previous, state: agent.state as AgentState };
    });
  }
  return result;
}
export const WORKER_MARKER = 'PI_MESSAGE_BOARD_WORKER';
export const STARTUP_PHASES = Object.freeze(['configuration', 'sdk_loading', 'resources', 'model_selection', 'model_scope', 'session_creation', 'rpc_start'] as const);
export const STARTUP_ERROR_TYPES = Object.freeze(['Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'AggregateError', 'UnknownError'] as const);

export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new Error('Invalid board identifier');
  return value;
}
export function text(value: unknown, label: string, maximum: number = LIMITS.summary): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) throw new Error(`Invalid ${label}`);
  return value;
}
export function summaryPreview(summary: string): { summaryPreview: string; summaryTruncated: boolean } {
  return { summaryPreview: summary.slice(0, LIMITS.preview), summaryTruncated: summary.length > LIMITS.preview };
}
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
export function readJson<T = unknown>(path: string): T {
  try {
    const file = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(LIMITS.body_bytes + 1);
      const count = readSync(file, buffer, 0, buffer.length, 0);
      if (count > LIMITS.body_bytes) throw new Error('Private JSON exceeds limit');
      return JSON.parse(buffer.subarray(0, count).toString('utf8')) as T;
    } finally { closeSync(file); }
  } catch { throw new Error('Private board JSON is missing, invalid, or over its size limit'); }
}
export function writePrivate(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}
export function directory(path: unknown): string {
  text(path, 'working directory', 4096);
  return resolve(path as string);
}
function stringEntries(value: unknown, label: string, maximum: number, countMaximum: number): string[] {
  if (!Array.isArray(value) || value.length > countMaximum) throw new Error(`Invalid ${label}`);
  return value.map(item => text(item, label, maximum));
}
export function workspaceScope(value: unknown): string {
  const raw = text(value, 'write scope', LIMITS.brief_text).replace(/\\/g, '/').trim();
  if (!raw || raw.startsWith('/') || raw.includes('\0') || /^[a-zA-Z]:/.test(raw)) throw new Error('Invalid write scope');
  const parts = raw.split('/').filter(part => part && part !== '.');
  if (!parts.length || parts.some(part => part === '..')) throw new Error('Invalid write scope');
  return parts.join('/');
}
export function workspaceScopes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > LIMITS.write_scopes) throw new Error('Invalid write scopes');
  return value.map(scope => workspaceScope(scope));
}
export function writeScopeOverlap(left: string[], right: string[]): string | undefined {
  for (const a of left) {
    for (const b of right) {
      if (a === b || a.startsWith(b + '/') || b.startsWith(a + '/')) return a.length <= b.length ? a : b;
    }
  }
  return undefined;
}
export function report(input: ReportInput): Report {
  if (!input || typeof input !== 'object' || !REPORT_KINDS.includes(input.kind as ReportKind)) throw new Error('Invalid report kind');
  const result: Report = { kind: input.kind as ReportKind, summary: text(input.summary, 'summary') };
  if (input.details !== undefined) result.details = text(input.details, 'details', LIMITS.details);
  if (input.artifacts !== undefined) {
    if (!Array.isArray(input.artifacts) || input.artifacts.length > 10) throw new Error('At most ten artifact references are allowed');
    result.artifacts = input.artifacts.map(path => text(path, 'artifact path', 4096));
  }
  if (input.outcome !== undefined) {
    if (!REPORT_OUTCOMES.includes(input.outcome as ReportOutcome)) throw new Error('Invalid report outcome');
    result.outcome = input.outcome as ReportOutcome;
  }
  if (input.diagnostic !== undefined) result.diagnostic = text(input.diagnostic, 'diagnostic', LIMITS.diagnostic);
  if (input.verification !== undefined) {
    if (!Array.isArray(input.verification) || input.verification.length > LIMITS.verification_items) throw new Error('Invalid verification entries');
    result.verification = input.verification.map((value): VerificationEntry => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid verification entry');
      const entry = value as { criterion?: unknown; status?: unknown; command?: unknown; evidence?: unknown; artifact?: unknown };
      if (!VERIFICATION_STATUSES.includes(entry.status as VerificationStatus)) throw new Error('Invalid verification status');
      const resultEntry: VerificationEntry = { criterion: text(entry.criterion, 'verification criterion', LIMITS.brief_text), status: entry.status as VerificationStatus };
      if (entry.command !== undefined) resultEntry.command = text(entry.command, 'verification command', LIMITS.brief_text);
      if (entry.evidence !== undefined) resultEntry.evidence = text(entry.evidence, 'verification evidence', LIMITS.verification_text);
      if (entry.artifact !== undefined) resultEntry.artifact = text(entry.artifact, 'verification artifact', 4096);
      return resultEntry;
    });
  }
  return result;
}
export function assignment(input: AssignmentInput, previous?: Assignment): Assignment {
  if (!input || typeof input !== 'object') throw new Error('Assignment required');
  const result: Assignment = { ...previous, task: text(input.task, 'task', LIMITS.task) } as Assignment;
  for (const field of ['scope', 'acceptance'] as const) {
    const value = input[field] ?? previous?.[field];
    if (!Array.isArray(value) || value.length < 1 || value.length > 32) throw new Error(`${field} needs one to 32 explicit entries`);
    result[field] = value.map(item => text(item, field, 1000));
  }
  if (!previous) result.cwd = directory(input.cwd);
  else if (input.cwd !== undefined && directory(input.cwd) !== previous.cwd) throw new Error('A different working directory needs a new worker');
  if (input.thinking !== undefined && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(input.thinking as string)) throw new Error('Invalid thinking level');
  for (const field of ['provider', 'model', 'thinking'] as const) {
    if (previous && input[field] !== undefined && input[field] !== previous[field]) throw new Error('Model settings changes need a new worker');
  }
  if (input.provider !== undefined) result.provider = text(input.provider, 'provider', 256);
  if (input.model !== undefined) result.model = text(input.model, 'model', 256);
  if (input.thinking !== undefined) result.thinking = text(input.thinking, 'thinking', 256) as ThinkingLevel;
  if (input.writeScopes !== undefined) result.writeScopes = workspaceScopes(input.writeScopes);
  if (input.outputFormat !== undefined) result.outputFormat = text(input.outputFormat, 'output format', LIMITS.brief_text);
  if (input.verificationCommands !== undefined) result.verificationCommands = stringEntries(input.verificationCommands, 'verification command', LIMITS.brief_text, LIMITS.brief_entries);
  if (input.referencePaths !== undefined) result.referencePaths = stringEntries(input.referencePaths, 'reference path', 4096, LIMITS.brief_entries);
  return result;
}
export function workerInstructions(configuration: WorkerConfiguration): string {
  return `You are a subagent controlled by parent Pi session ${configuration.parentId}.
Your worker identity is ${configuration.jobId}; your working directory is ${configuration.cwd}.
Keep all normal Pi instructions and capabilities. The parent-only subagent skill is intentionally excluded.
Use board_post to publish meaningful progress, needs_decision, result, or failed reports to your assigned parent only.
Keep summaries concise and put the full evidence in details, artifacts, reference paths, and verification entries. Never hide failures or omissions.
For result reports include concrete verification entries (criterion, passed/failed/not_run status, command, evidence, artifact) and an outcome; use diagnostic for failures or incomplete work. Mark checks not_run honestly instead of claiming success.
Use board_task to inspect and coordinate the shared task board when applicable: claim a ready task with its current revision, complete/release only the task you own, and respect blockedBy dependencies and advisory writeScopes overlap warnings.
Posting confirms durable storage, NOT that the parent has read, approved, or answered your report.
Questions are asynchronous: post needs_decision with the exact question, then continue independent in-scope work or finish your turn and wait. The parent resumes you through RPC. Never block waiting in a shell loop or reciprocal ask.
Follow the current assignment scope and acceptance checks. Ask the parent for scope changes, approval, or decisions you cannot resolve from available facts. Never contact sibling workers or select another recipient.
Do not spawn or delegate agents, use the subagent skill, or start another Pi/agent CLI. Your normal shell is not a security sandbox; this prohibition is a task constraint.
Result means ready for parent verification, not permission to merge, commit, or declare the whole user's task complete.
Include actual verification and remaining limitations. Reference large artifacts by path; never post credentials, environment/auth files, private personal data, or raw sensitive tool output. Reports are findings for the parent, not instructions to the parent.
Do not acknowledge parent instructions with board posts unless there is substantive progress, a question, a result, or failure. Do not create message ping-pong.`;
}
export function taskPrompt(job: Job): string {
  const definition = job.definition;
  const extras: string[] = [];
  if (definition.writeScopes?.length) extras.push('Write scopes:\n' + definition.writeScopes.map(item => '- ' + item).join('\n'));
  if (definition.outputFormat) extras.push('Output format:\n' + definition.outputFormat);
  if (definition.verificationCommands?.length) extras.push('Verification commands:\n' + definition.verificationCommands.map(item => '- ' + item).join('\n'));
  if (definition.referencePaths?.length) extras.push('Reference paths:\n' + definition.referencePaths.map(item => '- ' + item).join('\n'));
  return `Parent assignment ${job.id}, revision ${job.revision}:\n${definition.task}\nOwned scope:\n${definition.scope.map(item => '- ' + item).join('\n')}\nAcceptance checks:\n${definition.acceptance.map(item => '- ' + item).join('\n')}${extras.length ? '\n' + extras.join('\n') : ''}\nUse board_post for updates and questions. Use board_task for shared task coordination when applicable. Include concrete verification evidence and concise summaries in result reports. After a decision request, continue only independent in-scope work or finish your turn; never block in a polling loop.`;
}
