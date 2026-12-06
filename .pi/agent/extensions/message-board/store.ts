import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { LIMITS, digest, type Limits } from './protocol.ts';
import type { AgentState, Assignment, Availability, BoardStatus, ClaimedEvent, CommandResult, EventRecord, Job, JobStage, JobState, Report } from './types.ts';

const SCHEMA_VERSION = 1;
const SCHEMA_BUSY_MS = 3000;
const SCHEMA_ATTEMPTS_MAX = 3;
const SCHEMA_RETRY_MS = 25;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const LEGACY_JOB_COLUMNS = ['id', 'token_hash', 'definition', 'revision', 'state', 'stage'];
const JOBS_SCHEMA = `id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, token_hash TEXT NOT NULL UNIQUE,
  definition TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, stage TEXT NOT NULL`;

interface JobRow {
  id: string;
  definition: string;
  revision: number;
  state: JobState;
  stage: JobStage;
}

interface LegacyJobRow {
  original_rowid: number;
  id: string;
  token_hash: string;
  revision: number;
  state: JobState;
  stage: JobStage;
  definition: string | null;
}

interface EventRow extends Omit<EventRecord, 'payload'> {
  payload: string;
}

interface CommandRow {
  id: string;
  fingerprint: string;
  result: string;
}

interface SchemaColumn {
  name: string;
  notnull: number;
}

export class BoardSchemaError extends Error {
  constructor(message: string) { super(message); this.name = 'BoardSchemaError'; }
}

function enableWal(database: DatabaseSync): void {
  const deadline = performance.now() + SCHEMA_BUSY_MS;
  const waiter = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  // Concurrent DELETE-to-WAL transitions can fail immediately despite busy_timeout; no data writes have begun.
  for (let attempt = 0; attempt < SCHEMA_ATTEMPTS_MAX; attempt++) {
    database.exec(`PRAGMA busy_timeout=${Math.max(1, Math.floor(deadline - performance.now()))}`);
    try {
      database.exec('PRAGMA journal_mode=WAL');
      database.exec(`PRAGMA busy_timeout=${SCHEMA_BUSY_MS}`);
      return;
    } catch (error) {
      const failure = error as Error & { errcode?: number };
      if (![SQLITE_BUSY, SQLITE_LOCKED].includes(failure.errcode as number) || attempt + 1 === SCHEMA_ATTEMPTS_MAX || performance.now() >= deadline) throw error;
      Atomics.wait(waiter, 0, 0, Math.min(SCHEMA_RETRY_MS, Math.max(0, deadline - performance.now())));
    }
  }
}

function upgradeLegacyJobs(database: DatabaseSync, jobsMax: number): void {
  // Dropping the old table can cascade into custom dependents even when replacement IDs are identical.
  if (database.prepare(`SELECT 1 FROM sqlite_schema AS objects JOIN pragma_foreign_key_list(objects.name) AS dependency
    WHERE objects.type='table' AND dependency."table"='jobs' LIMIT 1`).get()) throw new BoardSchemaError('Legacy board has dependent foreign keys; schema migration requires manual review. Preserve all history.');
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE tbl_name='jobs' AND type IN ('index','trigger') AND sql IS NOT NULL LIMIT 1").get()) throw new BoardSchemaError('Unsupported custom jobs schema; preserve board history and review the migration manually.');
  const rows = database.prepare(`SELECT rowid AS original_rowid,id,token_hash,revision,state,stage,
    CASE WHEN length(CAST(definition AS BLOB))<=? THEN definition END AS definition
    FROM jobs ORDER BY rowid DESC LIMIT ?`).all(LIMITS.response_bytes, jobsMax + 1) as unknown as LegacyJobRow[];
  if (rows.length > jobsMax) throw new BoardSchemaError('Legacy board exceeds the supported migration job limit; preserve its history and review migration capacity.');
  database.exec(`CREATE TABLE jobs_task_key_migration (${JOBS_SCHEMA})`);
  const insert = database.prepare('INSERT INTO jobs_task_key_migration(rowid,id,task_key,token_hash,definition,revision,state,stage) VALUES(?,?,?,?,?,?,?,?)');
  const used = new Set<string>();
  for (const row of rows) {
    let definition: Assignment;
    try {
      if (typeof row.definition !== 'string') throw new Error('Invalid assignment');
      const parsed: unknown = JSON.parse(row.definition);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid assignment');
      definition = parsed as Assignment;
    } catch { throw new BoardSchemaError('Invalid or oversized legacy assignment; schema migration rolled back. Inspect the existing board backup/data, not model authentication.'); }
    const logical = digest(JSON.stringify(definition));
    // Newest owns the logical key; older duplicates retain distinct keys and unchanged history/rowids.
    const key = used.has(logical) ? 'legacy_' + digest(row.id) : logical;
    if (used.has(key)) throw new BoardSchemaError('Legacy migration key collision; preserve board history and review the migration manually.');
    used.add(key);
    insert.run(row.original_rowid, row.id, key, row.token_hash, row.definition, row.revision, row.state, row.stage);
  }
  database.exec('DROP TABLE jobs; ALTER TABLE jobs_task_key_migration RENAME TO jobs;');
}

