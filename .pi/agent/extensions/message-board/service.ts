import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { BoardStore } from './store.ts';
import { LIMITS, STARTUP_ERROR_TYPES, STARTUP_PHASES, TASK_OPERATIONS, WORKER_MARKER, assignment, digest, identifier, readJson, report, taskPrompt, text, workerInstructions, workspaceScopes, writePrivate } from './protocol.ts';
import type { BoardConfig, CommandBody, CommandResult, EventRecord, Job, RpcCommand, RpcRecord, RpcUiRequest, WorkerConfiguration } from './types.ts';

interface WorkerState {
  id: string;
  process: import('node:child_process').ChildProcess;
  pending: Map<string, string>;
  ui: Map<string, RpcUiRequest>;
  decoder: StringDecoder;
  buffer: string;
  stderrBytes: number;
  draining: boolean;
  cancelled: boolean;
}
interface Consumer { id: string; response: import('node:http').ServerResponse; }
interface Waiter { check: () => boolean; resolve: () => void; timer: NodeJS.Timeout | undefined; }

const boardPath = process.argv[2];
if (!boardPath) throw new Error('Board directory required');
process.umask(0o077);
const configuration = readJson<BoardConfig>(join(boardPath, 'config.json'));
const extensionPath = join(dirname(fileURLToPath(import.meta.url)), 'index.ts');
const store = new BoardStore(boardPath);
const workers = new Map<string, WorkerState>();
const lifetimes = new Set<NodeJS.Timeout>();
const waiters = new Set<Waiter>();
let consumer: Consumer | undefined;
let closing = false;
let lastParentMs = Date.now();
let windowStartedMs = Date.now();
let windowRequests = 0;

function wakeWaiters(): void {
  for (const waiter of [...waiters]) {
    try {
      if (waiter.check()) waiter.resolve();
    } catch {
      waiter.resolve();
    }
  }
}
function notify(): void {
  wakeWaiters();
  if (!consumer || consumer.response.destroyed || consumer.response.writableEnded) return;
  if (consumer.response.writableLength > LIMITS.body_bytes) {
    consumer.response.destroy();
    return;
  }
  consumer.response.write(JSON.stringify({ type: 'available', ...store.availability() }) + '\n');
}
function runtimeEvent(jobId: string, kind: string, summary: string, payload: object = {}, eventId?: string): { id: string; sequence: number; duplicate: boolean } {
  const job = store.job(jobId);
  if (!job) throw new Error('Unknown worker');
  const result = store.post(jobId, job.revision, { kind, summary }, 'runtime', eventId, payload);
  notify();
  return result;
}
for (const job of store.recover()) {
  store.updateJob(job.id, { state: 'interrupted' });
  store.dismissUnansweredDecisions(job.id);
  runtimeEvent(job.id, 'interrupted', 'Coordinator restarted; previous RPC control was lost. Work was not automatically replayed.', {}, 'recovery-' + job.id + '-' + job.revision);
}

