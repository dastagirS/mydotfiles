import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardStore } from './store.ts';
import { LIMITS, assignment, report, summaryPreview, taskPrompt, workerInstructions } from './protocol.ts';
import type { WorkerConfiguration } from './types.ts';

const definition = { cwd: tmpdir(), task: 'Implement assigned module', scope: ['module.js'], acceptance: ['Run the module tests'] };

function fixture(run: (store: BoardStore) => void): void {
  const path = mkdtempSync(join(tmpdir(), 'pi-board-features-'));
  const store = new BoardStore(path);
  try { run(store); }
  finally { store.close(); rmSync(path, { recursive: true, force: true }); }
}

test('verification evidence, outcome, and diagnostic round-trip while full detail remains stored', () => fixture(store => {
  const job = store.createJob(definition, 'worker-token');
  const input = {
    kind: 'result', summary: 'Tests pass with one skipped integration check', details: 'Full evidence body',
    outcome: 'partial', diagnostic: 'External service not available',
    verification: [{ criterion: 'unit tests', status: 'passed', command: 'npm test', evidence: '31 passed', artifact: 'logs/unit.txt' },
      { criterion: 'live integration', status: 'not_run', evidence: 'External service unavailable' }],
    artifacts: ['reports/verification.md'],
  };
  const expected = report(input);
  const posted = store.post(job.id, 1, expected, 'worker', 'event-verification');
  const stored = store.event(posted.id);
  assert.deepEqual(stored?.payload, expected);
  assert.equal(stored?.summary, input.summary);
  assert.equal(stored?.summary.includes('Full evidence body'), false);
  assert.equal(stored?.payload && (stored.payload as { details?: string }).details, input.details);
  assert.throws(() => report({ kind: 'result', summary: 'Bad', verification: [{ criterion: 'unit', status: 'maybe' }] }), /verification status/);
  assert.throws(() => report({ kind: 'result', summary: 'Bad', outcome: 'unknown' }), /report outcome/);
  assert.throws(() => report({ kind: 'result', summary: 'Bad', verification: [{ criterion: 'unit', status: 'passed', command: 'x'.repeat(LIMITS.brief_text + 1) }] }), /verification command/);
}));

test('assignment briefs are validated, preserved on instruct, and rendered into the worker prompt', () => {
  const configured = assignment({ ...definition, writeScopes: ['./src/app/', 'docs\\spec.md'], outputFormat: 'Concise JSON summary', verificationCommands: ['npm test'], referencePaths: ['docs/spec.md'] });
  assert.deepEqual(configured.writeScopes, ['src/app', 'docs/spec.md']);
  assert.equal(configured.outputFormat, 'Concise JSON summary');
  assert.deepEqual(configured.verificationCommands, ['npm test']);
  assert.deepEqual(configured.referencePaths, ['docs/spec.md']);
  const instructed = assignment({ task: 'Next task' }, configured);
  assert.deepEqual(instructed.writeScopes, configured.writeScopes);
  assert.equal(instructed.outputFormat, configured.outputFormat);
  assert.throws(() => assignment({ ...definition, writeScopes: ['/absolute'] }), /write scope/);
  assert.throws(() => assignment({ ...definition, writeScopes: ['../escape'] }), /write scope/);
  assert.throws(() => assignment({ ...definition, verificationCommands: Array(LIMITS.brief_entries + 1).fill('npm test') }), /verification command/);
  const prompt = taskPrompt({ id: 'job-id', definition: configured, revision: 1, state: 'starting', stage: 'assigned' });
  for (const value of ['Write scopes:', 'src/app', 'Output format:', 'Concise JSON summary', 'Verification commands:', '- npm test', 'Reference paths:', '- docs/spec.md', 'board_task', 'verification evidence']) assert.ok(prompt.includes(value), value);
  const configuration = { parentId: 'parent', jobId: 'worker', cwd: '/project' } as WorkerConfiguration;
  const instructions = workerInstructions(configuration);
  assert.match(instructions, /board_task/);
  assert.match(instructions, /verification entries/);
  assert.match(instructions, /Never hide failures/);
});

