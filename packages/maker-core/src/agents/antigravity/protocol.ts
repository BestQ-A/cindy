/**
 * Antigravity ACP (Agent Client Protocol) wire types & pure normalization helpers.
 *
 * Strictly zero Electron dependencies. Follows documented `agy acp` JSON-RPC 2.0
 * schemas observed on `agy 1.5.x` and Cindy's unified maker-core contracts.
 */

import { createHash } from 'node:crypto';
import type { Effort, PermissionMode } from '../../types/common.js';
import type { ModelDescriptor } from '../../types/capabilities.js';
import type { AskUserQuestionItem } from '../../types/events.js';

export const ANTIGRAVITY_ACP_PROTOCOL_VERSION = 1;

/**
 * Honest ACP client identity for Cindy. Never spoof another client name.
 */
export const CINDY_ACP_CLIENT_INFO: Readonly<AcpClientInfo> = {
  name: 'cindy',
  title: 'Cindy',
  version: '0.0.0',
};

export const ANTIGRAVITY_EFFORT_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type AntigravityEffort = (typeof ANTIGRAVITY_EFFORT_LEVELS)[number];

const ANTIGRAVITY_EFFORT_SET = new Set<string>(ANTIGRAVITY_EFFORT_LEVELS);
const PROMPT_STEERING_MIN_VERSION = [1, 5, 0] as const;

const TOOL_TEXT_LIMIT = 8_000;
const TOOL_TEXT_TRUNCATED = '[Earlier output truncated]\n\n';
const COMMAND_LINE_TRUNCATED = '\n\n[Command truncated]';
const QUESTION_LABEL_LIMIT = 512;

const COMMAND_LINE_FIELDS = new Set(['CommandLine', 'command_line', 'commandLine', 'command']);
const COMMAND_TEXT_FIELDS = new Set([
  'aggregatedOutput',
  'combinedOutput',
  'combined_output',
  'output',
  'text',
]);

// ── JSON-RPC 2.0 Wire Types ─────────────────────────────────────────────────

export type AcpJsonRpcId = string | number;

export interface AcpJsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface AcpJsonRpcRequest {
  jsonrpc: '2.0';
  id: AcpJsonRpcId;
  method: string;
  params?: unknown;
}

export interface AcpJsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface AcpJsonRpcResponse {
  jsonrpc: '2.0';
  id: AcpJsonRpcId | null;
  result?: unknown;
  error?: AcpJsonRpcErrorObject;
}

// ── ACP Handshake & Session Types ───────────────────────────────────────────

export interface AcpClientInfo {
  name: string;
  title?: string;
  version: string;
}

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
}

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities: AcpClientCapabilities;
  clientInfo: AcpClientInfo;
}

export interface AcpPromptCapabilities {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: AcpPromptCapabilities;
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
  };
  _meta?: Record<string, unknown>;
}

export interface AcpAuthMethod {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: AcpAuthMethod[];
  _meta?: Record<string, unknown>;
}

export interface AcpAuthenticateParams {
  methodId: string;
}

export interface AcpAuthenticateResult {
  authenticated?: boolean;
  tierName?: string;
  tier?: string;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AcpHttpHeader {
  name: string;
  value: string;
}

export type AntigravityAcpMcpServerConfig =
  | {
      type: 'http';
      name: string;
      url: string;
      headers?: AcpHttpHeader[];
    }
  | {
      type: 'sse';
      name: string;
      url: string;
      headers?: AcpHttpHeader[];
    }
  | {
      name: string;
      command: string;
      args: string[];
      env?: AcpHttpHeader[];
    };

export interface AcpSessionNewParams {
  cwd: string;
  mcpServers: AntigravityAcpMcpServerConfig[];
  _meta?: Record<string, unknown>;
}

export interface AcpSessionResumeParams {
  sessionId: string;
  cwd: string;
  mcpServers: AntigravityAcpMcpServerConfig[];
  _meta?: Record<string, unknown>;
}

export interface AcpSelectOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface AcpSelectOptionGroup {
  label?: string;
  options: AcpSelectOptionValue[];
}

export interface AcpSessionConfigOption {
  id: string;
  category?: string;
  name?: string;
  description?: string;
  type: string;
  currentValue?: string;
  options?: Array<AcpSelectOptionValue | AcpSelectOptionGroup>;
}

export interface AcpAvailableModel {
  modelId: string;
  name: string;
  description?: string;
  _meta?: Record<string, unknown>;
}

export interface AcpAvailableMode {
  id: string;
  name: string;
  description?: string;
}

export interface AcpSessionResponse {
  sessionId: string;
  configOptions?: AcpSessionConfigOption[];
  models?: {
    currentModelId?: string;
    availableModels?: AcpAvailableModel[];
  };
  modes?: {
    currentModeId?: string;
    availableModes?: AcpAvailableMode[];
  };
  _meta?: Record<string, unknown>;
}

export interface AcpSetConfigOptionParams {
  sessionId: string;
  configId: string;
  value: string;
}

export interface AcpSetConfigOptionResult {
  configOptions?: AcpSessionConfigOption[];
}

export interface AcpSetModelParams {
  sessionId: string;
  modelId: string;
}

export interface AcpSetModeParams {
  sessionId: string;
  modeId: string;
}

// ── ACP Prompt & Content Block Types ────────────────────────────────────────

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType?: string; size?: number }
  | { type: 'resource'; resource: { uri: string; mimeType?: string; text: string } };

