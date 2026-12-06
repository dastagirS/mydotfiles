import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  AgentIndicator, AgentState, Assignment, AssignmentInput, Availability, Job,
  Report, ReportInput, ReportKind, ThinkingLevel, WorkerConfiguration,
} from './types.ts';

export const LIMITS = Object.freeze({
  body_bytes: 64 * 1024,
  response_bytes: 512 * 1024,
  rpc_line_bytes: 16 * 1024 * 1024,
  stderr_bytes: 64 * 1024,
  events: 10000,
  jobs: 32,
  workers: 4,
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
  subscription_attempts: 3,
  subscription_delay_ms: 200,
  kill_delay_ms: 3000,
  heartbeat_ms: 30000,
  request_ms: 15000,
  worker_ms: 30 * 60 * 1000,
  service_ms: 24 * 60 * 60 * 1000,
  detached_idle_ms: 5 * 60 * 1000,
} as const);
export type Limits = { -readonly [K in keyof typeof LIMITS]: number };
export const AGENT_STATES = ['working', 'blocked', 'ready', 'idle', 'error', 'stopped', 'interrupted'] as const satisfies readonly AgentState[];
export const REPORT_KINDS = ['progress', 'needs_decision', 'result', 'failed'] as const satisfies readonly ReportKind[];

export function availability(input: { pending: unknown; stalled?: unknown; agents?: unknown }): Availability {
  if (!Number.isSafeInteger(input.pending) || (input.pending as number) < 0 || (input.pending as number) > LIMITS.events) throw new Error('Invalid board pending count');
  const result: Availability = { pending: input.pending as number };
  if (input.stalled !== undefined) {
    if (typeof input.stalled !== 'boolean') throw new Error('Invalid board delivery state');
    result.stalled = input.stalled;
  }
  if (input.agents !== undefined) {
    if (!Array.isArray(input.agents) || input.agents.length > LIMITS.jobs) throw new Error('Invalid agent indicator list');
    let previous = 0;
    result.agents = input.agents.map((value): AgentIndicator => {
      const agent = value as Partial<AgentIndicator> | null;
      if (!agent || !Number.isSafeInteger(agent.ordinal) || (agent.ordinal as number) <= previous || (agent.ordinal as number) > LIMITS.jobs || !AGENT_STATES.includes(agent.state as AgentState)) throw new Error('Invalid agent indicator');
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
}
export function directory(path: unknown): string {
  text(path, 'working directory', 4096);
  return resolve(path as string);
}
export function report(input: ReportInput): Report {
  if (!input || typeof input !== 'object' || !REPORT_KINDS.includes(input.kind as ReportKind)) throw new Error('Invalid report kind');
  const result: Report = { kind: input.kind as ReportKind, summary: text(input.summary, 'summary') };
  if (input.details !== undefined) result.details = text(input.details, 'details', LIMITS.details);
  if (input.artifacts !== undefined) {
    if (!Array.isArray(input.artifacts) || input.artifacts.length > 10) throw new Error('At most ten artifact references are allowed');
    result.artifacts = input.artifacts.map(path => text(path, 'artifact path', 4096));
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
  return result;
}
export function workerInstructions(configuration: WorkerConfiguration): string {
  return `You are a subagent controlled by parent Pi session ${configuration.parentId}.
Your worker identity is ${configuration.jobId}; your working directory is ${configuration.cwd}.
Keep all normal Pi instructions and capabilities. The parent-only subagent skill is intentionally excluded.
Use board_post to publish meaningful progress, needs_decision, result, or failed reports to your assigned parent only.
Posting confirms durable storage, NOT that the parent has read, approved, or answered your report.
Questions are asynchronous: post needs_decision with the exact question, then continue independent in-scope work or finish your turn and wait. The parent resumes you through RPC. Never block waiting in a shell loop or reciprocal ask.
Follow the current assignment scope and acceptance checks. Ask the parent for scope changes, approval, or decisions you cannot resolve from available facts. Never contact sibling workers or select another recipient.
Do not spawn or delegate agents, use the subagent skill, or start another Pi/agent CLI. Your normal shell is not a security sandbox; this prohibition is a task constraint.
Result means ready for parent verification, not permission to merge, commit, or declare the whole user's task complete.
Include actual verification and remaining limitations. Reference large artifacts by path; never post credentials, environment/auth files, private personal data, or raw sensitive tool output.
Do not acknowledge parent instructions with board posts unless there is substantive progress, a question, a result, or failure. Do not create message ping-pong.`;
}
export function taskPrompt(job: Job): string {
  return `Parent assignment ${job.id}, revision ${job.revision}:\n${job.definition.task}\nOwned scope:\n${job.definition.scope.map(item => '- ' + item).join('\n')}\nAcceptance checks:\n${job.definition.acceptance.map(item => '- ' + item).join('\n')}\nUse board_post for updates and questions. After a decision request, continue only independent in-scope work or finish your turn; never block in a polling loop.`;
}