function sendRpc(worker: WorkerState, command: RpcCommand): string {
  if (!worker.process.stdin?.writable || worker.pending.size >= LIMITS.rpc_pending) throw new Error('Worker RPC is unavailable or its command queue is full');
  const id = randomUUID();
  if (command.type !== 'extension_ui_response') worker.pending.set(id, command.type);
  const data = JSON.stringify({ id, ...command }) + '\n';
  if (Buffer.byteLength(data) > LIMITS.body_bytes) throw new Error('Worker command exceeds limit');
  worker.process.stdin.write(data, error => {
    if (error) {
      worker.pending.delete(id);
      try { runtimeEvent(worker.id, 'rpc_error', 'Worker command could not be delivered; inspect status before retrying.'); }
      catch { stop(1); }
    }
  });
  return id;
}
function usageCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) return 0;
  return Math.floor(value);
}
function rpcRecord(worker: WorkerState, record: RpcRecord): void {
  if (record.type === 'response') {
    worker.pending.delete(record.id);
    if (record.success === false) {
      if (record.command === 'startup') {
        const phase = STARTUP_PHASES.includes(record.startupPhase as typeof STARTUP_PHASES[number]) ? record.startupPhase : 'unknown';
        const errorType = STARTUP_ERROR_TYPES.includes(record.errorType as typeof STARTUP_ERROR_TYPES[number]) ? record.errorType : 'UnknownError';
        const errorCode = typeof record.errorCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(record.errorCode) ? record.errorCode : undefined;
        store.updateJob(worker.id, { state: 'error', stage: 'startup_failed' });
        runtimeEvent(worker.id, 'startup_failed', `Worker initialization failed during ${phase} (${errorType}); inspect private diagnostics. No automatic retry.`,
          { phase, errorType, ...(errorCode ? { errorCode } : {}), stderrPath: join(boardPath, 'workers', worker.id, 'stderr.log') });
      } else {
        store.updateJob(worker.id, { state: 'error' });
        runtimeEvent(worker.id, 'rpc_error', 'Worker RPC command was rejected. Inspect the worker session; no automatic retry.');
      }
    }
  } else if (record.type === 'agent_start' && !worker.cancelled) {
    store.updateJob(worker.id, { state: 'working' });
    notify();
  } else if (record.type === 'agent_settled' && !worker.cancelled) {
    const job = store.updateJob(worker.id, { state: 'idle' });
    if (!['result_reported', 'needs_decision', 'failed'].includes(job.stage)) {
      runtimeEvent(worker.id, 'worker_idle', 'Worker became idle without a result or decision request. This is not proof the task succeeded.');
    }
    notify();
  } else if (record.type === 'message_end') {
    if (record.message?.role === 'assistant') {
      const usage = record.message.usage;
      store.recordUsage(worker.id, {
        input: usageCount(usage?.input), output: usageCount(usage?.output),
        cacheRead: usageCount(usage?.cacheRead), cacheWrite: usageCount(usage?.cacheWrite),
      });
    }
  } else if (record.type === 'turn_end') {
    store.recordUsage(worker.id, { turns: 1 });
  } else if (record.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(record.method)) {
    if (worker.ui.size >= LIMITS.ui_pending || Buffer.byteLength(JSON.stringify(record)) > LIMITS.body_bytes) throw new Error('Worker UI request limit exceeded');
    worker.ui.set(record.id, record);
    runtimeEvent(worker.id, 'needs_decision', 'Worker extension needs ' + record.method + ': ' + String(record.title ?? '').slice(0, 1000), { rpcUi: record });
  }
}
function drain(worker: WorkerState): void {
  if (worker.draining || worker.process.exitCode !== null) return;
  worker.draining = true;
  try {
    for (let index = 0; index < LIMITS.rpc_records_batch; index += 1) {
      const end = worker.buffer.indexOf('\n');
      if (end < 0) break;
      const line = worker.buffer.slice(0, end).replace(/\r$/, '');
      worker.buffer = worker.buffer.slice(end + 1);
      if (line) rpcRecord(worker, JSON.parse(line) as RpcRecord);
    }
  } catch {
    worker.cancelled = true;
    try {
      store.updateJob(worker.id, { state: 'error' });
      runtimeEvent(worker.id, 'rpc_error', 'Worker emitted invalid or unsupported RPC output; it was stopped safely.');
    } catch { stop(1); }
    worker.process.kill('SIGTERM');
  } finally {
    worker.draining = false;
    if (worker.buffer.includes('\n') && !worker.cancelled) setImmediate(() => drain(worker));
  }
}
function boardPort(): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Board server did not expose a TCP address');
  return address.port;
}
function promptFits(job: Job): boolean {
  return Buffer.byteLength(JSON.stringify({ id: '0'.repeat(36), type: 'prompt', message: taskPrompt(job) }) + '\n') <= LIMITS.body_bytes;
}
function launch(job: Job, token: string, packageRoot: string): void {
  if (!promptFits(job)) throw new Error('Worker prompt exceeds the RPC command size limit');
  const prompt: RpcCommand = { type: 'prompt', message: taskPrompt(job) };
  const path = join(boardPath, 'workers', job.id);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const workerConfig: WorkerConfiguration = {
    jobId: job.id, parentId: configuration.parentId, cwd: job.definition.cwd,
    agentDir: configuration.agentDir, packageRoot,
    extensionPath, url: 'http://127.0.0.1:' + boardPort(), token,
    provider: job.definition.provider, model: job.definition.model, thinking: job.definition.thinking,
    sessionDir: join(path, 'sessions'), umask: configuration.umask,
  };
  writePrivate(join(path, 'worker.json'), workerConfig);
  writeFileSync(join(path, 'instructions.md'), workerInstructions(workerConfig), { mode: 0o600 });
  const child = spawn(process.execPath, [join(dirname(extensionPath), 'worker.ts'), join(path, 'worker.json')], {
    cwd: job.definition.cwd,
    env: { ...process.env, PI_CODING_AGENT_DIR: configuration.agentDir, [WORKER_MARKER]: join(path, 'worker.json') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const worker: WorkerState = { id: job.id, process: child, pending: new Map(), ui: new Map(), decoder: new StringDecoder('utf8'), buffer: '', stderrBytes: 0, draining: false, cancelled: false };
  let launched = false;
  try {
    workers.set(job.id, worker);
    store.startUsage(job.id);
    child.stdout.on('data', chunk => {
      worker.buffer += worker.decoder.write(chunk);
      if (Buffer.byteLength(worker.buffer) > LIMITS.rpc_line_bytes) {
        cancelOrStop(job.id, 'Worker RPC output exceeded its bounded buffer');
        return;
      }
      drain(worker);
    });
    child.stderr.on('data', chunk => {
      if (worker.stderrBytes >= LIMITS.stderr_bytes) return;
      const remaining = LIMITS.stderr_bytes - worker.stderrBytes;
      const bytes = chunk.subarray(0, remaining);
      worker.stderrBytes += bytes.length;
      try { appendFileSync(join(path, 'stderr.log'), bytes, { mode: 0o600 }); }
      catch { cancelOrStop(job.id, 'Could not preserve private worker diagnostics'); }
    });
    child.on('error', () => {
      if (!launched) return;
      try {
        store.updateJob(job.id, { state: 'error' });
        runtimeEvent(job.id, 'failed', 'Could not start the worker process.');
      } catch { stop(1); }
    });
    child.on('close', (code, signal) => {
      if (!launched) return;
      workers.delete(job.id);
      try {
        store.finishUsage(job.id);
        const previous = store.job(job.id);
        const state = worker.cancelled ? 'cancelled' : 'exited';
        store.updateJob(job.id, { state });
        if (state !== 'cancelled') store.dismissUnansweredDecisions(job.id);
        if (!closing && previous?.stage !== 'startup_failed') runtimeEvent(job.id, state, `Worker process ${state}; exit=${code}, signal=${signal ?? 'none'}.`, { stderrPath: join(path, 'stderr.log') });
      } catch { stop(1); }
    });
    child.stdin.on('error', () => {});
    sendRpc(worker, prompt);
    launched = true;
  } catch (error) {
    workers.delete(job.id);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    throw error;
  }
}
function cancelOrStop(jobId: string, reason: string): void {
  try { cancel(jobId, reason); }
  catch { stop(1); }
}
function cancel(jobId: string, reason = 'Cancelled by parent'): void {
  const worker = workers.get(jobId);
  if (!worker) throw new Error('Worker is not controlled by this service; no PID was guessed');
  worker.cancelled = true;
  worker.ui.clear();
  store.updateJob(jobId, { state: 'cancelling' });
  store.dismissUnansweredDecisions(jobId);
  worker.process.kill('SIGTERM');
  const escalation = setTimeout(() => {
    if (worker.process.exitCode === null && worker.process.signalCode === null) worker.process.kill('SIGKILL');
    lifetimes.delete(escalation);
  }, LIMITS.kill_delay_ms);
  lifetimes.add(escalation);
  runtimeEvent(jobId, 'cancellation_requested', reason + '; already completed side effects are not rolled back.');
}
function rpcUiOf(payload: unknown): RpcUiRequest | undefined {
  if (!payload || typeof payload !== 'object' || !('rpcUi' in payload)) return undefined;
  const value = (payload as { rpcUi?: unknown }).rpcUi;
  if (!value || typeof value !== 'object') return undefined;
  const ui = value as { id?: unknown; method?: unknown; title?: unknown; options?: unknown };
  if (typeof ui.id !== 'string' || typeof ui.method !== 'string') return undefined;
  const options = Array.isArray(ui.options) ? ui.options.filter((option): option is string => typeof option === 'string') : undefined;
  return { id: ui.id, method: ui.method, title: ui.title, options };
}
function respond(event: EventRecord, answer: string): void {
  const worker = workers.get(event.job_id);
  const job = store.job(event.job_id);
  if (!worker || worker.cancelled || !job || job.revision !== event.revision) throw new Error('Worker unavailable or request belongs to an old assignment');
  const rpcUi = rpcUiOf(event.payload);
  if (rpcUi) {
    const original = worker.ui.get(rpcUi.id);
    if (!original) throw new Error('Interactive request is no longer pending');
    const response: RpcCommand = { type: 'extension_ui_response', id: original.id };
    if (original.method === 'confirm') {
      if (!['true', 'false'].includes(answer)) throw new Error('Confirmation answer must be true or false');
      response.confirmed = answer === 'true';
    } else {
      if (original.method === 'select' && !original.options?.includes(answer)) throw new Error('Answer is not a listed option');
      response.value = answer;
    }
    sendRpc(worker, response);
    worker.ui.delete(original.id);
  } else {
    sendRpc(worker, { type: 'prompt', message: `Parent response to event ${event.id}:\n${answer}`, streamingBehavior: 'steer' });
  }
  store.answer(event.id, answer);
  if (job.stage === 'needs_decision') store.updateJob(job.id, { stage: 'assigned' });
  notify();
}

function commandBody(value: unknown): CommandBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Command object required');
  const action = (value as { action?: unknown }).action;
  if (typeof action !== 'string') throw new Error('Command action required');
  return value as CommandBody;
}
function stringList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.batch || value.some(item => typeof item !== 'string')) throw new Error('Acknowledge a bounded delivered batch');
  return value as string[];
}
function identifierList(value: unknown, label: string, maximum: number): string[] {
  if (!Array.isArray(value) || value.length > maximum) throw new Error(`Invalid ${label}`);
  return value.map(item => identifier(item));
}
function waitTimeout(value: unknown): number {
  if (value === undefined) return LIMITS.wait_ms_default;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > LIMITS.wait_ms_max) throw new Error('Invalid wait timeout');
  return value as number;
}
function taskResult(operation: string, fields: CommandBody, actor: string, parent: boolean): CommandResult {
  if (operation === 'list') return { tasks: store.taskViews() };
  if (!parent && fields.ownerId !== undefined) throw new Error('Workers cannot assign task ownership');
  if (operation === 'create') {
    const subject = text(fields.subject, 'task subject', LIMITS.subject);
    const details = fields.details === undefined ? undefined : text(fields.details, 'task details', LIMITS.details);
    const blockedBy = identifierList(fields.blockedBy ?? [], 'blockedBy', LIMITS.blocked_by);
    const writeScopes = fields.writeScopes === undefined ? [] : workspaceScopes(fields.writeScopes);
    return { task: store.createTask({ subject, details, blockedBy, writeScopes }) };
  }
  const taskId = identifier(fields.taskId);
  if (operation === 'get') {
    const task = store.taskView(taskId);
    if (!task) throw new Error('Unknown task');
    return { task };
  }
  const expectedRevision = fields.expectedRevision;
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) throw new Error('Task revision required');
  const ownerId = parent && fields.ownerId !== undefined ? identifier(fields.ownerId) : (parent ? 'parent' : actor);
  if (operation === 'claim') return { task: store.claimTask(taskId, expectedRevision as number, ownerId, actor, parent) };
  if (operation === 'complete') return { task: store.completeTask(taskId, expectedRevision as number, actor, parent) };
  if (operation === 'release') return { task: store.releaseTask(taskId, expectedRevision as number, actor, parent) };
  if (operation === 'reopen') return { task: store.reopenTask(taskId, expectedRevision as number, actor, parent) };
  if (operation === 'delete') return { task: store.deleteTask(taskId, expectedRevision as number, actor, parent) };
  throw new Error('Unknown task action');
}
async function waitForJob(body: CommandBody): Promise<CommandResult> {
  const jobId = identifier(body.jobId);
  const initial = store.job(jobId);
  if (!initial) throw new Error('Unknown worker');
  const timeoutMs = waitTimeout(body.timeoutMs);
  const before = { state: initial.state, stage: initial.stage, revision: initial.revision, sequence: store.latestSequence(jobId) };
  const changed = () => {
    const job = store.job(jobId);
    return !job || job.state !== before.state || job.stage !== before.stage || job.revision !== before.revision || store.latestSequence(jobId) !== before.sequence;
  };
  const snapshot = (): CommandResult => {
    const jobStatus = store.jobStatus(jobId);
    return jobStatus ? { timedOut: false, jobStatus } : { timedOut: false };
  };
  if (changed()) return snapshot();
  return new Promise<CommandResult>(resolve => {
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      waiters.delete(waiter);
      if (timer) { clearTimeout(timer); lifetimes.delete(timer); }
      try { resolve(timedOut ? { timedOut: true } : snapshot()); }
      catch { resolve({ timedOut: true }); }
    };
    const waiter: Waiter = { check: changed, resolve: () => finish(false), timer: undefined };
    waiter.timer = setTimeout(() => finish(true), timeoutMs);
    timer = waiter.timer;
    lifetimes.add(waiter.timer);
    waiters.add(waiter);
  });
}