export interface AcpSessionPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[];
}

export interface AcpSessionPromptResult {
  stopReason: string;
  usage?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

// ── ACP Session Updates & Permission Requests ───────────────────────────────

export interface AcpToolCallLocation {
  path: string;
  line?: number;
}

export interface AcpToolCallUpdatePayload {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
  locations?: AcpToolCallLocation[];
  _meta?: Record<string, unknown>;
}

export type AcpSessionUpdate =
  | {
      sessionUpdate: 'agent_message_chunk';
      content: AcpContentBlock | Record<string, unknown>;
    }
  | {
      sessionUpdate: 'agent_thought_chunk';
      content: AcpContentBlock | Record<string, unknown>;
    }
  | ({
      sessionUpdate: 'tool_call';
    } & AcpToolCallUpdatePayload)
  | ({
      sessionUpdate: 'tool_call_update';
    } & AcpToolCallUpdatePayload)
  | {
      sessionUpdate: 'config_option_update';
      configOptions: AcpSessionConfigOption[];
    }
  | {
      sessionUpdate: 'current_mode_update';
      currentModeId: string;
    }
  | {
      sessionUpdate: 'usage_update';
      used?: number;
      size?: number;
      contextWindow?: number;
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      cost?: { amount?: number; currency?: string } | number;
      [key: string]: unknown;
    }
  | {
      sessionUpdate: 'plan';
      entries?: unknown[];
    }
  | {
      sessionUpdate: string;
      [key: string]: unknown;
    };

export interface AcpSessionUpdateNotification {
  sessionId: string;
  update: AcpSessionUpdate;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
  _meta?: Record<string, unknown>;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall: AcpToolCallUpdatePayload;
  options: AcpPermissionOption[];
}

export interface AcpRequestPermissionResult {
  outcome:
    | { outcome: 'selected'; optionId: string }
    | { outcome: 'cancelled' };
}

// ── Discovery Result Types ──────────────────────────────────────────────────

export interface AntigravityAcpModelInfo {
  id: string;
  displayName: string;
  description?: string;
  contextWindow: number;
  contextWindowVerified: boolean;
  efforts: Effort[];
  defaultEffort: Effort | null;
}

export interface AntigravityAcpModeInfo {
  id: string;
  name: string;
  description?: string;
}

export interface AntigravityAcpDiscoveryResult {
  authenticated: boolean;
  version?: string;
  tierName?: string;
  currentModelId?: string;
  currentEffort?: Effort | null;
  currentModeId?: string;
  models: AntigravityAcpModelInfo[];
  modes: AntigravityAcpModeInfo[];
  error?: string;
}

// ── Capability & Metadata Helpers ───────────────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isAntigravityEffort(value: unknown): value is AntigravityEffort {
  return typeof value === 'string' && ANTIGRAVITY_EFFORT_SET.has(value);
}

function parseSemver(version: string | undefined): [number, number, number] | undefined {
  if (!version) return undefined;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let i = 0; i < 3; i += 1) {
    const diff = left[i] - right[i];
    if (diff !== 0) return diff;
  }
  return 0;
}

export function antigravitySupportsPromptSteering(
  initResult: AcpInitializeResult | undefined,
): boolean {
  const parsed = parseSemver(initResult?.agentInfo?.version);
  if (!parsed) return false;
  return compareSemver(parsed, PROMPT_STEERING_MIN_VERSION) >= 0;
}

export function antigravitySupportsSystemPromptAppend(
  initResult: AcpInitializeResult | undefined,
): boolean {
  const meta = initResult?.agentCapabilities?._meta;
  if (!isRecord(meta)) return false;
  const agy = meta.antigravity;
  if (!isRecord(agy)) return false;
  const systemPrompt = agy.systemPrompt;
  return isRecord(systemPrompt) && systemPrompt.append === true;
}

export function buildAntigravitySessionMeta(
  initResult: AcpInitializeResult | undefined,
  appendedSystemPrompt: string | undefined,
): Record<string, unknown> | undefined {
  const trimmed = appendedSystemPrompt?.trim();
  if (!trimmed || !antigravitySupportsSystemPromptAppend(initResult)) {
    return undefined;
  }
  return {
    antigravity: {
      systemPrompt: {
        append: trimmed,
      },
    },
  };
}

