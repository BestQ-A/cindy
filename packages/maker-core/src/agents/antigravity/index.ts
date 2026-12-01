/**
 * AntigravityAgent — Google Antigravity (`agy acp`) local stdio ACP harness.
 *
 * Strictly zero Electron dependencies. Communicates with `agy acp` via JSON-RPC 2.0
 * over stdio with honest client identification (`clientInfo: { name: 'cindy', title: 'Cindy' }`).
 */

import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { createConsoleLogger, type Logger } from '../../interfaces/logger.js';
import type { McpProvider, McpProviderContext } from '../../interfaces/mcp-provider.js';
import type {
  Capabilities,
  ModelDescriptor,
} from '../../types/capabilities.js';
import { NotSupportedError } from '../../types/capabilities.js';
import type {
  AgentKind,
  Effort,
  PermissionMode,
  UserMessage,
} from '../../types/common.js';
import type {
  AgentEvent,
  InteractionRequest,
  InteractionResolver,
  UsageSnapshot,
} from '../../types/events.js';
import {
  AgentNotAuthenticatedError,
  BaseAgent,
  isolatedBotProfile,
  TASK_SYSTEM_PROMPT,
  type AgentDeps,
  type AgentSessionHandle,
  type McpToolApprovalPolicy,
  type PiExtraSpawnConfig,
  type SendOptions,
  type StartSessionOptions,
} from '../base-agent.js';
import { createAsyncQueue } from '../shared/async-queue.js';
import { detectSupportedImageMime } from '../shared/image-compressor.js';
import { LIBRARY_READ_ROOT } from '../shared/library-native-read.js';
import { formatManagedImageReferences } from '../shared/managed-image-reference.js';
import { resolveMcpToolTarget } from '../shared/mcp-tool-target.js';
import { pickTurnStartStatus, type OneShotState } from '../shared/turn-start-phrases.js';
import { resolveMemoryScopeKey } from '../../memory/scope-resolver.js';
import {
  AntigravityAcpClient,
  AntigravityAcpRpcError,
  AntigravityAuthRequiredError,
  DEFAULT_ACP_INITIALIZE_TIMEOUT_MS,
  DEFAULT_ACP_REQUEST_TIMEOUT_MS,
} from './acp-client.js';
import {
  ANTIGRAVITY_EFFORT_LEVELS,
  antigravitySupportsPromptSteering,
  buildAntigravitySessionMeta,
  extractAntigravityCurrentModeId,
  extractAntigravityCurrentSelection,
  extractAntigravityModes,
  extractAntigravityModels,
  extractAntigravityTierName,
  extractAntigravityToolName,
  extractAntigravityUserInputQuestion,
  findModelConfigOption,
  findThoughtLevelConfigOption,
  flattenSelectOptions,
  inferAntigravityContextWindow,
  isAntigravityEffort,
  isAntigravityUserInputRequest,
  isRecord,
  mapCindyPermissionModeToAcpMode,
  normalizeAntigravityToolInput,
  resolveAntigravityUserInputOptionId,
  selectAcpPermissionOptionId,
  toAntigravityModelDescriptor,
  type AcpContentBlock,
  type AcpInitializeResult,
  type AcpPromptCapabilities,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionConfigOption,
  type AcpSessionResponse,
  type AcpSessionUpdateNotification,
  type AntigravityAcpDiscoveryResult,
  type AntigravityAcpMcpServerConfig,
  type AntigravityAcpModeInfo,
  type AntigravityAcpModelInfo,
} from './protocol.js';
import {
  antigravityUsageSnapshotOf,
  beginAntigravityTurn,
  createAntigravityTranslateContext,
  failAntigravityTurn,
  finalizeAntigravityTurn,
  translateAntigravitySessionUpdate,
} from './translator.js';

const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const EXTENSION_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};
const SUPPORTED_ACP_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
]);

export interface AntigravityDiscoverOptions {
  binaryPath: string;
  binaryPrefixArgs?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  geminiDir?: string;
  appDataDir?: string;
  tempBaseDir?: string;
  authMethodId?: string;
  initializeTimeoutMs?: number;
  requestTimeoutMs?: number;
  clientVersion?: string;
  /** Zero-token per-model `session/set_config_option` pass to collect verified `size` & `thought_level`. Defaults to `true`. */
  probeModelMetadata?: boolean;
  /** Maximum milliseconds to wait for trailing `usage_update` notifications after switching models. Resolves immediately once `usage_update.size` arrives. Defaults to `150`. */
  probeSettleMs?: number;
  logger?: Logger;
}

export interface AntigravitySessionHandle extends AgentSessionHandle {
  /** Direct alias for `setModel` for callers using ACP terminology. */
  switchModel(
    modelId: string,
    opts?: Parameters<NonNullable<AgentSessionHandle['setModel']>>[1],
  ): Promise<void>;
  /** Latest ACP config options reported by the runtime. */
  getConfigOptions(): readonly AcpSessionConfigOption[];
  /** Latest model catalog extracted from the live ACP session. */
  getDiscoveredModels(): readonly AntigravityAcpModelInfo[];
  /** Latest modes reported by the live ACP session. */
  getAvailableModes(): readonly AntigravityAcpModeInfo[];
}

interface PendingInteractionEntry {
  requestId: string;
  isUserInput: boolean;
  abortController: AbortController;
  settle: (result: AcpRequestPermissionResult, dismissedReason?: string, resolvedAs?: 'allow' | 'deny') => void;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim());
  return items.length > 0 ? items : undefined;
}

function resolveAuthMethodId(
  explicitMethodId: string | undefined,
  authEnv: Record<string, string | undefined> | undefined,
): string {
  if (explicitMethodId && explicitMethodId.trim()) {
    return explicitMethodId.trim();
  }
  if (authEnv?.GEMINI_API_KEY && authEnv.GEMINI_API_KEY.trim().length > 0) {
    return 'gemini-api-key';
  }
  return 'oauth-personal';
}

function formatAntigravityAuthErrorMessage(detail?: string): string {
  const trimmed = detail?.trim() ?? '';
  if (/^antigravity not authenticated:/i.test(trimmed)) {
    return trimmed;
  }
  return `antigravity not authenticated: ${trimmed || 'no_credentials'}`;
}

function isHttpMcpServer(server: AntigravityAcpMcpServerConfig): boolean {
  return 'type' in server && (server.type === 'http' || server.type === 'sse');
}

function readVendorMcpServers(vendorOptions: Record<string, unknown> | undefined): AntigravityAcpMcpServerConfig[] {
  const raw = vendorOptions?.antigravityMcpServers;
  if (!Array.isArray(raw)) return [];
  const servers: AntigravityAcpMcpServerConfig[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
    if ((item.type === 'http' || item.type === 'sse') && typeof item.url === 'string' && item.url.trim()) {
      const headers = Array.isArray(item.headers)
        ? item.headers
            .filter(
              (h): h is { name: string; value: string } =>
                isRecord(h) && typeof h.name === 'string' && typeof h.value === 'string',
            )
            .map((h) => ({ name: h.name, value: h.value }))
        : undefined;
      servers.push({
        type: item.type,
        name: item.name.trim(),
        url: item.url.trim(),
        ...(headers && headers.length > 0 ? { headers } : {}),
      });
    } else if (typeof item.command === 'string' && item.command.trim()) {
      const args = Array.isArray(item.args)
        ? item.args.filter((a): a is string => typeof a === 'string')
        : [];
      const env = Array.isArray(item.env)
        ? item.env
            .filter(
              (h): h is { name: string; value: string } =>
                isRecord(h) && typeof h.name === 'string' && typeof h.value === 'string',
            )
            .map((h) => ({ name: h.name, value: h.value }))
        : undefined;
      servers.push({
        name: item.name.trim(),
        command: item.command.trim(),
        args,
        ...(env && env.length > 0 ? { env } : {}),
      });
    }
  }
  return servers;
}