test('shared task DAG enforces dependencies, CAS, ownership, advisory scope warnings, and transitions', () => fixture(store => {
  const first = store.createJob({ ...definition, writeScopes: ['src/app'] }, 'first-token');
  const second = store.createJob({ ...definition, task: 'Second job', writeScopes: ['src/app/api'] }, 'second-token');
  const a = store.createTask({ subject: 'Build base', blockedBy: [], writeScopes: ['src/app'] });
  const b = store.createTask({ subject: 'Build API', blockedBy: [a.id], writeScopes: ['src/app/api'] });
  const c = store.createTask({ subject: 'Independent API task', blockedBy: [], writeScopes: ['src/app/api'] });
  const d = store.createTask({ subject: 'Parent-assigned task', blockedBy: [], writeScopes: [] });
  assert.equal(a.ready, true);
  assert.equal(b.ready, false);
  assert.throws(() => store.createTask({ subject: 'Bad dependency', blockedBy: ['task-missing'], writeScopes: [] }), /dependencies/);
  assert.throws(() => store.claimTask(b.id, b.revision, first.id, first.id, false), /incomplete dependencies/);
  assert.throws(() => store.completeTask(a.id, a.revision, first.id, false), /not in progress/);
  const claimedA = store.claimTask(a.id, a.revision, first.id, first.id, false);
  assert.equal(claimedA.status, 'in_progress');
  assert.equal(claimedA.ownerId, first.id);
  assert.equal(claimedA.revision, a.revision + 1);
  assert.throws(() => store.completeTask(a.id, a.revision, first.id, false), /revision changed/);
  const claimedC = store.claimTask(c.id, c.revision, second.id, second.id, false);
  assert.equal(claimedC.ownerId, second.id);
  assert.match(store.taskView(b.id)?.writeScopeWarnings.join(' ') ?? '', new RegExp(`Overlaps ${c.id} on src/app/api`));
  const status = store.status();
  assert.match(status.jobs.find(job => job.id === second.id)?.writeScopeWarnings?.[0] ?? '', new RegExp(`Overlaps job ${first.id} on src/app`));
  assert.throws(() => store.completeTask(a.id, claimedA.revision, 'wrong-worker', false), /owner or parent/);
  const completedA = store.completeTask(a.id, claimedA.revision, first.id, false);
  assert.equal(completedA.status, 'completed');
  assert.equal(store.taskView(b.id)?.ready, true);
  const claimedB = store.claimTask(b.id, b.revision, first.id, first.id, false);
  assert.match(claimedB.writeScopeWarnings.join(' '), new RegExp(`Overlaps ${c.id} on src/app/api`));
  assert.equal(claimedB.writeScopeWarnings.length, 1);
  assert.throws(() => store.releaseTask(b.id, claimedB.revision, second.id, false), /owner or parent/);
  const released = store.releaseTask(b.id, claimedB.revision, first.id, false);
  assert.equal(released.status, 'pending');
  assert.equal(released.ownerId, null);
  assert.equal(store.reopenTask(a.id, completedA.revision, first.id, false).status, 'pending');
  const assigned = store.claimTask(d.id, d.revision, first.id, 'parent', true);
  assert.equal(assigned.ownerId, first.id);
  assert.throws(() => store.claimTask(d.id, assigned.revision, 'unknown-owner', 'parent', true), /not pending/);
  const assignedSecond = store.releaseTask(d.id, assigned.revision, 'parent', true);
  assert.throws(() => store.claimTask(d.id, assignedSecond.revision, 'unknown-owner', 'parent', true), /Unknown task owner/);
  const deleted = store.deleteTask(c.id, claimedC.revision, 'parent', true);
  assert.equal(deleted.status, 'deleted');
  assert.throws(() => store.claimTask(c.id, deleted.revision, second.id, second.id, false), /Unknown task/);
  assert.throws(() => store.createTask({ subject: 'After tombstone', blockedBy: [c.id], writeScopes: [] }), /dependencies/);
}));

test('task usage exposes tokens, turns, and elapsed time without a budget cap', () => fixture(store => {
  const job = store.createJob(definition, 'usage-token');
  store.startUsage(job.id);
  assert.deepEqual({ input: store.usageFor(job.id)?.inputTokens, turns: store.usageFor(job.id)?.turns }, { input: 0, turns: 0 });
  store.recordUsage(job.id, { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, turns: 1 });
  store.recordUsage(job.id, { output: 30, turns: 1 });
  const live = store.status().jobs.find(row => row.id === job.id)?.usage;
  assert.deepEqual({ input: live?.inputTokens, output: live?.outputTokens, cacheRead: live?.cacheReadTokens, cacheWrite: live?.cacheWriteTokens, turns: live?.turns },
    { input: 100, output: 50, cacheRead: 5, cacheWrite: 2, turns: 2 });
  assert.ok((live?.elapsedMs ?? -1) >= 0);
  store.finishUsage(job.id);
  assert.ok((store.usageFor(job.id)?.elapsedMs ?? -1) >= 0);
}));

test('summary preview is bounded, marks truncation, and leaves the full stored summary intact', () => fixture(store => {
  const job = store.createJob(definition, 'preview-token');
  const full = 'x'.repeat(LIMITS.preview) + 'TAIL_SENTINEL';
  const posted = store.post(job.id, 1, { kind: 'result', summary: full, details: 'FULL_BODY_SENTINEL' }, 'worker', 'event-preview');
  const preview = summaryPreview(full);
  assert.equal(preview.summaryPreview.length, LIMITS.preview);
  assert.equal(preview.summaryPreview.includes('TAIL_SENTINEL'), false);
  assert.equal(preview.summaryTruncated, true);
  assert.deepEqual(summaryPreview('short'), { summaryPreview: 'short', summaryTruncated: false });
  assert.equal(store.event(posted.id)?.summary, full);
  assert.equal((store.event(posted.id)?.payload as { details?: string }).details, 'FULL_BODY_SENTINEL');
}));