export function extractAntigravityTierName(
  ...sources: Array<Record<string, unknown> | undefined>
): string | undefined {
  for (const src of sources) {
    if (!isRecord(src)) continue;
    const direct = readNonEmptyString(src.tierName) ?? readNonEmptyString(src.tier);
    if (direct) return direct;
    const meta = isRecord(src._meta) ? src._meta : undefined;
    if (!meta) continue;
    const metaDirect = readNonEmptyString(meta.tierName) ?? readNonEmptyString(meta.tier);
    if (metaDirect) return metaDirect;
    const agyMeta = isRecord(meta.antigravity) ? meta.antigravity : undefined;
    if (agyMeta) {
      const agyTier =
        readNonEmptyString(agyMeta.tierName) ??
        readNonEmptyString(agyMeta.tier) ??
        readNonEmptyString(agyMeta.subscriptionTier);
      if (agyTier) return agyTier;
    }
  }
  return undefined;
}

// ── ConfigOption & Model / Effort Extraction ────────────────────────────────

export function flattenSelectOptions(
  option: AcpSessionConfigOption | undefined,
): AcpSelectOptionValue[] {
  if (!option || option.type !== 'select' || !Array.isArray(option.options)) {
    return [];
  }
  const flattened: AcpSelectOptionValue[] = [];
  for (const entry of option.options) {
    if (!isRecord(entry)) continue;
    if (typeof entry.value === 'string') {
      flattened.push({
        value: entry.value,
        name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : entry.value,
        ...(typeof entry.description === 'string' && entry.description.trim()
          ? { description: entry.description.trim() }
          : {}),
      });
    } else if (Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (!isRecord(nested) || typeof nested.value !== 'string') continue;
        flattened.push({
          value: nested.value,
          name:
            typeof nested.name === 'string' && nested.name.trim()
              ? nested.name.trim()
              : nested.value,
          ...(typeof nested.description === 'string' && nested.description.trim()
            ? { description: nested.description.trim() }
            : {}),
        });
      }
    }
  }
  return flattened;
}

export function findModelConfigOption(
  configOptions: readonly AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  return configOptions?.find(
    (opt) => (opt.id === 'model' || opt.category === 'model') && opt.type === 'select',
  );
}

export function findThoughtLevelConfigOption(
  configOptions: readonly AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  return configOptions?.find(
    (opt) =>
      (opt.category === 'thought_level' || opt.id === 'thought_level') && opt.type === 'select',
  );
}

export function findModeConfigOption(
  configOptions: readonly AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  return configOptions?.find(
    (opt) => (opt.category === 'mode' || opt.id === 'mode') && opt.type === 'select',
  );
}

export function inferAntigravityContextWindow(modelId: string): {
  contextWindow: number;
  contextWindowVerified: boolean;
} {
  // Gemini 4, Gemini 3.x, Orchestrator, and Claude 5.x models default to 1M context window;
  // gpt-oss-120b defaults to 128K; others fall back to 200K until `usage_update.size` arrives.
  const normalized = modelId.trim();
  if (
    /^gemini-(?:4|3(?:\.\d+)?|pro-orchestrator)(?:$|-)/i.test(normalized) ||
    /^claude-(?:opus|sonnet)-5(?:$|-|\.)/i.test(normalized)
  ) {
    return {
      contextWindow: 1_000_000,
      contextWindowVerified: false,
    };
  }
  if (/^gpt-oss-120b(?:$|-)/i.test(normalized)) {
    return {
      contextWindow: 131_072,
      contextWindowVerified: false,
    };
  }
  return {
    contextWindow: 200_000,
    contextWindowVerified: false,
  };
}

export function parseEffortSuffixForFamily(
  modelId: string | undefined,
  familyId: string,
): AntigravityEffort | undefined {
  if (!modelId || !familyId) return undefined;
  const prefix = `${familyId}-`;
  if (!modelId.startsWith(prefix)) return undefined;
  const suffix = modelId.slice(prefix.length);
  return isAntigravityEffort(suffix) ? suffix : undefined;
}

function splitModelIdEffortSuffix(
  modelId: string,
): { family: string; effort: AntigravityEffort } | undefined {
  for (const effort of ANTIGRAVITY_EFFORT_LEVELS) {
    const suffix = `-${effort}`;
    if (modelId.endsWith(suffix) && modelId.length > suffix.length) {
      return {
        family: modelId.slice(0, -suffix.length),
        effort,
      };
    }
  }
  return undefined;
}

function stripEffortParenLabel(name: string): string {
  return name.replace(/\s*\((?:minimal|low|medium|high|xhigh|extra\s*high|max|maximum)\)\s*$/i, '').trim();
}

function sortEffortsCanonical(efforts: Iterable<AntigravityEffort>): Effort[] {
  const present = new Set(efforts);
  return ANTIGRAVITY_EFFORT_LEVELS.filter((level) => present.has(level));
}