async function resolveAcpMcpServers(
  providers: readonly McpProvider[] | undefined,
  ctx: McpProviderContext,
  vendorServers: readonly AntigravityAcpMcpServerConfig[],
  logger: Logger,
): Promise<AntigravityAcpMcpServerConfig[]> {
  const result: AntigravityAcpMcpServerConfig[] = [...vendorServers];
  const seen = new Set(result.map((s) => s.name));

  for (const provider of providers ?? []) {
    if (seen.has(provider.name)) continue;
    try {
      if (provider.isEnabled && !provider.isEnabled(ctx)) continue;
      const httpCfg = provider.toCodexMcpConfig?.(ctx);
      if (!httpCfg || httpCfg.type !== 'http' || !httpCfg.url) continue;
      const extraEnv = (await provider.getExtraEnv?.(ctx)) ?? {};
      const headers: Array<{ name: string; value: string }> = [];
      if (httpCfg.bearerTokenEnvVar) {
        const token = extraEnv[httpCfg.bearerTokenEnvVar];
        if (token) {
          headers.push({ name: 'Authorization', value: `Bearer ${token}` });
        }
      }
      for (const [headerName, envVar] of Object.entries(httpCfg.envHttpHeaders ?? {})) {
        const val = extraEnv[envVar];
        if (val) {
          headers.push({ name: headerName, value: val });
        }
      }
      seen.add(provider.name);
      result.push({
        type: 'http',
        name: provider.name,
        url: httpCfg.url,
        ...(headers.length > 0 ? { headers } : {}),
      });
    } catch (err) {
      logger.warn('antigravity: skipped MCP provider due to config error', {
        provider: provider.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

function mergeLoopbackNoProxy(env: NodeJS.ProcessEnv): void {
  const seen = new Set<string>();
  const merged: string[] = [];
  const pushToken = (raw: string): void => {
    const token = raw.trim();
    if (!token) return;
    const key = token.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(token);
  };

  for (const rawList of [env.NO_PROXY, env.no_proxy]) {
    if (typeof rawList !== 'string') continue;
    for (const token of rawList.split(',')) {
      pushToken(token);
    }
  }
  for (const loopback of ['127.0.0.1', 'localhost', '::1']) {
    pushToken(loopback);
  }

  env.NO_PROXY = merged.join(',');
  delete env.no_proxy;
}

function bridgeExtraConfigToAcpMcpServers(
  extra: PiExtraSpawnConfig | null | undefined,
): AntigravityAcpMcpServerConfig[] {
  const servers: AntigravityAcpMcpServerConfig[] = [];
  for (const server of extra?.mcpBridge?.servers ?? []) {
    const name = server.name?.trim();
    const url = server.url?.trim();
    if (!name || !url) continue;

    const headers: Array<{ name: string; value: string }> = [];
    if (server.remote) {
      for (const [headerName, envVar] of Object.entries(server.remote.headerEnvVars ?? {})) {
        const value = extra?.mcpEnv?.[envVar];
        if (value) {
          headers.push({ name: headerName, value });
        }
      }
    } else if (extra?.mcpBridge?.token) {
      headers.push({ name: 'Authorization', value: `Bearer ${extra.mcpBridge.token}` });
    }

    servers.push({
      type: 'http',
      name,
      url,
      ...(headers.length > 0 ? { headers } : {}),
    });
  }
  return servers;
}

const CINDY_PRIORITY_MCP_SERVERS = [
  'cindy_helper',
  'cindy_scheduler',
  'cindy',
  'cindy_memory',
  'cindy_orca',
] as const;

const ANTIGRAVITY_CINDY_HOST_CONTRACT = [
  '[Cindy Host Dispatch & Tracking Contract]',
  '- Cross-turn task tracking: NEVER rely on Antigravity built-in `schedule` / `DurationSeconds` timers to wait for or follow up on other sessions — ACP post-turn output is dropped after your turn ends and idle teardown closes inactive ACP processes after 15m.',
  '- Headless teammate dispatch: ALWAYS use Cindy `cindy_helper` (`send_to_session`, via eager `mcp_cindy_helper_call_tool` when exposed; never use `call_mcp_tool` on an eager MCP server, and never drive desktop GUI windows or lock-screen-sensitive UI tools to talk to Cindy sessions).',
  '- Automatic completion callback: local `cindy_helper.send_to_session` defaults to `notify_on_complete=true`, so the Cindy host will automatically wake this session with a `[HOST_HANDOFF_CALLBACK]` summary once the target session finishes or errors.',
  '- Durable deadlines: if you need an explicit recurring or delayed SLA watchdog across restarts, call `cindy_scheduler` (`schedule_create`).',
].join('\n');

/**
 * Bubble Cindy control-plane MCP servers to the front so ACP tool-slot limits
 * cannot evict `cindy_helper` / `cindy_scheduler`, while keeping all remaining
 * servers in their exact original relative order.
 */
export function prioritizeCindyAcpMcpServers<T extends { name: string }>(
  servers: readonly T[],
): T[] {
  if (servers.length <= 1) return [...servers];
  const rankMap = new Map<string, number>();
  CINDY_PRIORITY_MCP_SERVERS.forEach((name, idx) => rankMap.set(name, idx));

  const prioritized: T[] = [];
  const rest: T[] = [];
  for (const server of servers) {
    if (rankMap.has(server.name)) {
      prioritized.push(server);
    } else {
      rest.push(server);
    }
  }
  if (prioritized.length <= 1 && prioritized.length === 0) {
    return rest;
  }
  prioritized.sort((a, b) => (rankMap.get(a.name) ?? 999) - (rankMap.get(b.name) ?? 999));
  return [...prioritized, ...rest];
}

function assembleAppendedSystemPrompt(
  deps: AgentDeps,
  opts: StartSessionOptions,
  registeredMcpServerNames?: ReadonlySet<string>,
): string | undefined {
  const ghostRosterPrompt = isolatedBotProfile(opts.botRuntimeProfile)
    ? undefined
    : deps.getGhostRosterPrompt?.({ workingDir: opts.workingDir });
  const hasCindyControlMcp =
    registeredMcpServerNames?.has('cindy_helper') === true
    || registeredMcpServerNames?.has('cindy_scheduler') === true;
  const parts = [
    deps.runtimeConfig.systemPrompt,
    deps.runtimeConfig.answerDeliveryPrompt,
    ghostRosterPrompt,
    hasCindyControlMcp ? ANTIGRAVITY_CINDY_HOST_CONTRACT : undefined,
    opts[TASK_SYSTEM_PROMPT],
    opts.botProfilePrompt,
    opts.botProfileContextPrompt,
    opts.botUserProfilePrompt,
    opts.userPrompt,
  ]
    .filter((segment): segment is string => typeof segment === 'string' && segment.trim().length > 0)
    .map((segment) => segment.trim());

  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(new Error('Antigravity send aborted before dispatch'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error('Antigravity send aborted before dispatch'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function buildAntigravityPromptBlocks(
  message: UserMessage,
  promptCapabilities: AcpPromptCapabilities | undefined,
  logger: Logger,
  signal?: AbortSignal,
): Promise<AcpContentBlock[]> {
  if (signal?.aborted) {
    throw new Error('Antigravity send aborted before dispatch');
  }
  if (typeof message.content === 'string') {
    return [{ type: 'text', text: message.content }];
  }

  const blocks: AcpContentBlock[] = [];
  for (const block of message.content) {
    if (signal?.aborted) {
      throw new Error('Antigravity send aborted before dispatch');
    }
    switch (block.type) {
      case 'text': {
        if (block.text.length > 0) {
          blocks.push({ type: 'text', text: block.text });
        }
        break;
      }

      case 'image': {
        if (promptCapabilities?.image === true && block.path) {
          try {
            const stat = await raceWithAbort(fsp.stat(block.path), signal);
            if (signal?.aborted) {
              throw new Error('Antigravity send aborted before dispatch');
            }
            if (stat.isFile() && stat.size > 0 && stat.size <= MAX_IMAGE_ATTACHMENT_BYTES) {
              const bytes = await raceWithAbort(
                fsp.readFile(block.path, signal ? { signal } : undefined),
                signal,
              );
              if (signal?.aborted) {
                throw new Error('Antigravity send aborted before dispatch');
              }
              const rawMime =
                block.mimeType?.split(';', 1)[0]?.trim().toLowerCase() ||
                detectSupportedImageMime(bytes) ||
                EXTENSION_IMAGE_MIME[path.extname(block.path).toLowerCase()] ||
                '';
              const normalizedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
              if (SUPPORTED_ACP_IMAGE_MIMES.has(normalizedMime)) {
                blocks.push({
                  type: 'image',
                  data: bytes.toString('base64'),
                  mimeType: normalizedMime,
                });
                break;
              }
            }
          } catch (err) {
            if (signal?.aborted) {
              throw err;
            }
            logger.warn('antigravity: failed to read image attachment; falling back to path reference', {
              path: block.path,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        blocks.push({ type: 'text', text: `[Attached image: ${block.path}]` });
        break;
      }

      case 'file': {
        if (block.path) {
          try {
            const uri = pathToFileURL(path.resolve(block.path)).href;
            blocks.push({
              type: 'resource_link',
              uri,
              name: path.basename(block.path) || block.path,
              ...(block.mimeType ? { mimeType: block.mimeType } : {}),
            });
          } catch {
            blocks.push({ type: 'text', text: `[Attached file: ${block.path}]` });
          }
        }
        break;
      }

      case 'mention': {
        if (block.kind !== 'dir' && block.kind !== 'agent' && block.path) {
          try {
            const uri = pathToFileURL(path.resolve(block.path)).href;
            blocks.push({
              type: 'resource_link',
              uri,
              name: block.name || path.basename(block.path) || block.path,
            });
            break;
          } catch {
            // Fall through to text mention
          }
        }
        blocks.push({
          type: 'text',
          text: block.path ? `@${block.name} (${block.path})` : `@${block.name}`,
        });
        break;
      }
    }
  }

  const managedRefs = formatManagedImageReferences(message.content);
  if (managedRefs) {
    blocks.push({ type: 'text', text: managedRefs });
  }

  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '' });
  }
  return blocks;
}

/**
 * Spawns a disposable `agy acp` process, performs `initialize` -> `authenticate` ->
 * `session/new` -> `session/close`, kills the subprocess & cleans its isolated temp
 * directory, and returns discovered models, modes, version, and auth state.
 */
export async function discoverAntigravityAcpModels(
  opts: AntigravityDiscoverOptions,
): Promise<AntigravityAcpDiscoveryResult> {
  const logger = opts.logger ?? createConsoleLogger('antigravity-discover');
  const cwd = opts.cwd?.trim() || os.tmpdir();
  const authMethodId = resolveAuthMethodId(opts.authMethodId, opts.env);

  const client = new AntigravityAcpClient({
    binaryPath: opts.binaryPath,
    binaryPrefixArgs: opts.binaryPrefixArgs,
    cwd,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    geminiDir: opts.geminiDir,
    appDataDir: opts.appDataDir,
    tempBaseDir: opts.tempBaseDir,
    initializeTimeoutMs: opts.initializeTimeoutMs ?? DEFAULT_ACP_INITIALIZE_TIMEOUT_MS,
    requestTimeoutMs: opts.requestTimeoutMs ?? DEFAULT_ACP_REQUEST_TIMEOUT_MS,
    clientVersion: opts.clientVersion,
    logger,
  });

  let version: string | undefined;
  let sessionId: string | undefined;
  let startupAuthError: AntigravityAuthRequiredError | null = null;
  let pendingReportedSize: number | undefined;
  let usageSizeResolver: (() => void) | null = null;

  const extractReportedUsageSize = (update: Record<string, unknown>): number | undefined => {
    for (const key of ['size', 'contextWindow', 'context_window'] as const) {
      const val = update[key];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return Math.round(val);
      }
    }
    return undefined;
  };

  // Attach BEFORE initialize/authenticate/session/new so startup auth URLs and usage_update events are never lost.
  client.onAuthRequired((authErr) => {
    startupAuthError ??= authErr;
  });
  client.onNotification((method, params) => {
    if (method !== 'session/update' || !isRecord(params) || !isRecord(params.update)) {
      return;
    }
    if (params.update.sessionUpdate === 'usage_update') {
      const size = extractReportedUsageSize(params.update);
      if (size !== undefined) {
        pendingReportedSize = size;
        const resolveUsageSize = usageSizeResolver;
        if (resolveUsageSize) {
          usageSizeResolver = null;
          resolveUsageSize();
        }
      }
    }
  });

  try {
    const initResult = await client.initialize();
    version = initResult.agentInfo?.version?.trim() || undefined;

    const authResult = await client.authenticate(authMethodId);
    const session = await client.newSession({ cwd, mcpServers: [] });
    if (startupAuthError) {
      throw startupAuthError;
    }
    sessionId = session.sessionId;

    const models = extractAntigravityModels(session);
    const modes = extractAntigravityModes(session);
    const currentSelection = extractAntigravityCurrentSelection(session, models);
    const currentModeId = extractAntigravityCurrentModeId(session);
    const tierName = extractAntigravityTierName(
      authResult as Record<string, unknown>,
      session as unknown as Record<string, unknown>,
      initResult as Record<string, unknown>,
    );

    const modelConfig = findModelConfigOption(session.configOptions);
    if (opts.probeModelMetadata !== false && modelConfig && models.length > 0 && sessionId) {
      const settleMs = Math.max(0, opts.probeSettleMs ?? 150);
      const waitSettle = (): Promise<void> => {
        if (pendingReportedSize !== undefined || settleMs <= 0) {
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (usageSizeResolver === finish) {
              usageSizeResolver = null;
            }
            resolve();
          };
          const timer = setTimeout(finish, settleMs);
          usageSizeResolver = finish;
        });
      };

      const applyThoughtMetadata = (
        model: AntigravityAcpModelInfo,
        nextConfigOptions: readonly AcpSessionConfigOption[] | undefined,
      ): void => {
        const thoughtCfg = findThoughtLevelConfigOption(nextConfigOptions);
        if (!thoughtCfg) {
          model.efforts = [];
          model.defaultEffort = null;
          return;
        }
        const rawEfforts = new Set(
          flattenSelectOptions(thoughtCfg)
            .map((opt) => opt.value.trim())
            .filter(isAntigravityEffort),
        );
        const probedEfforts: Effort[] = ANTIGRAVITY_EFFORT_LEVELS.filter((level) => rawEfforts.has(level));
        if (model.efforts.length === 0 && probedEfforts.length > 0) {
          model.efforts = probedEfforts;
        }
        const cur = thoughtCfg.currentValue?.trim();
        if (cur && isAntigravityEffort(cur) && model.efforts.includes(cur)) {
          model.defaultEffort = cur;
        }
      };

      await waitSettle();

      const verifiedSizes = new Map<string, number>();
      let activeModelId = currentSelection.modelId || models[0]!.id;
      let currentTrackedSize: number | undefined = pendingReportedSize;
      const initialGroupModelIds: string[] = [activeModelId];
      if (currentTrackedSize !== undefined) {
        verifiedSizes.set(activeModelId, currentTrackedSize);
      }

      const activeInitialModel = models.find((m) => m.id === activeModelId);
      if (activeInitialModel) {
        applyThoughtMetadata(activeInitialModel, session.configOptions);
      }

      for (const m of models) {
        if (m.id === activeModelId) continue;
        pendingReportedSize = undefined;
        try {
          const res = await client.setConfigOption({
            sessionId,
            configId: modelConfig.id,
            value: m.id,
          });
          await waitSettle();
          activeModelId = m.id;
          applyThoughtMetadata(m, res.configOptions);
          if (pendingReportedSize !== undefined) {
            currentTrackedSize = pendingReportedSize;
            verifiedSizes.set(m.id, pendingReportedSize);
          } else if (currentTrackedSize !== undefined) {
            // ACP only emits usage_update when switching to a model whose window differs; unchanged models keep the tracked size.
            verifiedSizes.set(m.id, currentTrackedSize);
          } else {
            initialGroupModelIds.push(m.id);
          }
        } catch (probeErr) {
          logger.debug('antigravity discover: per-model metadata probe skipped', {
            modelId: m.id,
            error: probeErr instanceof Error ? probeErr.message : String(probeErr),
          });
          break;
        }
      }

      if (
        currentTrackedSize !== undefined &&
        initialGroupModelIds.length > 0 &&
        !verifiedSizes.has(initialGroupModelIds[0]!) &&
        activeModelId !== initialGroupModelIds[0]!
      ) {
        pendingReportedSize = undefined;
        try {
          await client.setConfigOption({
            sessionId,
            configId: modelConfig.id,
            value: initialGroupModelIds[0]!,
          });
          await waitSettle();
          if (pendingReportedSize !== undefined) {
            for (const id of initialGroupModelIds) {
              verifiedSizes.set(id, pendingReportedSize);
            }
          }
        } catch {
          // Ignore best-effort initial window probe
        }
      }

      for (const m of models) {
        const verifiedSize = verifiedSizes.get(m.id);
        if (verifiedSize !== undefined) {
          m.contextWindow = verifiedSize;
          m.contextWindowVerified = true;
        }
      }
    }

    if (sessionId) {
      await client.closeSession(sessionId, 2_000).catch(() => undefined);
    }

    return {
      authenticated: true,
      ...(version ? { version } : {}),
      ...(tierName ? { tierName } : {}),
      ...(currentSelection.modelId ? { currentModelId: currentSelection.modelId } : {}),
      currentEffort: currentSelection.effort,
      ...(currentModeId ? { currentModeId } : {}),
      models,
      modes,
    };
  } catch (err) {
    const authErr =
      err instanceof AntigravityAuthRequiredError ? err : startupAuthError;
    const message = redactSensitiveText(
      authErr ? authErr.message : err instanceof Error ? err.message : String(err),
    );
    return {
      authenticated: false,
      ...(version ? { version } : {}),
      models: [],
      modes: [],
      error: message,
    };
  } finally {
    await client.close('discovery complete').catch(() => undefined);
  }
}

export class AntigravityAgent extends BaseAgent {
  readonly kind: AgentKind = 'antigravity';
  readonly capabilities: Capabilities;

  private readonly activeCleanups = new Set<() => Promise<void>>();
  private lastDiscovery: AntigravityAcpDiscoveryResult | null = null;

  constructor(deps: AgentDeps) {
    super(deps);
    this.capabilities = this.buildCapabilities(AntigravityAgent.baseCapabilities());
  }

  static discoverModels(opts: AntigravityDiscoverOptions): Promise<AntigravityAcpDiscoveryResult> {
    return discoverAntigravityAcpModels(opts);
  }

  private static baseCapabilities(): Capabilities {
    return {
      switchModel: { supported: true },
      availableModels: [],
      hasFastMode: false,
      effort: { supported: true },
      effortLevels: [
        { id: 'minimal', displayName: 'Minimal' },
        { id: 'low', displayName: 'Low' },
        { id: 'medium', displayName: 'Medium' },
        { id: 'high', displayName: 'High' },
        { id: 'xhigh', displayName: 'Extra High' },
        { id: 'max', displayName: 'Maximum' },
      ],
      reasoningDisplay: ['off', 'full'],
      permissionModes: [
        {
          id: 'default',
          displayName: 'Default permissions',
          description: 'Asks before editing files or running shell commands.',
        },
        {
          id: 'ask',
          displayName: 'Ask before edits',
          description: 'Asks before editing files or running shell commands.',
        },
        {
          id: 'acceptEdits',
          displayName: 'Accept edits',
          description: 'Automatically accepts workspace file edits; commands still ask.',
        },
        {
          id: 'auto',
          displayName: 'Auto',
          description: 'Uses Antigravity native Auto mode to review actions.',
        },
        {
          id: 'plan',
          displayName: 'Plan mode',
          description: 'Plans changes before applying edits.',
        },
        {
          id: 'bypassPermissions',
          displayName: 'Full access',
          description: 'Automatically approves Antigravity tool permission requests.',
        },
      ],
      setPermissionModeMidSession: { supported: true },
      planMode: { supported: true },
      multimodal: {
        text: { supported: true },
        image: { supported: true },
        file: { supported: true },
      },
      fork: {
        supported: false,
        reason: 'sdk-missing',
        message: 'Antigravity ACP does not support session forking.',
      },
      rewind: {
        supported: false,
        reason: 'sdk-missing',
        message: 'Antigravity ACP does not support rewind.',
      },
      abort: { supported: true },
      sameTurnSteer: { supported: true },
      memory: {
        supported: {
          supported: false,
          reason: 'not-implemented',
          message: 'Antigravity native auto-memory controls are not exposed via ACP.',
        },
      },
      extraDirs: {
        supported: false,
        reason: 'not-implemented',
        message: 'Antigravity ACP accepts extra directories only at session startup (--add-dir).',
      },
    };
  }

  async discoverModels(
    overrides?: Partial<Omit<AntigravityDiscoverOptions, 'binaryPath'>>,
  ): Promise<AntigravityAcpDiscoveryResult> {
    const authEnv = await this.deps.auth
      .getAuthEnv({ providerId: 'antigravity' })
      .catch(() => ({} as Record<string, string>));
    const discovery = await discoverAntigravityAcpModels({
      logger: this.deps.logger.child('antigravity:discover'),
      ...overrides,
      binaryPath: this.deps.binaryPath,
      env: { ...authEnv, ...(overrides?.env ?? {}) },
    });
    this.lastDiscovery = discovery;
    return discovery;
  }

  getLastDiscovery(): AntigravityAcpDiscoveryResult | null {
    return this.lastDiscovery;
  }

  override async refreshLocalModels(): Promise<boolean> {
    const discovery = await this.discoverModels();
    if (!discovery.authenticated) return false;
    const descriptors: ModelDescriptor[] = discovery.models.map(toAntigravityModelDescriptor);
    this.capabilities.availableModels.splice(
      0,
      this.capabilities.availableModels.length,
      ...descriptors,
    );
    return true;
  }

  async startSession(opts: StartSessionOptions): Promise<AntigravitySessionHandle> {
    if (opts.remoteHostId) {
      throw new NotSupportedError('remoteSession', {
        supported: false,
        reason: 'platform-limited',
        message: 'Antigravity ACP runs as a local-only subprocess and does not support SSH remotes.',
      });
    }

    const log = this.deps.logger.child(`antigravity:${opts.sessionId ?? 'anon'}`);
    const vendorOptions = opts.vendorOptions ?? {};

    const authEnv = await this.deps.auth
      .getAuthEnv({
        providerId: opts.providerId ?? 'antigravity',
        model: opts.model,
      })
      .catch(() => ({} as Record<string, string>));

    const authMethodId = resolveAuthMethodId(
      readOptionalString(vendorOptions.authMethodId),
      authEnv,
    );
    const geminiDir = readOptionalString(vendorOptions.geminiDir);
    const appDataDir = readOptionalString(vendorOptions.appDataDir);
    const tempBaseDir = readOptionalString(vendorOptions.tempBaseDir);
    const initializeTimeoutMs = readOptionalNumber(vendorOptions.initializeTimeoutMs);
    const requestTimeoutMs = readOptionalNumber(vendorOptions.requestTimeoutMs);
    const binaryPrefixArgs = readOptionalStringArray(vendorOptions.binaryPrefixArgs);
    const onConfigOptionsChange =
      typeof vendorOptions.onConfigOptionsChange === 'function'
        ? (vendorOptions.onConfigOptionsChange as (options: AcpSessionConfigOption[]) => void)
        : undefined;

    const extraDirs = [
      ...(opts.extraDirs ?? []),
      ...(opts[LIBRARY_READ_ROOT] ? [opts[LIBRARY_READ_ROOT]] : []),
    ];

    const sessionMemoryEnabled =
      (opts.makerMemoryEnabled ?? this.deps.runtimeConfig.makerMemoryEnabled ?? false) === true;
    const memoryScopeKey = sessionMemoryEnabled
      ? (opts.makerMemoryScopeKey ?? (await resolveMemoryScopeKey(opts.workingDir, opts.remoteHostId)))
      : (opts.makerMemoryScopeKey ?? opts.workingDir);

    let disposeMcpBridge: (() => void) | undefined;
    let mcpBridgeDisposed = false;
    const disposeMcpBridgeOnce = (): void => {
      if (mcpBridgeDisposed) return;
      mcpBridgeDisposed = true;
      try {
        disposeMcpBridge?.();
      } catch (err) {
        log.warn('antigravity MCP bridge dispose failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    const mcpCtx: McpProviderContext = {
      agentKind: 'antigravity',
      workingDir: opts.workingDir,
      sessionId: opts.sessionId,
      sessionInstanceId: opts.sessionInstanceId,
      memoryScopeKey,
      vendorOptions,
    };
    const vendorServers = readVendorMcpServers(vendorOptions);
    let mcpServers: AntigravityAcpMcpServerConfig[];
    if (this.deps.preparePiExtraSpawnConfig) {
      try {
        const botMcpPolicy = isolatedBotProfile(opts.botRuntimeProfile)?.mcpPolicy;
        const extra = await this.deps.preparePiExtraSpawnConfig(this.deps.mcpProviders ?? [], {
          agentKind: 'antigravity',
          sessionId: opts.sessionId,
          ...(opts.sessionInstanceId ? { sessionInstanceId: opts.sessionInstanceId } : {}),
          workingDir: opts.workingDir,
          ...(sessionMemoryEnabled || opts.makerMemoryScopeKey ? { memoryScopeKey } : {}),
          memoryEnabled: sessionMemoryEnabled,
          ...(botMcpPolicy ? { botMcpPolicy } : {}),
          vendorOptions,
          mcpCallerKind: 'root',
          mcpCallerAttested: true,
          ...(opts.remoteHostId ? { remoteHostId: opts.remoteHostId } : {}),
        });
        disposeMcpBridge = extra?.disposeSessionCtx;
        const bridgedServers = bridgeExtraConfigToAcpMcpServers(extra);
        const seen = new Set(vendorServers.map((s) => s.name));
        mcpServers = [
          ...vendorServers,
          ...bridgedServers.filter((s) => {
            if (seen.has(s.name)) return false;
            seen.add(s.name);
            return true;
          }),
        ];
      } catch (err) {
        log.warn('antigravity MCP bridge prep failed; falling back to direct HTTP MCP providers', {
          error: err instanceof Error ? err.message : String(err),
        });
        disposeMcpBridgeOnce();
        mcpBridgeDisposed = false;
        disposeMcpBridge = undefined;
        mcpServers = await resolveAcpMcpServers(this.deps.mcpProviders, mcpCtx, vendorServers, log);
      }
    } else {
      mcpServers = await resolveAcpMcpServers(this.deps.mcpProviders, mcpCtx, vendorServers, log);
    }
    mcpServers = prioritizeCindyAcpMcpServers(mcpServers);
    const registeredMcpServerNames = new Set(mcpServers.map((s) => s.name));
    log.info('antigravity: attaching MCP servers', {
      sessionId: opts.sessionId,
      count: mcpServers.length,
      names: mcpServers.map((s) => s.name),
    });
    const hasHttpMcpServers = mcpServers.some(isHttpMcpServer);

    const spawnEnv: NodeJS.ProcessEnv = { ...process.env, ...authEnv };
    if (hasHttpMcpServers) {
      mergeLoopbackNoProxy(spawnEnv);
    }

    let client: AntigravityAcpClient;
    try {
      client = new AntigravityAcpClient({
        binaryPath: this.deps.binaryPath,
        binaryPrefixArgs,
        cwd: opts.workingDir,
        env: spawnEnv,
        extraDirs,
        geminiDir,
        appDataDir,
        processPerSession: hasHttpMcpServers,
        tempBaseDir,
        initializeTimeoutMs,
        requestTimeoutMs,
        logger: log,
      });
    } catch (err) {
      disposeMcpBridgeOnce();
      throw err;
    }

    // Track handle via a mutable ref ahead of all listeners to prevent TDZ ReferenceError if the
    // child exits during startup config, and register an in-flight cleanup so agent.dispose() kills it.
    const handleRef: { current: AntigravitySessionHandle | undefined } = { current: undefined };
    let disposedDuringStartup = false;
    const activeCleanups = this.activeCleanups;
    const cleanupSession = async (): Promise<void> => {
      if (handleRef.current) {
        await handleRef.current.close();
        return;
      }
      disposedDuringStartup = true;
      await client.close('agent disposed');
      disposeMcpBridgeOnce();
    };
    activeCleanups.add(cleanupSession);

    let startupAuthError: AntigravityAuthRequiredError | null = null;
    let onLiveAuthRequired: ((authErr: AntigravityAuthRequiredError) => void) | null = null;

    // Attach BEFORE initialize/authenticate/session/new so startup auth URLs on stdout/stderr are never lost.
    client.onAuthRequired((authErr) => {
      log.warn('antigravity runtime signaled authentication required', {
        message: authErr.message,
      });
      if (onLiveAuthRequired) {
        onLiveAuthRequired(authErr);
      } else {
        startupAuthError ??= authErr;
      }
    });

    let initResult: AcpInitializeResult;
    let sessionResponse: AcpSessionResponse;
    try {
      initResult = await client.initialize();
      await client.authenticate(authMethodId);

      const appendedPrompt = assembleAppendedSystemPrompt(
        this.deps,
        opts,
        registeredMcpServerNames,
      );
      const sessionMeta = buildAntigravitySessionMeta(initResult, appendedPrompt);

      if (opts.resumeSessionId) {
        try {
          sessionResponse = await client.resumeSession({
            sessionId: opts.resumeSessionId,
            cwd: opts.workingDir,
            mcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          });
        } catch (resumeErr) {
          if (resumeErr instanceof AntigravityAuthRequiredError || startupAuthError) {
            throw resumeErr instanceof AntigravityAuthRequiredError ? resumeErr : startupAuthError;
          }
          log.warn('antigravity session/resume failed; falling back to session/new', {
            resumeSessionId: opts.resumeSessionId,
            error: resumeErr instanceof Error ? resumeErr.message : String(resumeErr),
          });
          const allowFallback = opts.onInvalidResumeSession
            ? await opts.onInvalidResumeSession(opts.resumeSessionId).catch(() => true)
            : true;
          if (!allowFallback) {
            throw resumeErr;
          }
          sessionResponse = await client.newSession({
            cwd: opts.workingDir,
            mcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          });
        }
      } else {
        sessionResponse = await client.newSession({
          cwd: opts.workingDir,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        });
      }
      if (startupAuthError) {
        throw startupAuthError;
      }
    } catch (err) {
      activeCleanups.delete(cleanupSession);
      await client.close('startup failed').catch(() => undefined);
      disposeMcpBridgeOnce();
      const authErr =
        err instanceof AntigravityAuthRequiredError
          ? err
          : (startupAuthError ?? client.getAuthRequiredError());
      if (authErr) {
        throw new AgentNotAuthenticatedError(
          'antigravity',
          formatAntigravityAuthErrorMessage(authErr.message),
        );
      }
      throw err;
    }

    if (disposedDuringStartup || client.isClosed()) {
      activeCleanups.delete(cleanupSession);
      await client.close('startup aborted').catch(() => undefined);
      disposeMcpBridgeOnce();
      throw new Error(
        disposedDuringStartup
          ? 'Antigravity agent was disposed during session startup'
          : 'Antigravity process exited during session startup',
      );
    }

    const sessionId = sessionResponse.sessionId;
    const promptCapabilities = initResult.agentCapabilities?.promptCapabilities;
    const supportsPromptSteering = antigravitySupportsPromptSteering(initResult);

    let configOptions: AcpSessionConfigOption[] = [...(sessionResponse.configOptions ?? [])];
    let discoveredModels: AntigravityAcpModelInfo[] = extractAntigravityModels(sessionResponse);
    const availableModes: AntigravityAcpModeInfo[] = extractAntigravityModes(sessionResponse);

    const initialSelection = extractAntigravityCurrentSelection(sessionResponse, discoveredModels);
    let currentModelId = initialSelection.modelId || '';
    let currentEffort: Effort | null = initialSelection.effort;
    let currentAcpModeId = extractAntigravityCurrentModeId(sessionResponse) ?? 'default';
    let currentPermissionMode: PermissionMode = opts.permissionMode ?? 'default';
    let previousPermissionMode: PermissionMode =
      currentPermissionMode === 'plan' ? 'default' : currentPermissionMode;
    let planModeEnabled = opts.planMode === true || currentPermissionMode === 'plan';

    const queue = createAsyncQueue<AgentEvent>();
    const oneShotState: OneShotState = { displayed: new Map(), pity: new Map() };
    let interactionResolver: InteractionResolver | null = null;
    let interactionSeq = 0;
    const pendingInteractions = new Map<string, PendingInteractionEntry>();
    let activePromptCount = 0;
    let preparingSendSeq = 0;
    let activePreparingSendSeq: number | null = null;
    const prepareControllers = new Set<AbortController>();
    let pendingTurnResult: {
      generation: number;
      stopReason: string;
      usage?: Record<string, unknown>;
    } | null = null;
    let pendingTurnError: {
      generation: number;
      message: string;
      reason?: string;
    } | null = null;
    let abortSeq = 0;
    let turnGeneration = 0;
    let settledTurnGeneration = 0;
    let closed = false;
    let closePromise: Promise<void> | null = null;

    const abortInFlightPrepares = (): void => {
      activePreparingSendSeq = null;
      for (const ctrl of [...prepareControllers]) {
        ctrl.abort();
      }
      prepareControllers.clear();
    };

    const verifiedSessionWindows = new Map<string, number>();
    let pendingModelSwitchTarget: string | null = null;

    const resolveEffectiveContextWindow = (
      modelId: string,
      windowOpts?: { contextWindowBudget?: number | null },
    ): number => {
      if (
        typeof windowOpts?.contextWindowBudget === 'number' &&
        Number.isFinite(windowOpts.contextWindowBudget) &&
        windowOpts.contextWindowBudget > 0
      ) {
        return Math.round(windowOpts.contextWindowBudget);
      }
      const serverVerified = verifiedSessionWindows.get(modelId);
      if (serverVerified !== undefined) {
        return serverVerified;
      }
      const configured = this.deps.resolveModelContextLimit?.('antigravity', modelId);
      if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
        return Math.round(configured);
      }
      return (
        discoveredModels.find((m) => m.id === modelId)?.contextWindow ??
        inferAntigravityContextWindow(modelId).contextWindow
      );
    };

    const initialContextWindow = resolveEffectiveContextWindow(currentModelId, {
      contextWindowBudget: opts.contextWindowBudget,
    });

    const refreshFromConfigOptions = (nextOptions: AcpSessionConfigOption[]): void => {
      configOptions = [...nextOptions];
      const nextSnapshot: Pick<AcpSessionResponse, 'configOptions' | 'models'> = {
        configOptions,
        models: sessionResponse.models,
      };
      discoveredModels = extractAntigravityModels(nextSnapshot);
      const modelCfg = findModelConfigOption(configOptions);
      if (modelCfg?.currentValue?.trim()) {
        currentModelId = modelCfg.currentValue.trim();
        translateCtx.contextWindow = resolveEffectiveContextWindow(currentModelId);
      }
      const thoughtCfg = findThoughtLevelConfigOption(configOptions);
      if (thoughtCfg?.currentValue?.trim() && isAntigravityEffort(thoughtCfg.currentValue.trim())) {
        currentEffort = thoughtCfg.currentValue.trim() as Effort;
      } else if (!thoughtCfg) {
        const activeInfo = discoveredModels.find((m) => m.id === currentModelId);
        if (activeInfo && activeInfo.efforts.length === 0) {
          currentEffort = null;
        }
      }
      onConfigOptionsChange?.(configOptions);
    };

    const translateCtx = createAntigravityTranslateContext(log, {
      contextWindow: initialContextWindow,
      onConfigOptionsUpdated: refreshFromConfigOptions,
      onContextWindowReported: (size) => {
        const target = pendingModelSwitchTarget ?? currentModelId;
        if (target) {
          verifiedSessionWindows.set(target, size);
        }
      },
      onCurrentModeUpdated: (modeId) => {
        currentAcpModeId = modeId;
        const nextPlanMode = modeId === 'plan';
        if (planModeEnabled !== nextPlanMode) {
          planModeEnabled = nextPlanMode;
          if (!nextPlanMode && currentPermissionMode === 'plan') {
            currentPermissionMode = previousPermissionMode;
          }
          queue.push({
            type: 'plan_mode_changed',
            data: { enabled: nextPlanMode },
            source: 'antigravity',
          });
        }
      },
    });

    const completeTurnOnce = (
      generation: number,
      stopReason: string,
      usage?: Record<string, unknown>,
    ): void => {
      if (generation <= settledTurnGeneration || generation !== turnGeneration) return;
      settledTurnGeneration = generation;
      activePromptCount = 0;
      pendingTurnResult = null;
      pendingTurnError = null;
      dismissPendingInteractions(
        stopReason === 'cancelled' ? 'session_aborted' : 'turn_completed',
        { resolveAs: 'deny' },
      );
      finalizeAntigravityTurn(queue, translateCtx, stopReason, usage);
    };

    const failTurnOnce = (
      generation: number,
      message: string,
      reason?: string,
    ): void => {
      if (generation <= settledTurnGeneration || generation !== turnGeneration) return;
      settledTurnGeneration = generation;
      activePromptCount = 0;
      pendingTurnResult = null;
      pendingTurnError = null;
      dismissPendingInteractions(reason ?? 'turn_failed', { resolveAs: 'deny' });
      failAntigravityTurn(queue, translateCtx, message, reason);
    };

    const dismissPendingInteractions = (
      reason: string,
      optsFilter?: { onlyToolApprovals?: boolean; resolveAs?: 'allow' | 'deny' },
    ): void => {
      const onlyToolApprovals = optsFilter?.onlyToolApprovals === true;
      const resolveAs = optsFilter?.resolveAs ?? 'deny';

      for (const [reqId, entry] of [...pendingInteractions.entries()]) {
        if (onlyToolApprovals && entry.isUserInput) continue;
        pendingInteractions.delete(reqId);
        entry.abortController.abort();
        entry.settle(
          { outcome: { outcome: 'cancelled' } },
          reason,
          resolveAs,
        );
      }
    };

    const resolvePermissionToBypass = (
      params: AcpRequestPermissionParams,
    ): AcpRequestPermissionResult => {
      const allowId = selectAcpPermissionOptionId(params.options, 'allow_once');
      return allowId
        ? { outcome: { outcome: 'selected', optionId: allowId } }
        : { outcome: { outcome: 'cancelled' } };
    };

    const handlePermissionRequest = async (
      params: AcpRequestPermissionParams,
    ): Promise<AcpRequestPermissionResult> => {
      if (closed) {
        return { outcome: { outcome: 'cancelled' } };
      }

      const options = Array.isArray(params.options) ? params.options : [];
      const isUserInput = isAntigravityUserInputRequest(params);

      // 1. Native user questions (`interaction_*`) MUST ALWAYS prompt the user, even in bypassPermissions.
      if (isUserInput) {
        const question = extractAntigravityUserInputQuestion(params);
        if (!question) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const resolver = interactionResolver;
        if (!resolver) {
          log.warn('antigravity ask_user_question received with no InteractionResolver; cancelling', {
            toolCallId: params.toolCall.toolCallId,
          });
          return { outcome: { outcome: 'cancelled' } };
        }

        const requestId = `antigravity-ask-${++interactionSeq}`;
        const interactionReq: InteractionRequest = {
          kind: 'ask_user_question',
          requestId,
          toolUseId: params.toolCall.toolCallId,
          questions: [question],
        };

        queue.push({
          type: 'interaction_request',
          data: interactionReq,
          source: 'antigravity',
        });

        return await runPendingInteraction(requestId, true, (ac) =>
          resolver(interactionReq, ac.signal).then((decision): AcpRequestPermissionResult => {
            if (decision.kind !== 'ask_user_question' || decision.dismissed) {
              return { outcome: { outcome: 'cancelled' } };
            }
            const optionId = resolveAntigravityUserInputOptionId(params, decision.answers);
            return optionId
              ? { outcome: { outcome: 'selected', optionId } }
              : { outcome: { outcome: 'cancelled' } };
          }),
        );
      }

      // 2. Tool approval requests: auto-approve under bypassPermissions ONLY when plan mode is inactive.
      if (currentPermissionMode === 'bypassPermissions' && !planModeEnabled) {
        return resolvePermissionToBypass(params);
      }

      const toolCall = isRecord(params.toolCall)
        ? params.toolCall
        : ({ toolCallId: '' } as AcpRequestPermissionParams['toolCall']);
      const toolName = extractAntigravityToolName(toolCall);
      const input = normalizeAntigravityToolInput(toolCall);

      const mcpTarget = resolveMcpToolTarget(toolName, registeredMcpServerNames);
      let mcpPolicy: McpToolApprovalPolicy | null = null;
      if (mcpTarget && this.deps.getMcpToolApprovalPolicy) {
        try {
          const resolved = this.deps.getMcpToolApprovalPolicy({
            serverName: mcpTarget.serverName,
            toolName: mcpTarget.toolName,
            toolParams: input,
          });
          mcpPolicy =
            resolved === 'auto-approve' || resolved === 'prompt' || resolved === 'prompt-each-time'
              ? resolved
              : 'prompt-each-time';
        } catch (err) {
          log.warn('antigravity MCP approval policy threw; falling back to prompt-each-time', {
            serverName: mcpTarget.serverName,
            error: err instanceof Error ? err.message : String(err),
          });
          mcpPolicy = 'prompt-each-time';
        }
      }
      if (mcpPolicy === 'auto-approve' && !planModeEnabled) {
        return resolvePermissionToBypass(params);
      }

      const resolver = interactionResolver;
      if (!resolver) {
        log.warn('antigravity permission request received with no InteractionResolver; rejecting', {
          toolCallId: toolCall.toolCallId,
          toolName,
        });
        const rejectId = selectAcpPermissionOptionId(options, 'reject_once');
        return rejectId
          ? { outcome: { outcome: 'selected', optionId: rejectId } }
          : { outcome: { outcome: 'cancelled' } };
      }

      const requestId = `antigravity-perm-${++interactionSeq}`;
      const hasAllowAlways =
        mcpPolicy !== 'prompt-each-time' &&
        options.some((opt) => isRecord(opt) && opt.kind === 'allow_always');

      const interactionReq: InteractionRequest = {
        kind: 'permission',
        requestId,
        toolUseId: toolCall.toolCallId,
        toolName,
        input,
        ...(typeof toolCall.title === 'string' && toolCall.title ? { title: toolCall.title } : {}),
        ...(hasAllowAlways
          ? { suggestions: this.createSessionPermissionUpdates({ toolName }) }
          : {}),
        metadata: {
          provider: 'antigravity',
          ...(typeof toolCall.kind === 'string' && toolCall.kind ? { kind: toolCall.kind } : {}),
          options,
        },
      };

      queue.push({
        type: 'interaction_request',
        data: interactionReq,
        source: 'antigravity',
      });

      return await runPendingInteraction(
        requestId,
        false,
        (ac) =>
          resolver(interactionReq, ac.signal).then((decision): AcpRequestPermissionResult => {
            if (decision.kind !== 'permission') {
              return { outcome: { outcome: 'cancelled' } };
            }
            if (decision.behavior === 'allow') {
              const intent =
                mcpPolicy !== 'prompt-each-time' &&
                this.permissionDecisionRequestsSessionApproval(decision)
                  ? 'allow_always'
                  : 'allow_once';
              const optionId = selectAcpPermissionOptionId(options, intent);
              return optionId
                ? { outcome: { outcome: 'selected', optionId } }
                : { outcome: { outcome: 'cancelled' } };
            }
            const reason = decision.reason?.toLowerCase() ?? '';
            if (
              reason === 'cancel' ||
              reason === 'cancelled' ||
              reason === 'user_cancelled' ||
              reason === 'session_aborted' ||
              reason === 'session_closed'
            ) {
              return { outcome: { outcome: 'cancelled' } };
            }
            const rejectId = selectAcpPermissionOptionId(options, 'reject_once');
            return rejectId
              ? { outcome: { outcome: 'selected', optionId: rejectId } }
              : { outcome: { outcome: 'cancelled' } };
          }),
        params,
      );
    };

    const runPendingInteraction = (
      requestId: string,
      isUserInput: boolean,
      run: (ac: AbortController) => Promise<AcpRequestPermissionResult>,
      bypassSource?: AcpRequestPermissionParams,
    ): Promise<AcpRequestPermissionResult> => {
      return new Promise<AcpRequestPermissionResult>((resolve) => {
        const ac = new AbortController();
        let settled = false;

        const finish = (
          result: AcpRequestPermissionResult,
          dismissedReason?: string,
          resolvedAs?: 'allow' | 'deny',
        ): void => {
          if (settled) return;
          settled = true;
          pendingInteractions.delete(requestId);
          if (dismissedReason) {
            queue.push({
              type: 'interaction_dismissed',
              data: {
                requestId,
                reason: dismissedReason,
                ...(resolvedAs ? { resolvedAs } : {}),
              },
              source: 'antigravity',
            });
          }
          resolve(result);
        };

        pendingInteractions.set(requestId, {
          requestId,
          isUserInput,
          abortController: ac,
          settle: (result, reason, resolvedAs) => {
            if (resolvedAs === 'allow' && bypassSource) {
              finish(resolvePermissionToBypass(bypassSource), reason, 'allow');
            } else {
              finish(result, reason, resolvedAs);
            }
          },
        });

        void Promise.resolve()
          .then(() => run(ac))
          .then((result) => finish(result))
          .catch((err) => {
            log.warn('antigravity interactionResolver threw; cancelling interaction', {
              requestId,
              error: err instanceof Error ? err.message : String(err),
            });
            finish({ outcome: { outcome: 'cancelled' } });
          });
      });
    };

    client.onNotification((method, params) => {
      if (closed) return;
      if (method === 'session/update' && isRecord(params)) {
        const notification = params as unknown as AcpSessionUpdateNotification;
        const updateType = isRecord(notification.update)
          ? notification.update.sessionUpdate
          : undefined;
        if (
          !translateCtx.isStreaming &&
          activePromptCount === 0 &&
          (updateType === 'agent_message_chunk' ||
            updateType === 'agent_thought_chunk' ||
            updateType === 'tool_call' ||
            updateType === 'tool_call_update')
        ) {
          log.debug('antigravity: ignored late post-turn session/update', {
            sessionUpdate: updateType,
          });
          return;
        }
        translateAntigravitySessionUpdate(notification, queue, translateCtx);
      }
    });

    client.setRequestHandler(async (method, params) => {
      if (method === 'session/request_permission' && isRecord(params)) {
        return await handlePermissionRequest(params as unknown as AcpRequestPermissionParams);
      }
      throw new Error(`Unsupported ACP client method: ${method}`);
    });

    client.onClose((info) => {
      disposeMcpBridgeOnce();
      dismissPendingInteractions('session_closed', { resolveAs: 'deny' });
      if (!closed && activePromptCount > 0) {
        failTurnOnce(
          turnGeneration,
          `Antigravity process exited unexpectedly (${info.reason})`,
          'process_exited',
        );
      }
      if (!closed) {
        closed = true;
        abortInFlightPrepares();
        activeCleanups.delete(cleanupSession);
        queue.end();
      }
    });

    const applyEffort = async (
      effort: Effort,
      effortOpts?: { allowDefaultConfigId?: boolean },
    ): Promise<boolean> => {
      const thoughtOption = findThoughtLevelConfigOption(configOptions);
      const modelInfo = discoveredModels.find((m) => m.id === currentModelId);
      const modelEfforts = modelInfo?.efforts ?? [];

      if (modelInfo && modelEfforts.length === 0) {
        log.warn('antigravity setEffort skipped: current model exposes no thought_level option', {
          model: currentModelId,
          requestedEffort: effort,
          activeEffort: currentEffort,
        });
        return false;
      }

      if (!thoughtOption && !(effortOpts?.allowDefaultConfigId && modelEfforts.length > 0)) {
        log.warn('antigravity setEffort skipped: current model exposes no thought_level option', {
          model: currentModelId,
          requestedEffort: effort,
          activeEffort: currentEffort,
        });
        return false;
      }

      const allowedValues = thoughtOption
        ? flattenSelectOptions(thoughtOption).map((o) => o.value)
        : [];
      const supportedByModel =
        modelEfforts.length > 0 ? modelEfforts.includes(effort) : isAntigravityEffort(effort);
      const supportedByConfig =
        allowedValues.length > 0 ? allowedValues.includes(effort) : isAntigravityEffort(effort);

      if (!supportedByModel || !supportedByConfig) {
        log.warn('antigravity setEffort skipped: requested effort is not in advertised options', {
          model: currentModelId,
          requestedEffort: effort,
          activeEffort: currentEffort,
          allowedValues,
          modelEfforts,
        });
        return false;
      }

      const res = await client.setConfigOption({
        sessionId,
        configId: thoughtOption?.id ?? 'thought_level',
        value: effort,
      });
      if (Array.isArray(res.configOptions) && res.configOptions.length > 0) {
        refreshFromConfigOptions(res.configOptions);
        const reportedThought = findThoughtLevelConfigOption(res.configOptions)?.currentValue?.trim();
        if (!reportedThought || !isAntigravityEffort(reportedThought)) {
          currentEffort = effort;
        }
      } else {
        currentEffort = effort;
      }
      return true;
    };

    const applyModel = async (
      modelId: string,
      modelOpts?: {
        providerId?: string | null;
        effort?: Effort;
        thinkingEnabled?: boolean;
        contextWindowBudget?: number | null;
      },
    ): Promise<void> => {
      const trimmed = modelId.trim();
      if (!trimmed) return;
      const modelOption = findModelConfigOption(configOptions);
      const configId = modelOption?.id ?? 'model';
      const priorEffort = currentEffort;
      let usedLegacySetModel = false;
      let serverReportedModel = false;

      pendingModelSwitchTarget = trimmed;
      try {
        try {
          const res = await client.setConfigOption({
            sessionId,
            configId,
            value: trimmed,
          });
          if (Array.isArray(res.configOptions) && res.configOptions.length > 0) {
            refreshFromConfigOptions(res.configOptions);
            serverReportedModel = Boolean(findModelConfigOption(res.configOptions)?.currentValue?.trim());
          }
        } catch (err) {
          const shouldFallback =
            err instanceof AntigravityAcpRpcError &&
            (err.code === -32601 || (!modelOption && err.code === -32602));
          if (!shouldFallback) throw err;
          await client.setModel({ sessionId, modelId: trimmed });
          usedLegacySetModel = true;
        }

        if (!serverReportedModel) {
          currentModelId = trimmed;
        }
      } finally {
        pendingModelSwitchTarget = null;
      }
      const nextModelInfo = discoveredModels.find((m) => m.id === currentModelId);
      translateCtx.contextWindow = resolveEffectiveContextWindow(currentModelId, {
        contextWindowBudget: modelOpts?.contextWindowBudget,
      });

      if (modelOpts?.effort) {
        await applyEffort(modelOpts.effort, { allowDefaultConfigId: usedLegacySetModel });
        return;
      }

      if (usedLegacySetModel) {
        // Legacy `session/set_model` does not refresh configOptions or carry over
        // thought_level; re-apply active effort if supported by the target model.
        if (nextModelInfo && nextModelInfo.efforts.length === 0) {
          currentEffort = null;
          return;
        }
        const targetEffort =
          priorEffort && (!nextModelInfo || nextModelInfo.efforts.includes(priorEffort))
            ? priorEffort
            : (nextModelInfo?.defaultEffort ?? null);
        if (
          targetEffort &&
          (findThoughtLevelConfigOption(configOptions) || (nextModelInfo && nextModelInfo.efforts.length > 0))
        ) {
          try {
            const applied = await applyEffort(targetEffort, { allowDefaultConfigId: true });
            if (!applied) {
              currentEffort = null;
            }
          } catch (effortErr) {
            if (
              effortErr instanceof AntigravityAcpRpcError &&
              (effortErr.code === -32601 || effortErr.code === -32602)
            ) {
              log.warn('antigravity setModel fallback: thought_level re-apply unsupported by runtime', {
                model: currentModelId,
                effort: targetEffort,
                error: effortErr.message,
              });
              currentEffort = null;
            } else {
              throw effortErr;
            }
          }
        } else {
          currentEffort = null;
        }
        return;
      }

      const updatedThought = findThoughtLevelConfigOption(configOptions);
      if (updatedThought?.currentValue && isAntigravityEffort(updatedThought.currentValue)) {
        currentEffort = updatedThought.currentValue;
      } else if (nextModelInfo) {
        if (currentEffort && nextModelInfo.efforts.includes(currentEffort)) {
          // Retain current effort if supported by new model.
        } else {
          currentEffort = nextModelInfo.defaultEffort;
        }
      }
    };

    const syncAcpSessionMode = async (): Promise<void> => {
      const effectiveMode: PermissionMode = planModeEnabled ? 'plan' : currentPermissionMode;
      const targetAcpMode = mapCindyPermissionModeToAcpMode(effectiveMode, availableModes);
      if (!targetAcpMode || targetAcpMode === currentAcpModeId) {
        return;
      }
      await client.setMode({ sessionId, modeId: targetAcpMode });
      currentAcpModeId = targetAcpMode;
    };

    // Apply requested initial model, effort, and ACP session mode after session creation.
    try {
      const requestedModel = opts.model?.trim();
      let modelSwitched = false;
      if (requestedModel && requestedModel !== currentModelId) {
        const modelOptions = flattenSelectOptions(findModelConfigOption(configOptions));
        const advertisedModelIds = [
          ...new Set([
            ...modelOptions.map((opt) => opt.value),
            ...discoveredModels.map((m) => m.id),
          ]),
        ];
        const known =
          advertisedModelIds.length === 0 || advertisedModelIds.includes(requestedModel);
        if (known) {
          await applyModel(requestedModel, { effort: opts.effort });
          modelSwitched = true;
        } else {
          log.warn(
            'antigravity startup: requested model is not in advertised options; keeping active model',
            {
              requestedModel,
              activeModel: currentModelId,
              advertisedModels: advertisedModelIds,
            },
          );
        }
      }
      if (!modelSwitched && opts.effort && opts.effort !== currentEffort) {
        await applyEffort(opts.effort);
      }

      await syncAcpSessionMode();
    } catch (err) {
      activeCleanups.delete(cleanupSession);
      await client.close('initial session configuration failed').catch(() => undefined);
      disposeMcpBridgeOnce();
      const authErr =
        err instanceof AntigravityAuthRequiredError
          ? err
          : (startupAuthError ?? client.getAuthRequiredError());
      if (authErr) {
        throw new AgentNotAuthenticatedError(
          'antigravity',
          formatAntigravityAuthErrorMessage(authErr.message),
        );
      }
      throw err;
    }

    const postConfigAuthErr = startupAuthError ?? client.getAuthRequiredError();
    if (postConfigAuthErr) {
      activeCleanups.delete(cleanupSession);
      await client.close('startup auth required').catch(() => undefined);
      disposeMcpBridgeOnce();
      throw new AgentNotAuthenticatedError(
        'antigravity',
        formatAntigravityAuthErrorMessage(postConfigAuthErr.message),
      );
    }
    if (disposedDuringStartup || closed || client.isClosed()) {
      activeCleanups.delete(cleanupSession);
      await client.close('startup aborted').catch(() => undefined);
      disposeMcpBridgeOnce();
      throw new Error(
        disposedDuringStartup
          ? 'Antigravity agent was disposed during session startup'
          : 'Antigravity process exited during session startup',
      );
    }

    onLiveAuthRequired = (authErr) => {
      if (closed) return;
      if (activePromptCount > 0) {
        failTurnOnce(turnGeneration, authErr.message, 'auth_required');
      } else {
        dismissPendingInteractions('auth_required', { resolveAs: 'deny' });
      }
    };

    const dispatchPromptTurn = async (
      blocks: AcpContentBlock[],
      generation: number,
    ): Promise<void> => {
      const { response } = await client.dispatchPrompt({
        sessionId,
        prompt: blocks,
      });

      void response.then(
        (result) => {
          if (closed || generation !== turnGeneration || generation <= settledTurnGeneration) return;
          activePromptCount = Math.max(0, activePromptCount - 1);
          if (activePromptCount > 0) {
            // A steering prompt is still in flight for the same turn.
            pendingTurnResult = {
              generation,
              stopReason: result.stopReason,
              usage: result.usage,
            };
            return;
          }
          completeTurnOnce(generation, result.stopReason, result.usage);
        },
        (err) => {
          if (closed || generation !== turnGeneration || generation <= settledTurnGeneration) return;
          activePromptCount = Math.max(0, activePromptCount - 1);
          const reason =
            err instanceof AntigravityAuthRequiredError ? 'auth_required' : undefined;
          const message = err instanceof Error ? err.message : String(err);
          if (activePromptCount > 0) {
            pendingTurnError = { generation, message, reason };
            return;
          }
          failTurnOnce(generation, message, reason);
        },
      );
    };

    queue.push({
      type: 'session_id',
      data: sessionId,
      source: 'antigravity',
    });

    const sessionHandle: AntigravitySessionHandle = {
      get id() {
        return sessionId;
      },
      agentKind: 'antigravity',
      get model() {
        return currentModelId;
      },

      async send(message: UserMessage, sendOpts?: SendOptions): Promise<void> {
        if (closed || client.isClosed()) {
          throw new Error('Antigravity session is closed');
        }
        if (sendOpts?.signal?.aborted) {
          throw new Error('Antigravity send aborted before dispatch');
        }
        if (activePromptCount > 0 || activePreparingSendSeq !== null) {
          throw new Error('Antigravity session already has an active turn; use steer() to send mid-turn');
        }

        const startAbortSeq = abortSeq;
        const myPreparingSeq = ++preparingSendSeq;
        activePreparingSendSeq = myPreparingSeq;
        const prepareController = new AbortController();
        prepareControllers.add(prepareController);
        const onCallerAbort = () => {
          if (activePreparingSendSeq === myPreparingSeq) {
            activePreparingSendSeq = null;
          }
          prepareController.abort();
        };
        sendOpts?.signal?.addEventListener('abort', onCallerAbort, { once: true });

        let blocks: AcpContentBlock[];
        try {
          blocks = await buildAntigravityPromptBlocks(
            message,
            promptCapabilities,
            log,
            prepareController.signal,
          );
        } catch (err) {
          if (closed || client.isClosed()) {
            throw new Error('Antigravity session is closed');
          }
          if (
            abortSeq !== startAbortSeq ||
            sendOpts?.signal?.aborted ||
            prepareController.signal.aborted
          ) {
            throw new Error('Antigravity send aborted before dispatch');
          }
          throw err;
        } finally {
          sendOpts?.signal?.removeEventListener('abort', onCallerAbort);
          prepareControllers.delete(prepareController);
          if (activePreparingSendSeq === myPreparingSeq) {
            activePreparingSendSeq = null;
          }
        }

        if (closed || client.isClosed()) {
          throw new Error('Antigravity session is closed');
        }
        if (
          abortSeq !== startAbortSeq ||
          sendOpts?.signal?.aborted ||
          prepareController.signal.aborted
        ) {
          throw new Error('Antigravity send aborted before dispatch');
        }
        if (activePromptCount > 0) {
          throw new Error('Antigravity session already has an active turn; use steer() to send mid-turn');
        }

        const pick = pickTurnStartStatus(sendOpts?.userName, oneShotState);
        if (pick.oneShotId) {
          oneShotState.displayed.set(
            pick.oneShotId,
            (oneShotState.displayed.get(pick.oneShotId) ?? 0) + 1,
          );
          oneShotState.pity.delete(pick.oneShotId);
        }

        turnGeneration += 1;
        const generation = turnGeneration;
        pendingTurnResult = null;
        pendingTurnError = null;
        activePromptCount = 1;
        beginAntigravityTurn(queue, translateCtx, pick.text);

        try {
          await dispatchPromptTurn(blocks, generation);
        } catch (err) {
          const reason =
            err instanceof AntigravityAuthRequiredError ? 'auth_required' : undefined;
          const message = err instanceof Error ? err.message : String(err);
          if (!closed) {
            failTurnOnce(generation, message, reason);
          } else {
            activePromptCount = 0;
            translateCtx.isStreaming = false;
            settledTurnGeneration = Math.max(settledTurnGeneration, generation);
          }
          throw err;
        }
      },

      async steer(message: UserMessage): Promise<void> {
        if (closed || client.isClosed()) {
          throw new Error('Antigravity session is closed');
        }
        if (activePromptCount <= 0) {
          throw new Error('Antigravity session has no active turn to steer');
        }
        if (!supportsPromptSteering) {
          throw new NotSupportedError('sameTurnSteer', {
            supported: false,
            reason: 'sdk-missing',
            message: 'Antigravity runtime < 1.5.0 does not support mid-turn prompt steering.',
          });
        }
        const startAbortSeq = abortSeq;
        const startGeneration = turnGeneration;
        const prepareController = new AbortController();
        prepareControllers.add(prepareController);

        let blocks: AcpContentBlock[];
        try {
          blocks = await buildAntigravityPromptBlocks(
            message,
            promptCapabilities,
            log,
            prepareController.signal,
          );
        } catch (err) {
          if (closed || client.isClosed()) {
            throw new Error('Antigravity session is closed');
          }
          if (abortSeq !== startAbortSeq || prepareController.signal.aborted) {
            throw new Error('Antigravity steer aborted before dispatch');
          }
          throw err;
        } finally {
          prepareControllers.delete(prepareController);
        }

        if (closed || client.isClosed()) {
          throw new Error('Antigravity session is closed');
        }
        if (abortSeq !== startAbortSeq || prepareController.signal.aborted) {
          throw new Error('Antigravity steer aborted before dispatch');
        }
        if (
          activePromptCount <= 0 ||
          turnGeneration !== startGeneration ||
          startGeneration <= settledTurnGeneration
        ) {
          throw new Error('Antigravity session has no active turn to steer');
        }

        activePromptCount += 1;
        try {
          await dispatchPromptTurn(blocks, startGeneration);
        } catch (err) {
          if (startGeneration === turnGeneration && startGeneration > settledTurnGeneration) {
            activePromptCount = Math.max(0, activePromptCount - 1);
            if (activePromptCount === 0 && !closed) {
              if (err instanceof AntigravityAuthRequiredError) {
                failTurnOnce(startGeneration, err.message, 'auth_required');
              } else if (pendingTurnResult?.generation === startGeneration) {
                completeTurnOnce(
                  startGeneration,
                  pendingTurnResult.stopReason,
                  pendingTurnResult.usage,
                );
              } else if (pendingTurnError?.generation === startGeneration) {
                failTurnOnce(
                  startGeneration,
                  pendingTurnError.message,
                  pendingTurnError.reason,
                );
              } else {
                failTurnOnce(
                  startGeneration,
                  err instanceof Error ? err.message : String(err),
                );
              }
            }
          }
          throw err;
        }
      },

      async abort(): Promise<void> {
        abortSeq += 1;
        abortInFlightPrepares();
        dismissPendingInteractions('session_aborted', { resolveAs: 'deny' });
        if (closed || client.isClosed() || activePromptCount <= 0) return;
        await client.cancel(sessionId);
      },

      async close(): Promise<void> {
        if (closePromise) return closePromise;
        closed = true;
        abortInFlightPrepares();
        activeCleanups.delete(cleanupSession);
        closePromise = (async () => {
          try {
            dismissPendingInteractions('session_closed', { resolveAs: 'deny' });
            if (!client.isClosed()) {
              await client.closeSession(sessionId, 2_000).catch(() => undefined);
            }
            await client.close('session close').catch(() => undefined);
          } finally {
            disposeMcpBridgeOnce();
          }
          activePromptCount = 0;
          translateCtx.isStreaming = false;
          queue.end();
        })();
        return closePromise;
      },

      events(): AsyncIterable<AgentEvent> {
        return queue;
      },

      getUsageSnapshot(): UsageSnapshot {
        return antigravityUsageSnapshotOf(translateCtx);
      },

      setInteractionResolver(resolver: InteractionResolver): void {
        interactionResolver = resolver;
      },

      async setModel(modelId, modelOpts): Promise<void> {
        if (closed || client.isClosed()) {
          throw new Error('Antigravity session is closed');
        }
        await applyModel(modelId, modelOpts);
      },

      async switchModel(modelId, modelOpts): Promise<void> {
        await sessionHandle.setModel!(modelId, modelOpts);
      },

      async setEffort(effort: Effort): Promise<void> {
        if (closed || client.isClosed()) {
          throw new Error('Antigravity session is closed');
        }
        await applyEffort(effort);
      },

      getEffort(): Effort | null {
        return currentEffort;
      },

      async setPermissionMode(mode: PermissionMode): Promise<void> {
        if (closed || client.isClosed()) {
          throw new Error('Antigravity session is closed');
        }
        if (mode === 'plan') {
          if (currentPermissionMode !== 'plan') {
            previousPermissionMode = currentPermissionMode;
          }
          currentPermissionMode = 'plan';
          planModeEnabled = true;
        } else {
          currentPermissionMode = mode;
          previousPermissionMode = mode;
          if (planModeEnabled) {
            planModeEnabled = false;
          }
        }
        if (mode === 'bypassPermissions' && !planModeEnabled) {
          dismissPendingInteractions('permission_mode_bypass', {
            onlyToolApprovals: true,
            resolveAs: 'allow',
          });
        }
        await syncAcpSessionMode();
      },

      async setPlanMode(enabled: boolean): Promise<void> {
        if (closed || client.isClosed()) {
          throw new Error('Antigravity session is closed');
        }
        if (enabled) {
          if (currentPermissionMode !== 'plan') {
            previousPermissionMode = currentPermissionMode;
          }
          planModeEnabled = true;
        } else {
          planModeEnabled = false;
          if (currentPermissionMode === 'plan') {
            currentPermissionMode = previousPermissionMode;
          }
          if (currentPermissionMode === 'bypassPermissions') {
            dismissPendingInteractions('permission_mode_bypass', {
              onlyToolApprovals: true,
              resolveAs: 'allow',
            });
          }
        }
        await syncAcpSessionMode();
      },

      getPlanMode(): boolean {
        return planModeEnabled;
      },

      isTurnRunning(): boolean {
        return activePromptCount > 0;
      },

      getConfigOptions(): readonly AcpSessionConfigOption[] {
        return configOptions;
      },

      getDiscoveredModels(): readonly AntigravityAcpModelInfo[] {
        return discoveredModels;
      },

      getAvailableModes(): readonly AntigravityAcpModeInfo[] {
        return availableModes;
      },
    };

    handleRef.current = sessionHandle;
    return sessionHandle;
  }

  override async dispose(): Promise<void> {
    const cleanups = [...this.activeCleanups];
    this.activeCleanups.clear();
    await Promise.allSettled(cleanups.map((cleanup) => cleanup()));
  }
}

export {
  AntigravityAcpClient,
  AntigravityAcpRpcError,
  AntigravityAuthRequiredError,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  DEFAULT_ACP_INITIALIZE_TIMEOUT_MS,
  DEFAULT_ACP_REQUEST_TIMEOUT_MS,
  EXIT_STDOUT_DRAIN_FALLBACK_MS,
  MAX_ACP_JSONL_CHARS,
  MAX_STDERR_TAIL_CHARS,
  buildAntigravityAcpArgs,
  terminateAcpChildProcess,
  type AntigravityAcpArgOptions,
  type AntigravityAcpClientOptions,
  type TerminateAcpChildProcessOptions,
} from './acp-client.js';

export {
  ANTIGRAVITY_ACP_PROTOCOL_VERSION,
  ANTIGRAVITY_EFFORT_LEVELS,
  CINDY_ACP_CLIENT_INFO,
  antigravitySupportsPromptSteering,
  antigravitySupportsSystemPromptAppend,
  buildAntigravitySessionMeta,
  extractAntigravityCurrentModeId,
  extractAntigravityCurrentSelection,
  extractAntigravityMcpCall,
  extractAntigravityModes,
  extractAntigravityModels,
  extractAntigravityTierName,
  extractAntigravityToolName,
  extractAntigravityUserInputQuestion,
  findModeConfigOption,
  findModelConfigOption,
  findThoughtLevelConfigOption,
  inferAntigravityContextWindow,
  isAntigravityEffort,
  isAntigravityUserInputRequest,
  mapCindyPermissionModeToAcpMode,
  normalizeAntigravityToolInput,
  resolveAntigravityUserInputOptionId,
  selectAcpPermissionOptionId,
  toAntigravityModelDescriptor,
  type AcpAgentCapabilities,
  type AcpAuthMethod,
  type AcpAuthenticateParams,
  type AcpAuthenticateResult,
  type AcpAvailableMode,
  type AcpAvailableModel,
  type AcpClientCapabilities,
  type AcpClientInfo,
  type AcpContentBlock,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpPermissionOption,
  type AcpPromptCapabilities,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionConfigOption,
  type AcpSessionNewParams,
  type AcpSessionPromptParams,
  type AcpSessionPromptResult,
  type AcpSessionResponse,
  type AcpSessionResumeParams,
  type AcpSessionUpdate,
  type AcpSessionUpdateNotification,
  type AcpSetConfigOptionParams,
  type AcpSetConfigOptionResult,
  type AcpSetModeParams,
  type AcpSetModelParams,
  type AcpToolCallUpdatePayload,
  type AntigravityAcpDiscoveryResult,
  type AntigravityAcpMcpServerConfig,
  type AntigravityAcpModeInfo,
  type AntigravityAcpModelInfo,
  type AntigravityEffort,
} from './protocol.js';