async function command(actor: string, body: CommandBody): Promise<CommandResult> {
  if (actor !== 'parent') {
    const job = store.job(actor);
    if (body.action === 'context') return { job };
    if (body.action === 'task') {
      if (typeof body.operation !== 'string' || !TASK_OPERATIONS.includes(body.operation as typeof TASK_OPERATIONS[number])) throw new Error('Unknown task action');
      if (!job) throw new Error('Unknown worker');
      return taskResult(body.operation, body, actor, false);
    }
    if (body.action !== 'post') throw new Error('Workers may only read their assignment and post to their parent; delegation and peer messaging are forbidden');
    if (body.to !== undefined || body.parentId !== undefined || body.jobId !== undefined) throw new Error('Worker report recipients and identities are fixed by the service');
    if (!Number.isSafeInteger(body.revision) || (body.revision as number) < 1) throw new Error('Assignment revision required');
    const eventId = identifier(body.eventId);
    const result = store.post(actor, body.revision as number, report(body), 'worker', eventId);
    notify();
    return { ...result, delivery: 'durably_queued', parentId: configuration.parentId };
  }
  lastParentMs = Date.now();
  if (body.action === 'status') return { ...store.status(), parentId: configuration.parentId, cwd: configuration.cwd };
  if (body.action === 'task') {
    if (typeof body.operation !== 'string' || !TASK_OPERATIONS.includes(body.operation as typeof TASK_OPERATIONS[number])) throw new Error('Unknown task action');
    return taskResult(body.operation, body, 'parent', true);
  }
  if (body.action === 'wait') return waitForJob(body);
  if (body.action === 'claim') {
    const consumerId = identifier(body.consumer);
    if (!consumer || consumer.id !== consumerId) throw new Error('Attach a parent consumer before claiming');
    if (body.notify !== undefined && typeof body.notify !== 'boolean') throw new Error('Invalid claim notification flag');
    return { events: store.claim(consumerId, body.notify === true) };
  }
  if (body.action === 'ack') {
    const consumerId = identifier(body.consumer);
    if (!consumer || consumer.id !== consumerId) throw new Error('Parent consumer is not active');
    const ids = stringList(body.ids);
    store.acknowledge(consumerId, ids);
    notify();
    return { acknowledged: ids };
  }
  if (body.action === 'release') {
    const consumerId = identifier(body.consumer);
    if (!consumer || consumer.id !== consumerId) throw new Error('Parent consumer is not active');
    if (body.ids !== undefined) store.releaseFailed(consumerId, stringList(body.ids));
    else store.release(consumerId);
    return { released: consumerId };
  }
  if (body.action === 'read') {
    const eventId = identifier(body.eventId);
    const event = store.event(eventId);
    if (!event) throw new Error('Unknown board event');
    return { event, untrusted: true };
  }
  if (body.action === 'retry') { store.retry(); notify(); return { retryEnabled: true }; }
  const commandId = identifier(body.commandId);
  const fingerprint = digest(JSON.stringify(body));
  const remembered = store.remembered(commandId, fingerprint);
  if (remembered) return remembered;
  let result: CommandResult;
  if (body.action === 'delegate') {
    const definition = assignment(body);
    const taskKey = body.taskKey === undefined ? digest(JSON.stringify(definition)) : identifier(body.taskKey);
    const existing = store.findTask(taskKey);
    if (existing) {
      if (JSON.stringify(existing.definition) !== JSON.stringify(definition)) throw new Error('Task key already belongs to a different assignment');
      result = { accepted: true, duplicate: true, jobId: existing.id, revision: existing.revision, cwd: existing.definition.cwd };
      store.remember(commandId, fingerprint, result);
      return result;
    }
    const packageRoot = body.packageRoot === undefined ? configuration.packageRoot : text(body.packageRoot, 'package root', 4096);
    if (!statSync(definition.cwd).isDirectory()) throw new Error('Worker cwd must be an existing directory; workspaces are managed separately');
    const draft: Job = { id: '0'.repeat(36), definition, revision: 1, state: 'starting', stage: 'assigned' };
    if (!promptFits(draft)) throw new Error('Worker prompt exceeds the RPC command size limit');
    const token = randomBytes(32).toString('hex');
    const job = store.createJob(definition, token, taskKey);
    result = { accepted: true, jobId: job.id, revision: job.revision, cwd: definition.cwd };
    try {
      store.remember(commandId, fingerprint, result);
      launch(job, token, packageRoot);
      notify();
    }
    catch {
      store.updateJob(job.id, { state: 'error' });
      runtimeEvent(job.id, 'failed', 'Worker startup failed; inspect board status. No automatic re-launch.');
    }
    return result;
  }
  if (body.action === 'respond') {
    const eventId = identifier(body.eventId);
    const event = store.event(eventId);
    if (!event || event.kind !== 'needs_decision') throw new Error('Respond to a decision event from this board');
    const answer = text(body.answer, 'answer', LIMITS.task);
    if (event.answer !== null) {
      if (event.answer !== answer) throw new Error('Decision already answered differently');
      return { alreadyAnswered: event.id };
    }
    result = { accepted: true, eventId: event.id };
    store.remember(commandId, fingerprint, result);
    try { respond(event, answer); }
    catch (error) { store.failCommand(commandId); throw error; }
  } else if (body.action === 'instruct') {
    const jobId = identifier(body.jobId);
    const job = store.job(jobId);
    const worker = workers.get(jobId);
    if (!job || !worker || worker.cancelled || job.state !== 'idle') throw new Error('Wait for the worker idle state before assigning a new task');
    if (job.stage === 'needs_decision' || store.hasUnresolvedDecision(job.id, job.revision)) throw new Error('Answer or cancel the pending decision before assigning a new task');
    const definition = assignment(body, job.definition);
    const draft: Job = { ...job, definition, revision: job.revision + 1 };
    if (!promptFits(draft)) throw new Error('Worker prompt exceeds the RPC command size limit');
    const next = store.updateJob(job.id, { definition, revision: job.revision + 1, state: 'working', stage: 'assigned' });
    result = { accepted: true, jobId: job.id, revision: next.revision };
    store.remember(commandId, fingerprint, result);
    try { sendRpc(worker, { type: 'prompt', message: taskPrompt(next) }); notify(); }
    catch (error) { store.failCommand(commandId); store.updateJob(job.id, { state: 'error' }); throw error; }
  } else if (body.action === 'steer') {
    const jobId = identifier(body.jobId);
    const job = store.job(jobId);
    const worker = workers.get(jobId);
    if (!job || !worker || worker.cancelled) throw new Error('Worker is not controlled by this service');
    if (job.state !== 'working') throw new Error('Steer requires a working worker; wait for idle then instruct');
    const message = text(body.message, 'steer message', LIMITS.task);
    result = { steered: jobId };
    store.remember(commandId, fingerprint, result);
    try { sendRpc(worker, { type: 'steer', message }); notify(); }
    catch (error) { store.failCommand(commandId); throw error; }
  } else if (body.action === 'interrupt') {
    const jobId = identifier(body.jobId);
    const job = store.job(jobId);
    const worker = workers.get(jobId);
    if (!job || !worker || worker.cancelled) throw new Error('Worker is not controlled by this service');
    result = { interrupted: jobId };
    store.remember(commandId, fingerprint, result);
    try { sendRpc(worker, { type: 'abort' }); notify(); }
    catch (error) { store.failCommand(commandId); throw error; }
  } else if (body.action === 'cancel') {
    const jobId = identifier(body.jobId);
    result = { cancellationRequested: jobId };
    store.remember(commandId, fingerprint, result);
    try { cancel(jobId); }
    catch (error) { store.failCommand(commandId); throw error; }
  } else throw new Error('Unknown parent action');
  return result;
}