export function extractAntigravityModels(
  session: Pick<AcpSessionResponse, 'configOptions' | 'models'>,
): AntigravityAcpModelInfo[] {
  const modelConfig = findModelConfigOption(session.configOptions);
  const thoughtConfig = findThoughtLevelConfigOption(session.configOptions);
  const availableModels = session.models?.availableModels ?? [];
  const rawCurrentModelId = session.models?.currentModelId?.trim();

  // 1. Collect model families from configOptions, or fall back to models.availableModels.
  const families: AcpSelectOptionValue[] = [];
  const seenFamilyIds = new Set<string>();

  for (const opt of flattenSelectOptions(modelConfig)) {
    const id = opt.value.trim();
    if (!id || seenFamilyIds.has(id)) continue;
    seenFamilyIds.add(id);
    families.push({ ...opt, value: id });
  }

  if (families.length === 0 && availableModels.length > 0) {
    for (const item of availableModels) {
      const modelId = item.modelId?.trim();
      if (!modelId) continue;
      const split = splitModelIdEffortSuffix(modelId);
      const familyId = split ? split.family : modelId;
      if (seenFamilyIds.has(familyId)) continue;
      seenFamilyIds.add(familyId);
      const rawName = item.name?.trim() || familyId;
      families.push({
        value: familyId,
        name: split ? stripEffortParenLabel(rawName) || familyId : rawName,
        ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      });
    }
  }

  // Determine the active model family so thought_level fallback attaches to it.
  const currentFamily =
    modelConfig?.currentValue?.trim() ||
    (rawCurrentModelId
      ? families.find(
          (f) => f.value === rawCurrentModelId || rawCurrentModelId.startsWith(`${f.value}-`),
        )?.value
      : undefined);

  const thoughtLevelEfforts = sortEffortsCanonical(
    flattenSelectOptions(thoughtConfig)
      .map((opt) => opt.value.trim())
      .filter(isAntigravityEffort),
  );
  const currentThoughtLevel = isAntigravityEffort(thoughtConfig?.currentValue?.trim())
    ? (thoughtConfig!.currentValue!.trim() as AntigravityEffort)
    : undefined;

  return families.map((family) => {
    const inferredEfforts = new Set<AntigravityEffort>();
    for (const available of availableModels) {
      const effort = parseEffortSuffixForFamily(available.modelId?.trim(), family.value);
      if (effort) inferredEfforts.add(effort);
    }

    let efforts = sortEffortsCanonical(inferredEfforts);
    if (efforts.length === 0 && family.value === currentFamily && thoughtLevelEfforts.length > 0) {
      efforts = [...thoughtLevelEfforts];
    }

    let defaultEffort: Effort | null = null;
    if (efforts.length > 0) {
      if (family.value === currentFamily) {
        const suffixEffort = parseEffortSuffixForFamily(rawCurrentModelId, family.value);
        if (suffixEffort && efforts.includes(suffixEffort)) {
          defaultEffort = suffixEffort;
        } else if (currentThoughtLevel && efforts.includes(currentThoughtLevel)) {
          defaultEffort = currentThoughtLevel;
        } else if (efforts.includes('high')) {
          defaultEffort = 'high';
        } else {
          defaultEffort = efforts[0] ?? null;
        }
      } else {
        defaultEffort = efforts.includes('high') ? 'high' : (efforts[0] ?? null);
      }
    }

    const { contextWindow, contextWindowVerified } = inferAntigravityContextWindow(family.value);
    return {
      id: family.value,
      displayName: family.name,
      ...(family.description ? { description: family.description } : {}),
      contextWindow,
      contextWindowVerified,
      efforts,
      defaultEffort,
    };
  });
}

export function extractAntigravityCurrentSelection(
  session: Pick<AcpSessionResponse, 'configOptions' | 'models'>,
  discoveredModels?: readonly AntigravityAcpModelInfo[],
): { modelId: string; effort: Effort | null } {
  const models = discoveredModels ?? extractAntigravityModels(session);
  const modelConfig = findModelConfigOption(session.configOptions);
  const thoughtConfig = findThoughtLevelConfigOption(session.configOptions);
  const rawCurrentModelId = session.models?.currentModelId?.trim();

  let modelId = modelConfig?.currentValue?.trim() ?? '';
  if (!modelId && rawCurrentModelId) {
    const matchedFamily = models
      .filter((m) => rawCurrentModelId === m.id || rawCurrentModelId.startsWith(`${m.id}-`))
      .sort((a, b) => b.id.length - a.id.length)[0];
    modelId = matchedFamily?.id ?? rawCurrentModelId;
  }
  if (!modelId && models.length > 0) {
    modelId = models[0]!.id;
  }

  let effort: Effort | null = null;
  const thoughtVal = thoughtConfig?.currentValue?.trim();
  if (isAntigravityEffort(thoughtVal)) {
    effort = thoughtVal;
  } else if (modelId && rawCurrentModelId) {
    const suffix = parseEffortSuffixForFamily(rawCurrentModelId, modelId);
    if (suffix) effort = suffix;
  }
  if (effort === null && modelId) {
    const descriptor = models.find((m) => m.id === modelId);
    effort = descriptor?.defaultEffort ?? null;
  }

  return { modelId, effort };
}

