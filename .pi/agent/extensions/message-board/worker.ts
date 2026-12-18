import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LIMITS, readJson, STARTUP_ERROR_TYPES, workerInstructions } from './protocol.ts';
import type { ThinkingLevel, WorkerConfiguration } from './types.ts';

const SCOPE_DIAGNOSTICS_MAX = 32;
type StartupPhase = 'configuration' | 'sdk_loading' | 'resources' | 'model_selection' | 'model_scope' | 'session_creation' | 'rpc_start';

interface OutputGuardModule {
  takeOverStdout(): void;
  writeRawStdout(chunk: string): void;
}
interface SettingsManagerLike {
  getGlobalSettings(): { httpProxy?: string };
  getTheme(): string | undefined;
  getDefaultProjectTrust(): unknown;
  isProjectTrusted(): boolean;
  getEnabledModels(): string[] | undefined;
}
interface ResourceLoaderLike {
  getExtensions(): { errors: { path: string }[] };
}
interface AgentSessionServicesLike {
  modelRuntime: unknown;
  resourceLoader: ResourceLoaderLike;
  diagnostics: unknown[];
}
interface ResolveCliModelLike {
  model: unknown;
  thinkingLevel?: ThinkingLevel;
  error: string | undefined;
}
interface ModelScopeResolutionLike {
  scopedModels: unknown;
  diagnostics: { code: string }[];
}
interface SessionCreationResult {
  session: unknown;
  extensionsResult: unknown;
  modelFallbackMessage?: string;
}
interface RuntimeOptions {
  cwd: string;
  agentDir: string;
  sessionManager: unknown;
  sessionStartEvent: unknown;
}
interface PiSdkModule {
  SettingsManager: { create(cwd: string, agentDir: string, options: { projectTrusted: boolean }): SettingsManagerLike };
  initTheme(theme: string, enabled: boolean): void;
  createAgentSessionServices(options: {
    cwd: string;
    agentDir: string;
    settingsManager: SettingsManagerLike;
    modelRuntimeSignal: AbortSignal;
    resourceLoaderReloadOptions: { resolveProjectTrust: (input: { extensionsResult: unknown }) => Promise<unknown> };
    resourceLoaderOptions: {
      extensionFactories: unknown;
      additionalExtensionPaths: string[];
      appendSystemPromptOverride: (base: string[]) => string[];
      skillsOverride: (base: { skills: { name: string }[] }) => { skills: { name: string }[] };
    };
  }): Promise<AgentSessionServicesLike>;
  resolveCliModel(options: { cliProvider?: string; cliModel?: string; cliThinking?: ThinkingLevel; modelRuntime: unknown }): ResolveCliModelLike;
  resolveModelScopeWithDiagnostics?: (patterns: string[], runtime: unknown, options: { signal: AbortSignal }) => Promise<ModelScopeResolutionLike>;
  createAgentSessionFromServices(options: { services: AgentSessionServicesLike; sessionManager: unknown; sessionStartEvent: unknown; model?: unknown; thinkingLevel?: ThinkingLevel; scopedModels?: unknown }): Promise<SessionCreationResult>;
  createAgentSessionRuntime(factory: (options: RuntimeOptions) => Promise<unknown>, options: { cwd: string; agentDir: string; sessionManager: unknown }): Promise<unknown>;
  SessionManager: { create(cwd: string, sessionDir?: string): unknown };
}
interface ProjectTrustModule {
  ProjectTrustStore: new (agentDir: string) => unknown;
  resolveProjectTrusted(options: { cwd: string; trustStore: unknown; defaultProjectTrust: unknown; extensionsResult: unknown; projectTrustContext: unknown }): Promise<unknown>;
  createProjectTrustContext(options: { cwd: string; mode: 'rpc'; settingsManager: SettingsManagerLike; hasUI: boolean }): unknown;
}
interface HttpDispatcherModule {
  applyHttpProxySettings(proxy: unknown): void;
  configureHttpDispatcher(): void;
}
interface RpcModeModule { runRpcMode(runtime: unknown): Promise<void>; }
let startupPhase: StartupPhase = 'configuration';
let output: (chunk: string) => void = process.stdout.write.bind(process.stdout);
try {
  const configurationPath = process.argv[2];
  if (!configurationPath) throw new Error('Worker configuration path required');
  const configuration = readJson<WorkerConfiguration>(configurationPath);
  process.umask(configuration.umask);
  startupPhase = 'sdk_loading';
  const packageRoot = configuration.packageRoot;
  const load = <T>(path: string): Promise<T> => import(pathToFileURL(join(packageRoot, path)).href) as Promise<T>;
  const { takeOverStdout, writeRawStdout } = await load<OutputGuardModule>('dist/core/output-guard.js');
  output = writeRawStdout;
  takeOverStdout();
  const sdk = await load<PiSdkModule>('dist/index.js');
  const { builtInExtensions } = await load<{ builtInExtensions: unknown }>('dist/extensions/index.js');
  const { runRpcMode } = await load<RpcModeModule>('dist/modes/rpc/rpc-mode.js');
  const { ProjectTrustStore } = await load<Pick<ProjectTrustModule, 'ProjectTrustStore'>>('dist/core/trust-manager.js');
  const { resolveProjectTrusted } = await load<Pick<ProjectTrustModule, 'resolveProjectTrusted'>>('dist/core/project-trust.js');
  const { createProjectTrustContext } = await load<Pick<ProjectTrustModule, 'createProjectTrustContext'>>('dist/cli/project-trust.js');
  const { applyHttpProxySettings, configureHttpDispatcher } = await load<HttpDispatcherModule>('dist/core/http-dispatcher.js');
  const trust = new ProjectTrustStore(configuration.agentDir);
  const createRuntime = async ({ cwd, agentDir, sessionManager, sessionStartEvent }: RuntimeOptions): Promise<SessionCreationResult & { services: AgentSessionServicesLike; diagnostics: unknown[] }> => {
    startupPhase = 'resources';
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
    configureHttpDispatcher();
    sdk.initTheme(settingsManager.getTheme() ?? 'dark', false);
    const services = await sdk.createAgentSessionServices({
      cwd, agentDir, settingsManager,
      modelRuntimeSignal: AbortSignal.timeout(LIMITS.request_ms),
      resourceLoaderReloadOptions: {
        resolveProjectTrust: async ({ extensionsResult }: { extensionsResult: unknown }) => resolveProjectTrusted({
          cwd, trustStore: trust, defaultProjectTrust: settingsManager.getDefaultProjectTrust(), extensionsResult,
          projectTrustContext: createProjectTrustContext({ cwd, mode: 'rpc', settingsManager, hasUI: false }),
        }),
      },
      resourceLoaderOptions: {
        extensionFactories: builtInExtensions,
        additionalExtensionPaths: [configuration.extensionPath],
        appendSystemPromptOverride: (base: string[]) => [...base, workerInstructions(configuration)],
        skillsOverride: (base: { skills: { name: string }[] }) => ({ ...base, skills: base.skills.filter(skill => skill.name !== 'subagent') }),
      },
    });
    if (!settingsManager.isProjectTrusted()) throw new Error('Worker project is not trusted. Trust it explicitly in Pi before delegating; the board never auto-trusts repositories.');
    const failures = services.resourceLoader.getExtensions().errors;
    if (failures.some(failure => failure.path === configuration.extensionPath)) throw new Error('Worker reporting extension could not load');
    if (services.diagnostics.length || failures.length) {
      process.stderr.write('Normal Pi resources reported startup diagnostics; inspect configured packages and project trust.\n');
    }
    startupPhase = 'model_selection';
    const selected = sdk.resolveCliModel({
      cliProvider: configuration.provider, cliModel: configuration.model,
      cliThinking: configuration.thinking, modelRuntime: services.modelRuntime,
    });
    if (selected.error) throw new Error('Configured worker model could not be selected');
    startupPhase = 'model_scope';
    const patterns = settingsManager.getEnabledModels() ?? [];
    let scopedModels: unknown;
    if (patterns.length) {
      if (typeof sdk.resolveModelScopeWithDiagnostics !== 'function') throw new Error('Installed Pi SDK lacks model scope resolution');
      const resolution = await sdk.resolveModelScopeWithDiagnostics(patterns, services.modelRuntime, { signal: AbortSignal.timeout(LIMITS.request_ms) });
      scopedModels = resolution.scopedModels;
      // Diagnostic messages/patterns may contain private configuration; retain only known warning codes.
      for (const diagnostic of resolution.diagnostics.slice(0, SCOPE_DIAGNOSTICS_MAX)) {
        const code = ['no-match', 'invalid-thinking-level', 'ambiguous'].includes(diagnostic.code) ? diagnostic.code : 'unknown';
        process.stderr.write('Worker model scope warning: ' + code + '\n');
      }
      if (resolution.diagnostics.length > SCOPE_DIAGNOSTICS_MAX) process.stderr.write('Additional worker model scope warnings omitted.\n');
    }
    startupPhase = 'session_creation';
    const thinkingLevel = selected.thinkingLevel ?? configuration.thinking;
    const result = await sdk.createAgentSessionFromServices({
      services, sessionManager, sessionStartEvent,
      ...(selected.model ? { model: selected.model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(scopedModels ? { scopedModels } : {}),
    });
    return { ...result, services, diagnostics: services.diagnostics };
  };
  const runtime = await sdk.createAgentSessionRuntime(createRuntime, {
    cwd: configuration.cwd, agentDir: configuration.agentDir,
    sessionManager: sdk.SessionManager.create(configuration.cwd, configuration.sessionDir),
  });
  startupPhase = 'rpc_start';
  await runRpcMode(runtime);
} catch (error) {
  const safeReasons = new Set([
    'Worker project is not trusted. Trust it explicitly in Pi before delegating; the board never auto-trusts repositories.',
    'Worker reporting extension could not load',
    'Configured worker model could not be selected',
    'Installed Pi SDK lacks model scope resolution',
  ]);
  const failure = error as Error & { code?: unknown };
  const reason = safeReasons.has(failure.message) ? failure.message : 'Worker initialization failed; verify installed Pi compatibility and project configuration.';
  const errorType = STARTUP_ERROR_TYPES.includes(failure.name as typeof STARTUP_ERROR_TYPES[number]) ? failure.name : 'UnknownError';
  const errorCode = typeof failure.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code) ? failure.code : undefined;
  process.stderr.write(`Worker initialization failed [phase=${startupPhase}; type=${errorType}${errorCode ? '; code=' + errorCode : ''}]: ${reason}\n`);
  output(JSON.stringify({ type: 'response', command: 'startup', success: false, error: reason, startupPhase, errorType, ...(errorCode ? { errorCode } : {}) }) + '\n');
  process.exitCode = 1;
}