export class BoardStore {
  database!: DatabaseSync;
  readonly limits: Limits;

  constructor(path: string, limits: Limits = LIMITS) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    this.limits = limits;
    let transaction = false;
    try {
      this.database = new DatabaseSync(join(path, 'board.sqlite'));
      chmodSync(join(path, 'board.sqlite'), 0o600);
      enableWal(this.database);
      this.database.exec('BEGIN IMMEDIATE');
      transaction = true;
      if ((this.database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version > SCHEMA_VERSION) throw new BoardSchemaError('Board schema is newer than this extension; upgrade Pi message-board code. Do not reset or delete its history.');
      const columns = this.database.prepare('PRAGMA table_info(jobs)').all() as unknown as SchemaColumn[];
      const names = columns.map(column => column.name);
      const legacy = names.length === LEGACY_JOB_COLUMNS.length && LEGACY_JOB_COLUMNS.every(name => names.includes(name));
      const current = names.length === LEGACY_JOB_COLUMNS.length + 1 && [...LEGACY_JOB_COLUMNS, 'task_key'].every(name => names.includes(name));
      if (names.length && !legacy && !current) throw new BoardSchemaError('Unsupported board jobs schema; preserve its history and review the migration before retrying.');
      if (legacy) upgradeLegacyJobs(this.database, this.limits.jobs);
      if (current && (!columns.find(column => column.name === 'task_key')?.notnull || !this.database.prepare(`SELECT 1 FROM pragma_index_list('jobs') AS indexes
        WHERE indexes."unique"=1 AND indexes.partial=0
        AND (SELECT count(*) FROM pragma_index_info(indexes.name))=1
        AND EXISTS (SELECT 1 FROM pragma_index_info(indexes.name) WHERE name='task_key') LIMIT 1`).get())) throw new BoardSchemaError('Incomplete task-key schema; preserve board history and review the migration manually.');
      this.database.exec(`CREATE TABLE IF NOT EXISTS jobs (${JOBS_SCHEMA});
        CREATE TABLE IF NOT EXISTS events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, job_id TEXT NOT NULL,
          revision INTEGER NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
          payload TEXT NOT NULL, created_ms INTEGER NOT NULL, consumer TEXT, handled INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0, answer TEXT);
        CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS event_rate ON events(job_id,created_ms);
        PRAGMA user_version=${SCHEMA_VERSION}; COMMIT;`);
      transaction = false;
    } catch (error) {
      let failure = error instanceof BoardSchemaError ? error : new BoardSchemaError('Board schema initialization/migration failed; inspect schema, storage and permissions. Preserve board history; no workers were launched by this operation.');
      if (transaction) {
        try { this.database.exec('ROLLBACK'); }
        catch { failure = new BoardSchemaError('Board schema rollback could not be confirmed; stop and inspect SQLite storage/backups before any retry. Do not delete its history.'); }
      }
      try { this.database?.close(); }
      catch { throw new BoardSchemaError('Board schema connection cleanup failed; inspect SQLite storage before continuing. Preserve its history.'); }
      throw failure;
    }
  }
  close(): void { this.database.close(); }
  jobs(): Job[] {
    return (this.database.prepare('SELECT id,definition,revision,state,stage FROM jobs ORDER BY rowid LIMIT ?').all(this.limits.jobs) as unknown as JobRow[])
      .map(row => ({ ...row, definition: JSON.parse(row.definition) as Assignment }));
  }
  job(id: string): Job | undefined { return this.jobs().find(job => job.id === id); }
  authenticate(token: string): string | undefined {
    return (this.database.prepare('SELECT id FROM jobs WHERE token_hash=?').get(digest(token)) as { id: string } | undefined)?.id;
  }
  findTask(key: string): Job | undefined {
    const row = this.database.prepare('SELECT id FROM jobs WHERE task_key=?').get(key) as { id: string } | undefined;
    return row ? this.job(row.id) : undefined;
  }
  createJob(definition: Assignment, token: string, key = digest(JSON.stringify(definition))): Job {
    if ((this.database.prepare('SELECT count(*) AS count FROM jobs').get() as { count: number }).count >= this.limits.jobs) throw new Error('Parent-session board job limit reached');
    const id = randomUUID();
    this.database.prepare('INSERT INTO jobs(id,task_key,token_hash,definition,revision,state,stage) VALUES(?,?,?,?,1,?,?)').run(id, key, digest(token), JSON.stringify(definition), 'starting', 'assigned');
    const job = this.job(id);
    if (!job) throw new Error('Created job could not be read');
    return job;
  }
  updateJob(id: string, patch: Partial<Pick<Job, 'definition' | 'revision' | 'state' | 'stage'>>): Job {
    const previous = this.job(id);
    if (!previous) throw new Error('Unknown worker');
    const next = { ...previous, ...patch };
    this.database.prepare('UPDATE jobs SET definition=?,revision=?,state=?,stage=? WHERE id=?')
      .run(JSON.stringify(next.definition), next.revision, next.state, next.stage, id);
    return next;
  }
  post(jobId: string, revision: number, input: Report, source = 'worker', eventId: string = randomUUID(), payload: object = {}): { id: string; sequence: number; duplicate: boolean } {
    const previous = this.database.prepare('SELECT * FROM events WHERE id=?').get(eventId) as EventRow | undefined;
    if (previous) {
      if (previous.job_id !== jobId || previous.revision !== revision || previous.kind !== input.kind ||
          previous.summary !== input.summary || previous.payload !== JSON.stringify({ ...input, ...payload })) {
        throw new Error('Event ID was already used for a different report');
      }
      return { id: previous.id, sequence: previous.sequence, duplicate: true };
    }
    const job = this.job(jobId);
    if (!job || revision !== job.revision) throw new Error('Unknown worker or stale assignment');
    if (source === 'worker' && (this.database.prepare('SELECT count(*) AS count FROM events WHERE job_id=? AND created_ms>?').get(jobId, Date.now() - LIMITS.minute_ms) as { count: number }).count >= this.limits.reports_per_minute) {
      throw new Error('Worker report rate limit reached; do not flood the parent');
    }
    if ((this.database.prepare('SELECT count(*) AS count FROM events').get() as { count: number }).count >= this.limits.events) throw new Error('Board event capacity reached; no report was discarded');
    const result = this.database.prepare(`INSERT INTO events(id,job_id,revision,source,kind,summary,payload,created_ms)
      VALUES(?,?,?,?,?,?,?,?)`).run(eventId, jobId, revision, source, input.kind, input.summary, JSON.stringify({ ...input, ...payload }), Date.now());
    if (source === 'worker' && ['needs_decision', 'result', 'failed'].includes(input.kind)) {
      this.updateJob(jobId, { stage: input.kind === 'result' ? 'result_reported' : input.kind as JobStage });
    }
    return { id: eventId, sequence: Number(result.lastInsertRowid), duplicate: false };
  }
  pending(): number {
    return (this.database.prepare('SELECT count(*) AS count FROM events WHERE handled=0').get() as { count: number }).count;
  }
  claim(consumer: string): ClaimedEvent[] {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      if (this.database.prepare('SELECT 1 FROM events WHERE handled=0 AND consumer=? LIMIT 1').get(consumer)) {
        this.database.exec('COMMIT');
        return [];
      }
      const rows = this.database.prepare('SELECT * FROM events WHERE handled=0 ORDER BY sequence LIMIT ?').all(this.limits.batch) as unknown as EventRow[];
      if (!rows.length || rows[0].consumer || rows[0].attempts >= this.limits.attempts) {
        this.database.exec('COMMIT');
        return [];
      }
      const claimed: ClaimedEvent[] = [];
      for (const row of rows) {
        if (row.consumer || row.attempts >= this.limits.attempts) break;
        this.database.prepare('UPDATE events SET consumer=?,attempts=attempts+1 WHERE id=?').run(consumer, row.id);
        claimed.push({ ...row, payload: JSON.parse(row.payload) as unknown, attempts: row.attempts + 1,
          answer: row.answer === null ? null : row.answer.slice(0, this.limits.status_text),
          answerTruncated: row.answer !== null && row.answer.length > this.limits.status_text });
      }
      this.database.exec('COMMIT');
      return claimed;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
  acknowledge(consumer: string, ids: string[]): void {
    if (!Array.isArray(ids) || !ids.length || ids.length > this.limits.batch) throw new Error('Acknowledge a bounded delivered batch');
    const rows = ids.map(id => this.database.prepare('SELECT * FROM events WHERE id=?').get(id) as EventRow | undefined);
    if (rows.some(row => !row || (!row.handled && row.consumer !== consumer))) throw new Error('Cannot acknowledge another consumer delivery');
    this.database.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) this.database.prepare('UPDATE events SET handled=1,consumer=NULL WHERE id=?').run(id);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
  release(consumer: string): void {
    this.database.prepare('UPDATE events SET consumer=NULL WHERE consumer=? AND handled=0').run(consumer);
  }
  recover(): Job[] {
    this.database.prepare('UPDATE events SET consumer=NULL WHERE handled=0').run();
    return this.jobs().filter(job => !['cancelled', 'exited', 'interrupted'].includes(job.state));
  }
  event(id: string): EventRecord | undefined {
    const row = this.database.prepare('SELECT * FROM events WHERE id=?').get(id) as EventRow | undefined;
    return row ? { ...row, payload: JSON.parse(row.payload) as unknown } : undefined;
  }
  answer(id: string, answer: string): void {
    if (!this.event(id)) throw new Error('Unknown event');
    this.database.prepare('UPDATE events SET answer=? WHERE id=?').run(answer, id);
  }
  availability(): Availability {
    const rows = this.database.prepare(`SELECT jobs.state,jobs.stage,count(events.id) AS pending
      FROM jobs LEFT JOIN events ON events.job_id=jobs.id AND events.handled=0
      GROUP BY jobs.id ORDER BY jobs.rowid LIMIT ?`).all(this.limits.jobs) as unknown as { state: JobState; stage: JobStage; pending: number }[];
    const agents: Availability['agents'] = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (['cancelled', 'exited', 'interrupted'].includes(row.state) && !row.pending) continue;
      if (row.state === 'idle' && !row.pending && row.stage !== 'needs_decision') continue;
      let state: AgentState = 'idle';
      if (row.stage === 'startup_failed' || row.stage === 'failed' || row.state === 'error') state = 'error';
      else if (row.state === 'interrupted') state = 'interrupted';
      else if (row.state === 'cancelled') state = 'stopped';
      else if (row.state === 'exited' && row.stage !== 'result_reported') state = 'error';
      else if (row.stage === 'needs_decision') state = 'blocked';
      else if (row.stage === 'result_reported') state = 'ready';
      else if (['starting', 'working', 'cancelling'].includes(row.state)) state = 'working';
      agents.push({ ordinal: index + 1, state });
    }
    const head = this.database.prepare('SELECT attempts,consumer FROM events WHERE handled=0 ORDER BY sequence LIMIT 1').get() as { attempts: number; consumer: string | null } | undefined;
    return { pending: this.pending(), stalled: !!head && head.attempts >= this.limits.attempts && !head.consumer, agents };
  }
  status(): BoardStatus {
    const unresolved = (this.database.prepare(`SELECT events.id,job_id,summary,handled FROM events
      JOIN jobs ON jobs.id=events.job_id WHERE kind='needs_decision' AND answer IS NULL
      AND events.revision=jobs.revision ORDER BY sequence LIMIT ?`).all(this.limits.decisions) as unknown as { id: string; job_id: string; summary: string; handled: number }[])
      .map(row => ({ ...row, summary: row.summary.slice(0, this.limits.status_text), summaryTruncated: row.summary.length > this.limits.status_text }));
    const jobs = this.jobs().map(({ definition, ...job }) => ({ ...job,
      cwdPreview: definition.cwd.slice(0, this.limits.status_text), taskPreview: definition.task.slice(0, this.limits.status_text) }));
    return { jobs, unresolved, ...this.availability() };
  }
  retry(): void {
    this.database.prepare('UPDATE events SET attempts=0 WHERE handled=0 AND consumer IS NULL').run();
  }
  remembered(id: string, fingerprint: string): CommandResult | undefined {
    const row = this.database.prepare('SELECT * FROM commands WHERE id=?').get(id) as CommandRow | undefined;
    if (!row) return undefined;
    if (row.fingerprint !== fingerprint) throw new Error('Command ID already used for a different action');
    const result = JSON.parse(row.result) as CommandResult & { error?: string };
    if (result.error) throw new Error(result.error);
    return result;
  }
  failCommand(id: string): void {
    this.database.prepare('UPDATE commands SET result=? WHERE id=?').run(JSON.stringify({ error: 'Previous command did not complete. Inspect status before sending a new command.' }), id);
  }
  ensureCommandCapacity(): void {
    if ((this.database.prepare('SELECT count(*) AS count FROM commands').get() as { count: number }).count >= this.limits.events) throw new Error('Board command capacity reached');
  }
  remember(id: string, fingerprint: string, result: CommandResult): void {
    this.ensureCommandCapacity();
    this.database.prepare('INSERT INTO commands VALUES(?,?,?)').run(id, fingerprint, JSON.stringify(result));
  }
}