export function extractAntigravityModes(
  session: Pick<AcpSessionResponse, 'configOptions' | 'modes'>,
): AntigravityAcpModeInfo[] {
  const modes: AntigravityAcpModeInfo[] = [];
  const seen = new Set<string>();

  for (const mode of session.modes?.availableModes ?? []) {
    const id = mode.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    modes.push({
      id,
      name: mode.name?.trim() || id,
      ...(mode.description?.trim() ? { description: mode.description.trim() } : {}),
    });
  }

  if (modes.length === 0) {
    const modeConfig = findModeConfigOption(session.configOptions);
    for (const opt of flattenSelectOptions(modeConfig)) {
      const id = opt.value.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      modes.push({
        id,
        name: opt.name,
        ...(opt.description ? { description: opt.description } : {}),
      });
    }
  }

  return modes;
}

export function extractAntigravityCurrentModeId(
  session: Pick<AcpSessionResponse, 'configOptions' | 'modes'>,
): string | undefined {
  const fromModes = session.modes?.currentModeId?.trim();
  if (fromModes) return fromModes;
  const fromConfig = findModeConfigOption(session.configOptions)?.currentValue?.trim();
  return fromConfig || undefined;
}

export function toAntigravityModelDescriptor(info: AntigravityAcpModelInfo): ModelDescriptor {
  return {
    id: info.id,
    displayName: info.displayName,
    ...(info.description ? { description: info.description } : {}),
    contextWindow: info.contextWindow,
    efforts: info.efforts,
    defaultEffort: info.defaultEffort,
    group: 'google',
    supportsImageInput: true,
  };
}

// ── Permission Mode Mapping & Interaction Helpers ───────────────────────────

export function mapCindyPermissionModeToAcpMode(
  mode: PermissionMode,
  availableModes: readonly AntigravityAcpModeInfo[],
): string | undefined {
  let target: string;
  switch (mode) {
    case 'plan':
      target = 'plan';
      break;
    case 'auto':
      target = 'auto';
      break;
    case 'acceptEdits':
      target = 'accept-edits';
      break;
    case 'default':
    case 'ask':
    case 'bypassPermissions':
      target = 'default';
      break;
  }
  if (availableModes.length === 0) {
    return undefined;
  }
  return availableModes.some((entry) => entry.id === target) ? target : undefined;
}

/**
 * Antigravity native user questions share the `session/request_permission` RPC
 * method, distinguished by `toolCall.toolCallId` starting with `interaction_`.
 */
export function isAntigravityUserInputRequest(request: AcpRequestPermissionParams): boolean {
  return (
    typeof request.toolCall?.toolCallId === 'string' &&
    request.toolCall.toolCallId.startsWith('interaction_')
  );
}

function boundText(text: string, limit = TOOL_TEXT_LIMIT): string {
  if (text.length <= limit) return text;
  const tail = text.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, '');
  return `${TOOL_TEXT_TRUNCATED}${tail}`;
}

function boundCommandLine(text: string, limit = TOOL_TEXT_LIMIT): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
  return `${head}${COMMAND_LINE_TRUNCATED}`;
}

function boundQuestionText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/u, '');
  return `${prefix}...`;
}

interface NormalizedUserInputOption {
  optionId: string;
  rawName: string;
  label: string;
}

function compactDisambiguator(suffixText: string, maxLen: number): string {
  if (suffixText.length <= maxLen) return suffixText;
  const hash = createHash('sha256').update(suffixText).digest('hex').slice(0, 8);
  const hashPart = `~${hash}`;
  if (maxLen <= hashPart.length) {
    return hash.slice(0, Math.max(1, maxLen));
  }
  const headLen = maxLen - hashPart.length;
  const head = suffixText.slice(0, headLen).replace(/[\uD800-\uDBFF]$/u, '');
  return `${head}${hashPart}`;
}

function disambiguateTruncatedLabel(
  baseLabel: string,
  suffixText: string,
  limit: number,
): string {
  // Keep ` (${safeSuffixText})` short enough that at least 4 chars remain for baseLabel
  // and total length never exceeds `limit`, while staying distinct via sha256 when truncated.
  const maxFullSuffixTextLen = Math.max(1, limit - 7);
  const safeSuffixText =
    suffixText.length > maxFullSuffixTextLen
      ? compactDisambiguator(suffixText, Math.min(64, maxFullSuffixTextLen))
      : suffixText;
  const suffix = ` (${safeSuffixText})`;
  if (baseLabel.length + suffix.length <= limit) {
    return `${baseLabel}${suffix}`;
  }
  const availablePrefix = limit - suffix.length;
  if (availablePrefix >= 4) {
    return `${boundQuestionText(baseLabel, availablePrefix)}${suffix}`;
  }
  return boundQuestionText(safeSuffixText, limit);
}

