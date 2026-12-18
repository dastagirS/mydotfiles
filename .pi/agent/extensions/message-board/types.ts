export type AgentState = 'working' | 'blocked' | 'ready' | 'idle' | 'error' | 'stopped' | 'interrupted';
export type ReportKind = 'progress' | 'needs_decision' | 'result' | 'failed';
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ReportOutcome = 'completed' | 'partial' | 'failed' | 'aborted' | 'max-tokens' | 'refusal';
export type VerificationStatus = 'passed' | 'failed' | 'not_run';
export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted';
export type JobState = 'starting' | 'working' | 'idle' | 'error' | 'cancelling' | 'cancelled' | 'exited' | 'interrupted';
export type JobStage = 'assigned' | 'needs_decision' | 'result_reported' | 'failed' | 'startup_failed';

export interface AgentIndicator {
  ordinal: number;
  state: AgentState;
}

export interface Availability {
  pending: number;
  stalled?: boolean;
  agents?: AgentIndicator[];
}

export interface VerificationEntry {
  criterion: string;
  status: VerificationStatus;
  command?: string;
  evidence?: string;
  artifact?: string;
}

export interface Assignment {
  task: string;
  scope: string[];
  acceptance: string[];
  cwd: string;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  writeScopes?: string[];
  outputFormat?: string;
  verificationCommands?: string[];
  referencePaths?: string[];
}

export interface AssignmentInput {
  task?: unknown;
  scope?: unknown;
  acceptance?: unknown;
  cwd?: unknown;
  provider?: unknown;
  model?: unknown;
  thinking?: unknown;
  writeScopes?: unknown;
  outputFormat?: unknown;
  verificationCommands?: unknown;
  referencePaths?: unknown;
}

export interface Job {
  id: string;
  definition: Assignment;
  revision: number;
  state: JobState;
  stage: JobStage;
}

export interface Report {
  kind: string;
  summary: string;
  details?: string;
  artifacts?: string[];
  outcome?: ReportOutcome;
  diagnostic?: string;
  verification?: VerificationEntry[];
}

export interface ReportInput {
  kind?: unknown;
  summary?: unknown;
  details?: unknown;
  artifacts?: unknown;
  outcome?: unknown;
  diagnostic?: unknown;
  verification?: unknown;
}

export interface BoardConfig {
  parentId: string;
  cwd: string;
  agentDir: string;
  packageRoot: string;
  token: string;
  umask: number;
}

export interface WorkerConfiguration extends BoardConfig {
  jobId: string;
  extensionPath: string;
  url: string;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  sessionDir: string;
}

export interface BoardConnection {
  url: string;
  token: string;
  consumer?: string;
  path?: string;
  configuration?: BoardConfig;
}

export interface BoardEndpoint {
  pid: number;
  url: string;
}

export interface EventRecord {
  sequence: number;
  id: string;
  job_id: string;
  revision: number;
  source: string;
  kind: string;
  summary: string;
  payload: unknown;
  created_ms: number;
  consumer: string | null;
  handled: number;
  attempts: number;
  answer: string | null;
}

export interface ClaimedEvent extends EventRecord {
  answerTruncated: boolean;
}

export interface JobUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
  elapsedMs: number;
}

export interface BoardJobStatus {
  id: string;
  revision: number;
  state: JobState;
  stage: JobStage;
  cwdPreview: string;
  taskPreview: string;
  writeScopes?: string[];
  writeScopeWarnings?: string[];
  usage?: JobUsage;
}

export interface BoardTask {
  id: string;
  revision: number;
  subject: string;
  details?: string;
  status: TaskStatus;
  ownerId: string | null;
  blockedBy: string[];
  writeScopes: string[];
  createdMs: number;
  updatedMs: number;
}

export interface BoardTaskView extends BoardTask {
  ready: boolean;
  writeScopeWarnings: string[];
}

export interface UnresolvedReport {
  id: string;
  job_id: string;
  summary: string;
  handled: number;
  summaryTruncated: boolean;
}

export interface BoardStatus extends Availability {
  jobs: BoardJobStatus[];
  unresolved: UnresolvedReport[];
  tasks: BoardTaskView[];
}

export interface BoardStatusResult extends BoardStatus {
  parentId: string;
  cwd: string;
}

export interface CommandBody {
  action: string;
  kind?: unknown;
  summary?: unknown;
  details?: unknown;
  artifacts?: unknown;
  revision?: unknown;
  eventId?: unknown;
  consumer?: unknown;
  ids?: unknown;
  commandId?: unknown;
  jobId?: unknown;
  answer?: unknown;
  task?: unknown;
  scope?: unknown;
  acceptance?: unknown;
  cwd?: unknown;
  provider?: unknown;
  model?: unknown;
  thinking?: unknown;
  taskKey?: unknown;
  packageRoot?: unknown;
  to?: unknown;
  parentId?: unknown;
  notify?: unknown;
  message?: unknown;
  timeoutMs?: unknown;
  operation?: unknown;
  taskId?: unknown;
  expectedRevision?: unknown;
  subject?: unknown;
  blockedBy?: unknown;
  writeScopes?: unknown;
  ownerId?: unknown;
  outputFormat?: unknown;
  verificationCommands?: unknown;
  referencePaths?: unknown;
}

export interface CommandResult {
  accepted?: boolean;
  duplicate?: boolean;
  jobId?: string;
  revision?: number;
  cwd?: string;
  eventId?: string;
  alreadyAnswered?: string;
  cancellationRequested?: string;
  acknowledged?: string[];
  released?: string;
  retryEnabled?: boolean;
  steered?: string;
  interrupted?: string;
  timedOut?: boolean;
  job?: Job | undefined;
  jobStatus?: BoardJobStatus;
  task?: BoardTaskView;
  tasks?: BoardTaskView[];
  events?: ClaimedEvent[];
  event?: EventRecord;
  untrusted?: boolean;
  delivery?: string;
  parentId?: string;
  jobs?: BoardJobStatus[];
  unresolved?: UnresolvedReport[];
  pending?: number;
  stalled?: boolean;
  agents?: AgentIndicator[];
}

export interface WorkerCredentials {
  url: string;
  token: string;
}

export interface RpcPromptCommand {
  type: 'prompt';
  message: string;
  streamingBehavior?: 'steer';
}

export interface RpcUiResponseCommand {
  type: 'extension_ui_response';
  id: string;
  confirmed?: boolean;
  value?: string;
}

export interface RpcSteerCommand {
  type: 'steer';
  message: string;
}

export interface RpcAbortCommand {
  type: 'abort';
}

export type RpcCommand = RpcPromptCommand | RpcUiResponseCommand | RpcSteerCommand | RpcAbortCommand;

export interface RpcUiRequest {
  id: string;
  method: string;
  title?: unknown;
  options?: string[];
}

export interface RpcUsage {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
}

export type RpcRecord =
  | { type: 'response'; id: string; success?: boolean; command?: string; startupPhase?: string; errorType?: string; errorCode?: string }
  | { type: 'agent_start' }
  | { type: 'agent_settled' }
  | { type: 'message_end'; message?: { role?: unknown; usage?: RpcUsage } }
  | { type: 'turn_end' }
  | { type: 'extension_ui_request'; id: string; method: string; title?: unknown; options?: string[] };