function reply(response: import('node:http').ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}
const server = http.createServer(async (incoming: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => {
  try {
    if (closing) return reply(response, 503, { error: 'Board is stopping' });
    if (Date.now() - windowStartedMs >= LIMITS.minute_ms) { windowStartedMs = Date.now(); windowRequests = 0; }
    if (++windowRequests > LIMITS.requests_per_minute) return reply(response, 429, { error: 'Board request rate limit reached' });
    const token = incoming.headers.authorization?.replace(/^Bearer /, '');
    if (!token || token.length > 256) return reply(response, 403, { error: 'Board capability required' });
    const actor = digest(token) === digest(configuration.token) ? 'parent' : store.authenticate(token);
    if (!actor) return reply(response, 403, { error: 'Unknown board capability' });
    if (incoming.method === 'GET' && incoming.url?.startsWith('/events?')) {
      if (actor !== 'parent') return reply(response, 403, { error: 'Only parent can consume board updates' });
      const id = identifier(new URL(incoming.url, 'http://127.0.0.1').searchParams.get('consumer'));
      if (consumer) return reply(response, 409, { error: 'This board already has a live parent consumer' });
      consumer = { id, response };
      response.on('error', () => response.destroy());
      response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      notify();
      response.on('close', () => {
        if (consumer?.id === id) {
          consumer = undefined;
          try { store.release(id); } catch { stop(1); }
        }
      });
      return;
    }
    if (incoming.method !== 'POST' || incoming.url !== '/command') return reply(response, 404, { error: 'Unknown board endpoint' });
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of incoming) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      if (size > LIMITS.body_bytes) return reply(response, 413, { error: 'Board command size limit exceeded' });
      parts.push(bytes);
    }
    const body = commandBody(JSON.parse(Buffer.concat(parts).toString('utf8')));
    reply(response, 200, await command(actor, body));
  } catch (error) {
    const failure = error as Error & { code?: string; errcode?: number };
    let message = error instanceof Error && !('code' in error) ? error.message : 'Board operation failed; inspect coordinator state and storage before retrying';
    if (failure.code === 'ERR_SQLITE_ERROR') {
      message = 'Board SQLite operation failed. Inspect schema/storage and existing jobs before retrying; safely stop/reinitialize with current extension code to check/apply schema migration. Preserve board history.';
      try {
        const code = Number.isSafeInteger(failure.errcode) ? failure.errcode : 'unknown';
        const diagnostic = `Board SQLite request failed [code=ERR_SQLITE_ERROR; sqlite=${code}]. No request data logged.\n`;
        const logPath = join(boardPath, 'service.log');
        if ((statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(diagnostic) > LIMITS.stderr_bytes) message += ' Diagnostic capacity reached; existing service.log was retained.';
        else {
          appendFileSync(logPath, diagnostic, { mode: 0o600 });
          message += ' A sanitized diagnostic was saved to service.log.';
        }
      } catch { message += ' The private diagnostic could not be saved; check storage permissions/capacity.'; }
    }
    reply(response, 400, { error: message });
  }
});
server.headersTimeout = 5000;
server.requestTimeout = LIMITS.wait_ms_max + 5000;
server.maxConnections = LIMITS.connections;
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Board server did not expose a TCP address');
  writePrivate(join(boardPath, 'endpoint.json'), { url: 'http://127.0.0.1:' + address.port, pid: process.pid });
});
function stop(code: number): void {
  if (closing) return;
  closing = true;
  process.exitCode = code;
  for (const waiter of [...waiters]) { try { waiter.resolve(); } catch {} }
  for (const timer of lifetimes) clearTimeout(timer);
  for (const worker of workers.values()) {
    worker.cancelled = true;
    worker.process.kill('SIGTERM');
  }
  if (consumer) consumer.response.end();
  server.closeAllConnections();
  server.close();
  const escalation = setTimeout(() => {
    for (const worker of workers.values()) {
      if (worker.process.exitCode === null && worker.process.signalCode === null) worker.process.kill('SIGKILL');
    }
    store.close();
  }, LIMITS.kill_delay_ms);
  escalation.unref();
}
const idle = setInterval(() => {
  if (consumer && !consumer.response.destroyed && !consumer.response.writableEnded) {
    try { consumer.response.write(JSON.stringify({ type: 'ping' }) + '\n'); }
    catch { consumer.response.destroy(); }
  }
  if (!consumer && !workers.size && Date.now() - lastParentMs > LIMITS.detached_idle_ms) stop(0);
}, LIMITS.heartbeat_ms);
lifetimes.add(idle);
server.on('error', () => stop(1));
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