function normalizeAntigravityUserInputOptions(
  request: AcpRequestPermissionParams,
): NormalizedUserInputOption[] {
  if (!isAntigravityUserInputRequest(request) || !Array.isArray(request.options)) {
    return [];
  }

  const seenIds = new Set<string>();
  const deduped: Array<{ optionId: string; rawName: string; baseLabel: string }> = [];

  for (const opt of request.options) {
    if (!isRecord(opt) || typeof opt.optionId !== 'string') continue;
    const trimmedId = opt.optionId.trim();
    if (!trimmedId || seenIds.has(trimmedId)) continue;
    seenIds.add(trimmedId);

    const rawName =
      typeof opt.name === 'string' && opt.name.trim().length > 0 ? opt.name.trim() : trimmedId;
    const baseLabel = boundQuestionText(rawName, QUESTION_LABEL_LIMIT);
    deduped.push({ optionId: opt.optionId, rawName, baseLabel });
  }

  const labelCounts = new Map<string, number>();
  for (const entry of deduped) {
    labelCounts.set(entry.baseLabel, (labelCounts.get(entry.baseLabel) ?? 0) + 1);
  }

  const usedLabels = new Set<string>();
  return deduped.map((entry, index) => {
    let label = entry.baseLabel;
    if ((labelCounts.get(entry.baseLabel) ?? 0) > 1 || usedLabels.has(label)) {
      label = disambiguateTruncatedLabel(entry.baseLabel, entry.optionId.trim(), QUESTION_LABEL_LIMIT);
      if (usedLabels.has(label)) {
        label = disambiguateTruncatedLabel(
          entry.baseLabel,
          `${entry.optionId.trim()}#${index + 1}`,
          QUESTION_LABEL_LIMIT,
        );
      }
    }
    usedLabels.add(label);
    return {
      optionId: entry.optionId,
      rawName: entry.rawName,
      label,
    };
  });
}

export function extractAntigravityUserInputQuestion(
  request: AcpRequestPermissionParams,
): AskUserQuestionItem | undefined {
  const normalized = normalizeAntigravityUserInputOptions(request);
  if (normalized.length === 0) {
    return undefined;
  }
  const options: Array<{ label: string; description?: string }> = normalized.map((entry) => ({
    label: entry.label,
    ...(entry.optionId !== entry.label ? { description: entry.optionId } : {}),
  }));
  const rawTitle = typeof request.toolCall?.title === 'string' ? request.toolCall.title.trim() : '';
  const question = boundQuestionText(rawTitle || 'Choose an option.', TOOL_TEXT_LIMIT);
  return {
    id: request.toolCall.toolCallId,
    header: 'Question',
    question,
    multiSelect: false,
    options,
  };
}

export function resolveAntigravityUserInputOptionId(
  request: AcpRequestPermissionParams,
  answers: Record<string, string>,
): string | undefined {
  if (!isRecord(answers)) {
    return undefined;
  }
  const normalized = normalizeAntigravityUserInputOptions(request);
  if (normalized.length === 0) {
    return undefined;
  }
  const toolCallId = request.toolCall.toolCallId;
  const title = typeof request.toolCall?.title === 'string' ? request.toolCall.title.trim() : '';
  const rawAnswer =
    answers[toolCallId] ??
    (title ? answers[title] : undefined) ??
    answers.Question ??
    Object.values(answers).find((v) => typeof v === 'string' && v.trim().length > 0);

  if (typeof rawAnswer !== 'string' || rawAnswer.trim().length === 0) {
    return undefined;
  }
  const value = rawAnswer.trim();

  // 1. Exact optionId match (raw or trimmed)
  const exactId = normalized.find(
    (entry) => entry.optionId === value || entry.optionId.trim() === value,
  );
  if (exactId) return exactId.optionId;

  // 2. Exact disambiguated display label match
  const exactLabelMatches = normalized.filter((entry) => entry.label === value);
  if (exactLabelMatches.length === 1) {
    return exactLabelMatches[0]!.optionId;
  }

  // 3. Exact full untruncated name match
  const exactRawNameMatches = normalized.filter((entry) => entry.rawName === value);
  if (exactRawNameMatches.length === 1) {
    return exactRawNameMatches[0]!.optionId;
  }

  // 4. Case-insensitive unique match (helps simple manual typing without guessing on collisions)
  const lowered = value.toLowerCase();
  const ciMatches = normalized.filter(
    (entry) =>
      entry.optionId.trim().toLowerCase() === lowered ||
      entry.label.toLowerCase() === lowered ||
      entry.rawName.toLowerCase() === lowered,
  );
  if (ciMatches.length === 1) {
    return ciMatches[0]!.optionId;
  }

  // Unmatched free-text answers cannot be represented in ACP's `selected.optionId`
  // wire schema; return undefined so the caller cancels cleanly without crashing.
  return undefined;
}

export function selectAcpPermissionOptionId(
  options: readonly AcpPermissionOption[],
  intent: 'allow_once' | 'allow_always' | 'reject_once',
): string | undefined {
  if (!Array.isArray(options)) {
    return undefined;
  }
  const validOptions = options.filter(
    (opt): opt is AcpPermissionOption =>
      isRecord(opt) &&
      typeof opt.optionId === 'string' &&
      opt.optionId.trim().length > 0 &&
      typeof opt.kind === 'string',
  );
  const byKind = (kind: string) => validOptions.find((opt) => opt.kind === kind)?.optionId;
  const byPrefix = (prefix: string) =>
    validOptions.find((opt) => opt.kind.startsWith(prefix))?.optionId;

  if (intent === 'allow_always') {
    return byKind('allow_always') ?? byKind('allow_once') ?? byPrefix('allow_');
  }
  if (intent === 'allow_once') {
    return byKind('allow_once') ?? byPrefix('allow_');
  }
  return byKind('reject_once') ?? byKind('reject_always') ?? byPrefix('reject_');
}

// ── Tool Payload Normalization ──────────────────────────────────────────────

interface SanitizeBudget {
  nodes: number;
  text: number;
}

function sanitizeToolValue(
  value: unknown,
  budget: SanitizeBudget,
  depth: number,
  field?: string,
): unknown {
  if (depth > 10 || budget.nodes-- <= 0) return undefined;
  if (typeof value === 'string') {
    if (/^data:image\//i.test(value) || budget.text <= 0) return undefined;
    const bounded =
      field && COMMAND_LINE_FIELDS.has(field)
        ? boundCommandLine(value, Math.min(TOOL_TEXT_LIMIT, budget.text))
        : field && COMMAND_TEXT_FIELDS.has(field)
          ? boundText(value, Math.min(TOOL_TEXT_LIMIT, budget.text))
          : boundText(value, Math.min(TOOL_TEXT_LIMIT, budget.text));
    budget.text -= bounded.length;
    return bounded;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (budget.nodes <= 0) break;
      const sanitized = sanitizeToolValue(item, budget, depth + 1);
      if (sanitized !== undefined) out.push(sanitized);
    }
    return out;
  }
  if (!isRecord(value)) return value;

  const entries: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(value)) {
    if (budget.nodes <= 0) break;
    if (
      (value.type === 'image' && (k === 'data' || k === 'blob')) ||
      (k === 'blob' && typeof value.mimeType === 'string' && value.mimeType.startsWith('image/'))
    ) {
      continue;
    }
    const sanitized = sanitizeToolValue(v, budget, depth + 1, k);
    if (sanitized !== undefined) entries.push([k, sanitized]);
  }
  return Object.fromEntries(entries);
}

export function sanitizeAntigravityToolPayload(payload: unknown): unknown {
  return sanitizeToolValue(payload, { nodes: 256, text: 32_000 }, 0);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function extractAntigravityToolCommand(
  rawInput: unknown,
  rawOutput?: unknown,
): string | undefined {
  const input = isRecord(rawInput) ? rawInput : undefined;
  const output = isRecord(rawOutput) ? rawOutput : undefined;
  const raw =
    readNonEmptyString(input?.CommandLine) ??
    readNonEmptyString(input?.command_line) ??
    readNonEmptyString(input?.commandLine) ??
    readNonEmptyString(input?.command) ??
    readNonEmptyString(output?.commandLine) ??
    readNonEmptyString(output?.command_line);
  return raw ? boundCommandLine(raw) : undefined;
}

export function extractAntigravityToolCwd(
  rawInput: unknown,
  rawOutput?: unknown,
): string | undefined {
  const input = isRecord(rawInput) ? rawInput : undefined;
  const output = isRecord(rawOutput) ? rawOutput : undefined;
  const raw =
    readNonEmptyString(input?.Cwd) ??
    readNonEmptyString(input?.WorkingDirectory) ??
    readNonEmptyString(input?.working_dir) ??
    readNonEmptyString(input?.workingDir) ??
    readNonEmptyString(input?.cwd) ??
    readNonEmptyString(output?.workingDir) ??
    readNonEmptyString(output?.working_dir);
  return raw ? boundText(raw) : undefined;
}

export function extractAntigravityMcpCall(
  toolCall: AcpToolCallUpdatePayload,
): { serverName: string; toolName: string; rawArguments: unknown } | null {
  if (!isRecord(toolCall.rawInput) || extractAntigravityToolCommand(toolCall.rawInput, toolCall.rawOutput)) {
    return null;
  }
  const serverName =
    readNonEmptyString(toolCall.rawInput.ServerName) ??
    readNonEmptyString(toolCall.rawInput.serverName) ??
    readNonEmptyString(toolCall.rawInput.server_name);
  const toolName =
    readNonEmptyString(toolCall.rawInput.ToolName) ??
    readNonEmptyString(toolCall.rawInput.toolName) ??
    readNonEmptyString(toolCall.rawInput.tool_name);
  if (serverName && toolName) {
    return {
      serverName,
      toolName,
      rawArguments:
        toolCall.rawInput.Arguments !== undefined
          ? toolCall.rawInput.Arguments
          : toolCall.rawInput.arguments,
    };
  }
  return null;
}

export function extractAntigravityToolName(toolCall: AcpToolCallUpdatePayload): string {
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim() : '';
  const command = extractAntigravityToolCommand(toolCall.rawInput, toolCall.rawOutput);
  const mcpCall = extractAntigravityMcpCall(toolCall);
  if (mcpCall) {
    return `mcp__${mcpCall.serverName}__${mcpCall.toolName}`;
  }
  if (kind === 'execute' || command) {
    return 'bash';
  }
  const runMatch = /^(?:Running|Run)\s+([A-Za-z0-9_.:/-]+)\??$/.exec(title);
  if (runMatch?.[1]) {
    return runMatch[1];
  }
  if (kind && kind !== 'other') {
    return kind;
  }
  return title || 'tool';
}

export function normalizeAntigravityToolInput(
  toolCall: AcpToolCallUpdatePayload,
): Record<string, unknown> {
  const mcpCall = extractAntigravityMcpCall(toolCall);
  if (mcpCall) {
    const sanitizedArgs = sanitizeAntigravityToolPayload(mcpCall.rawArguments);
    if (isRecord(sanitizedArgs)) {
      return { ...sanitizedArgs };
    }
    if (sanitizedArgs !== undefined && sanitizedArgs !== null) {
      return { value: sanitizedArgs };
    }
    return {};
  }

  const sanitized = sanitizeAntigravityToolPayload(toolCall.rawInput);
  const input: Record<string, unknown> = isRecord(sanitized)
    ? { ...sanitized }
    : sanitized !== undefined
      ? { value: sanitized }
      : {};

  const command = extractAntigravityToolCommand(toolCall.rawInput, toolCall.rawOutput);
  const cwd = extractAntigravityToolCwd(toolCall.rawInput, toolCall.rawOutput);
  if (command && input.command === undefined) {
    input.command = command;
  }
  if (cwd && input.cwd === undefined) {
    input.cwd = cwd;
  }
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0 && input.path === undefined) {
    const firstLocation = toolCall.locations[0];
    const firstPath =
      isRecord(firstLocation) && typeof firstLocation.path === 'string'
        ? firstLocation.path
        : undefined;
    if (firstPath) input.path = firstPath;
  }
  if (
    typeof toolCall.title === 'string' &&
    toolCall.title.length > 0 &&
    input.title === undefined &&
    !command
  ) {
    input.title = boundText(toolCall.title);
  }
  return input;
}

function formatDiffContentBlock(entry: Record<string, unknown>): string | undefined {
  if (entry.type !== 'diff') return undefined;
  const filePath = readNonEmptyString(entry.path) ?? 'file';
  if (isRecord(entry.patch) && typeof entry.patch.text === 'string' && entry.patch.text.trim()) {
    return `--- ${filePath}\n${boundText(entry.patch.text)}`;
  }
  const oldText = typeof entry.oldText === 'string' ? entry.oldText : undefined;
  const newText = typeof entry.newText === 'string' ? entry.newText : undefined;
  if (oldText !== undefined || newText !== undefined) {
    const parts: string[] = [`Diff: ${filePath}`];
    if (oldText) parts.push(`- ${boundText(oldText, 2_000)}`);
    if (newText) parts.push(`+ ${boundText(newText, 2_000)}`);
    return parts.join('\n');
  }
  return `Edited ${filePath}`;
}

export function formatAntigravityToolOutput(toolCall: AcpToolCallUpdatePayload): string {
  const sections: string[] = [];

  if (typeof toolCall.rawOutput === 'string' && toolCall.rawOutput.trim()) {
    sections.push(boundText(toolCall.rawOutput));
  } else if (isRecord(toolCall.rawOutput)) {
    const combined =
      typeof toolCall.rawOutput.combinedOutput === 'string'
        ? toolCall.rawOutput.combinedOutput
        : typeof toolCall.rawOutput.combined_output === 'string'
          ? toolCall.rawOutput.combined_output
          : typeof toolCall.rawOutput.output === 'string'
            ? toolCall.rawOutput.output
            : typeof toolCall.rawOutput.text === 'string'
              ? toolCall.rawOutput.text
              : undefined;
    if (combined !== undefined && combined.length > 0) {
      sections.push(boundText(combined));
    }
    const exitCode =
      typeof toolCall.rawOutput.exitCode === 'number'
        ? toolCall.rawOutput.exitCode
        : typeof toolCall.rawOutput.exit_code === 'number'
          ? toolCall.rawOutput.exit_code
          : undefined;
    if (exitCode !== undefined && (exitCode !== 0 || sections.length === 0)) {
      sections.push(`Exit code: ${exitCode}`);
    }
    if (sections.length === 0) {
      const sanitized = sanitizeAntigravityToolPayload(toolCall.rawOutput);
      if (isRecord(sanitized) && Object.keys(sanitized).length > 0) {
        sections.push(boundText(JSON.stringify(sanitized, null, 2)));
      }
    }
  }

  if (Array.isArray(toolCall.content)) {
    for (const entry of toolCall.content) {
      if (!isRecord(entry)) continue;
      if (entry.type === 'content' && isRecord(entry.content)) {
        if (entry.content.type === 'text' && typeof entry.content.text === 'string' && entry.content.text) {
          sections.push(boundText(entry.content.text));
        }
      } else if (entry.type === 'text' && typeof entry.text === 'string' && entry.text) {
        sections.push(boundText(entry.text));
      } else if (entry.type === 'diff') {
        const diffText = formatDiffContentBlock(entry);
        if (diffText) sections.push(diffText);
      }
    }
  }

  return sections.join('\n\n').trim();
}
