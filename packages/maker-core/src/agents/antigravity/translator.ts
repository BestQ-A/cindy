/**
 * Antigravity ACP `session/update` notification → Cindy `AgentEvent` translator.
 *
 * Event payload shapes intentionally mirror `pi/translator.ts` and `codex/translator.ts`
 * so Cindy's renderer & message persistence layer consume Antigravity events uniformly:
 *  - text:             { text, isFinal, isFullText? }
 *  - thinking:         { stage: 'start' | 'delta' | 'final', blockId, text?, startedAt?, durationMs? }
 *  - tool_use:         { toolUseId, toolName, input }
 *  - tool_result_full: { toolUseId, fullText, isError }
 *  - tool_result:      { summary, toolUseIds }
 *  - status:           { status, ...UsageSnapshot, isRunning }
 *  - done:             { type, stopReason, result, status, usage }
 *  - error:            { message, isTerminal, reason? }
 */

import { randomUUID } from 'node:crypto';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { Logger } from '../../interfaces/logger.js';
import type { AgentEvent, UsageSnapshot } from '../../types/events.js';
import type { AsyncQueue } from '../shared/async-queue.js';
import {
  extractAntigravityToolName,
  formatAntigravityToolOutput,
  isRecord,
  normalizeAntigravityToolInput,
  type AcpSessionConfigOption,
  type AcpSessionUpdateNotification,
  type AcpToolCallUpdatePayload,
} from './protocol.js';

interface ActiveThinkingBlock {
  blockId: string;
  startedAt: number;
  text: string;
}

interface CachedToolCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
  locations?: AcpToolCallUpdatePayload['locations'];
  toolName: string;
}

export interface AntigravityTranslateContext {
  logger: Logger;
  isStreaming: boolean;
  lastRunningStatus: string;
  thinkingIdPrefix: string;
  thinkingSeq: number;
  activeThinking: ActiveThinkingBlock | null;
  /** Text accumulated in the current assistant segment (flushed before tool_use or at done). */
  segmentText: string;
  /** Full assistant text emitted during the current turn (used for done.data.result). */
  turnFinalText: string;
  emittedToolUseIds: Set<string>;
  settledToolResultIds: Set<string>;
  toolCalls: Map<string, CachedToolCall>;
  contextWindow: number;
  contextTokens: number;
  turnTokens: number;
  turnInputTokens: number;
  turnOutputTokens: number;
  turnCacheReadTokens: number;
  turnCacheCreationTokens: number;
  costUsd: number;
  onConfigOptionsUpdated?: (configOptions: AcpSessionConfigOption[]) => void;
  onCurrentModeUpdated?: (modeId: string) => void;
  onContextWindowReported?: (size: number) => void;
}

export function createAntigravityTranslateContext(
  logger: Logger,
  opts?: {
    contextWindow?: number;
    onConfigOptionsUpdated?: (configOptions: AcpSessionConfigOption[]) => void;
    onCurrentModeUpdated?: (modeId: string) => void;
    onContextWindowReported?: (size: number) => void;
  },
): AntigravityTranslateContext {
  return {
    logger,
    isStreaming: false,
    lastRunningStatus: 'Working…',
    thinkingIdPrefix: `antigravity-think-${randomUUID()}`,
    thinkingSeq: 0,
    activeThinking: null,
    segmentText: '',
    turnFinalText: '',
    emittedToolUseIds: new Set(),
    settledToolResultIds: new Set(),
    toolCalls: new Map(),
    contextWindow: opts?.contextWindow ?? 0,
    contextTokens: 0,
    turnTokens: 0,
    turnInputTokens: 0,
    turnOutputTokens: 0,
    turnCacheReadTokens: 0,
    turnCacheCreationTokens: 0,
    costUsd: 0,
    onConfigOptionsUpdated: opts?.onConfigOptionsUpdated,
    onCurrentModeUpdated: opts?.onCurrentModeUpdated,
    onContextWindowReported: opts?.onContextWindowReported,
  };
}

export function antigravityUsageSnapshotOf(ctx: AntigravityTranslateContext): UsageSnapshot {
  return {
    tokenUsage: ctx.turnTokens,
    contextTokens: ctx.contextTokens,
    contextWindow: ctx.contextWindow,
    costUsd: ctx.costUsd,
    ...(ctx.turnOutputTokens > 0 ? { outputTokens: ctx.turnOutputTokens } : {}),
  };
}

export function pushAntigravityStatus(
  queue: AsyncQueue<AgentEvent>,
  ctx: AntigravityTranslateContext,
  statusText: string,
  isRunning: boolean,
): void {
  if (isRunning) {
    ctx.lastRunningStatus = statusText;
  }
  queue.push({
    type: 'status',
    data: {
      status: statusText,
      ...antigravityUsageSnapshotOf(ctx),
      isRunning,
    },
    source: 'antigravity',
  });
}

export function beginAntigravityTurn(
  queue: AsyncQueue<AgentEvent>,
  ctx: AntigravityTranslateContext,
  statusText = 'Working…',
): void {
  ctx.isStreaming = true;
  ctx.activeThinking = null;
  ctx.segmentText = '';
  ctx.turnFinalText = '';
  ctx.emittedToolUseIds.clear();
  ctx.settledToolResultIds.clear();
  ctx.toolCalls.clear();
  ctx.turnTokens = 0;
  ctx.turnInputTokens = 0;
  ctx.turnOutputTokens = 0;
  ctx.turnCacheReadTokens = 0;
  ctx.turnCacheCreationTokens = 0;
  pushAntigravityStatus(queue, ctx, statusText, true);
}

function closeActiveThinking(
  queue: AsyncQueue<AgentEvent>,
  ctx: AntigravityTranslateContext,
): void {
  const block = ctx.activeThinking;
  if (!block) return;
  ctx.activeThinking = null;
  queue.push({
    type: 'thinking',
    data: {
      stage: 'final',
      blockId: block.blockId,
      text: block.text,
      durationMs: Math.max(0, Date.now() - block.startedAt),
    },
    source: 'antigravity',
  });
}

function flushActiveTextSegment(
  queue: AsyncQueue<AgentEvent>,
  ctx: AntigravityTranslateContext,
): void {
  if (ctx.segmentText.length === 0) return;
  const fullText = ctx.segmentText;
  ctx.segmentText = '';
  queue.push({
    type: 'text',
    data: {
      text: fullText,
      isFinal: true,
      isFullText: true,
    },
    source: 'antigravity',
  });
}

function readFiniteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function applyAntigravityUsage(
  ctx: AntigravityTranslateContext,
  usage: Record<string, unknown> | undefined,
): boolean {
  if (!isRecord(usage)) return false;
  let updated = false;

  const size =
    readFiniteNonNegative(usage.size) ??
    readFiniteNonNegative(usage.contextWindow) ??
    readFiniteNonNegative(usage.context_window);
  if (size !== undefined && size > 0) {
    ctx.contextWindow = size;
    ctx.onContextWindowReported?.(size);
    updated = true;
  }

  const used = readFiniteNonNegative(usage.used);
  if (used !== undefined && used > 0) {
    ctx.contextTokens = used;
    updated = true;
  }

  const inputTokens =
    readFiniteNonNegative(usage.inputTokens) ?? readFiniteNonNegative(usage.input_tokens);
  const outputTokens =
    readFiniteNonNegative(usage.outputTokens) ?? readFiniteNonNegative(usage.output_tokens);
  const cacheRead =
    readFiniteNonNegative(usage.cacheReadTokens) ??
    readFiniteNonNegative(usage.cache_read_tokens);
  const cacheCreate =
    readFiniteNonNegative(usage.cacheCreationTokens) ??
    readFiniteNonNegative(usage.cache_creation_tokens);
  const totalTokens =
    readFiniteNonNegative(usage.totalTokens) ?? readFiniteNonNegative(usage.total_tokens);

  if (inputTokens !== undefined) {
    ctx.turnInputTokens = Math.max(ctx.turnInputTokens, inputTokens);
    updated = true;
  }
  if (outputTokens !== undefined) {
    ctx.turnOutputTokens = Math.max(ctx.turnOutputTokens, outputTokens);
    updated = true;
  }
  if (cacheRead !== undefined) {
    ctx.turnCacheReadTokens = Math.max(ctx.turnCacheReadTokens, cacheRead);
    updated = true;
  }
  if (cacheCreate !== undefined) {
    ctx.turnCacheCreationTokens = Math.max(ctx.turnCacheCreationTokens, cacheCreate);
    updated = true;
  }

  const computedTotal =
    totalTokens ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? ctx.turnInputTokens + ctx.turnOutputTokens
      : used);
  if (computedTotal !== undefined && computedTotal > 0) {
    ctx.turnTokens = Math.max(ctx.turnTokens, computedTotal);
    updated = true;
  }

  if (used === undefined && inputTokens !== undefined) {
    const inferredContext =
      ctx.turnInputTokens + ctx.turnCacheReadTokens + ctx.turnCacheCreationTokens;
    if (inferredContext > 0) {
      ctx.contextTokens = inferredContext;
    }
  }

  const costObj = isRecord(usage.cost) ? usage.cost : undefined;
  const costAmount =
    readFiniteNonNegative(costObj?.amount) ??
    readFiniteNonNegative(usage.costUsd) ??
    readFiniteNonNegative(usage.cost);
  if (costAmount !== undefined) {
    ctx.costUsd = Math.max(ctx.costUsd, costAmount);
    updated = true;
  }

  return updated;
}

function handleToolCallEvent(
  payload: AcpToolCallUpdatePayload,
  queue: AsyncQueue<AgentEvent>,
  ctx: AntigravityTranslateContext,
): void {
  const toolCallId = typeof payload.toolCallId === 'string' ? payload.toolCallId.trim() : '';
  if (!toolCallId) return;

  closeActiveThinking(queue, ctx);
  flushActiveTextSegment(queue, ctx);

  const prev = ctx.toolCalls.get(toolCallId);
  const merged: AcpToolCallUpdatePayload = {
    toolCallId,
    title: typeof payload.title === 'string' ? payload.title : prev?.title,
    kind: typeof payload.kind === 'string' ? payload.kind : prev?.kind,
    status: payload.status,
    rawInput: payload.rawInput !== undefined ? payload.rawInput : prev?.rawInput,
    rawOutput: payload.rawOutput !== undefined ? payload.rawOutput : prev?.rawOutput,
    content: payload.content !== undefined ? payload.content : prev?.content,
    locations: payload.locations !== undefined ? payload.locations : prev?.locations,
    _meta: payload._meta,
  };
  const toolName = prev?.toolName ?? extractAntigravityToolName(merged);

  ctx.toolCalls.set(toolCallId, {
    toolCallId,
    title: merged.title,
    kind: merged.kind,
    rawInput: merged.rawInput,
    rawOutput: merged.rawOutput,
    content: merged.content,
    locations: merged.locations,
    toolName,
  });

  if (!ctx.emittedToolUseIds.has(toolCallId)) {
    ctx.emittedToolUseIds.add(toolCallId);
    const input = normalizeAntigravityToolInput(merged);
    queue.push({
      type: 'tool_use',
      data: {
        toolUseId: toolCallId,
        toolName,
        input,
      },
      source: 'antigravity',
    });
    pushAntigravityStatus(queue, ctx, `Running ${toolName}…`, true);
  }

  const status = payload.status;
  if ((status === 'completed' || status === 'failed') && !ctx.settledToolResultIds.has(toolCallId)) {
    ctx.settledToolResultIds.add(toolCallId);
    const isError = status === 'failed';
    const fullText = formatAntigravityToolOutput(merged);
    queue.push({
      type: 'tool_result_full',
      data: {
        toolUseId: toolCallId,
        fullText,
        isError,
      },
      source: 'antigravity',
    });
    queue.push({
      type: 'tool_result',
      data: {
        summary: isError ? 'failed' : 'done',
        toolUseIds: [toolCallId],
      },
      source: 'antigravity',
    });
  }
}

export function translateAntigravitySessionUpdate(
  notification: AcpSessionUpdateNotification,
  queue: AsyncQueue<AgentEvent>,
  ctx: AntigravityTranslateContext,
): void {
  const update = notification?.update;
  if (!isRecord(update) || typeof update.sessionUpdate !== 'string') {
    return;
  }

  switch (update.sessionUpdate) {
    case 'agent_thought_chunk': {
      if (!ctx.isStreaming) {
        return;
      }
      const content = isRecord(update.content) ? update.content : undefined;
      if (content?.type !== 'text' || typeof content.text !== 'string' || content.text.length === 0) {
        return;
      }
      if (!ctx.activeThinking) {
        const startedAt = Date.now();
        const blockId = `${ctx.thinkingIdPrefix}-${++ctx.thinkingSeq}`;
        ctx.activeThinking = { blockId, startedAt, text: '' };
        queue.push({
          type: 'thinking',
          data: {
            stage: 'start',
            blockId,
            startedAt,
          },
          source: 'antigravity',
        });
      }
      ctx.activeThinking.text += content.text;
      queue.push({
        type: 'thinking',
        data: {
          stage: 'delta',
          blockId: ctx.activeThinking.blockId,
          text: content.text,
        },
        source: 'antigravity',
      });
      return;
    }

    case 'agent_message_chunk': {
      if (!ctx.isStreaming) {
        return;
      }
      const content = isRecord(update.content) ? update.content : undefined;
      if (content?.type !== 'text' || typeof content.text !== 'string' || content.text.length === 0) {
        return;
      }
      closeActiveThinking(queue, ctx);
      if (ctx.segmentText.length === 0 && ctx.turnFinalText.length > 0) {
        ctx.turnFinalText += '\n\n';
      }
      ctx.segmentText += content.text;
      ctx.turnFinalText += content.text;
      queue.push({
        type: 'text',
        data: {
          text: content.text,
          isFinal: false,
        },
        source: 'antigravity',
      });
      return;
    }

    case 'tool_call':
    case 'tool_call_update': {
      if (!ctx.isStreaming) {
        return;
      }
      handleToolCallEvent(update as unknown as AcpToolCallUpdatePayload, queue, ctx);
      return;
    }

    case 'config_option_update': {
      if (Array.isArray(update.configOptions)) {
        ctx.onConfigOptionsUpdated?.(update.configOptions as AcpSessionConfigOption[]);
      }
      return;
    }

    case 'current_mode_update': {
      if (typeof update.currentModeId === 'string' && update.currentModeId.trim()) {
        ctx.onCurrentModeUpdated?.(update.currentModeId.trim());
      }
      return;
    }

    case 'usage_update': {
      if (applyAntigravityUsage(ctx, update) && ctx.isStreaming) {
        pushAntigravityStatus(queue, ctx, ctx.lastRunningStatus, true);
      }
      return;
    }

    case 'plan':
    case 'available_commands_update':
    case 'user_message_chunk':
      return;

    default:
      ctx.logger.debug('antigravity translator: unhandled sessionUpdate ignored', {
        sessionUpdate: update.sessionUpdate,
      });
  }
}

function buildAntigravityTurnUsage(ctx: AntigravityTranslateContext) {
  return {
    inputTokens: ctx.turnInputTokens,
    outputTokens: ctx.turnOutputTokens,
    cacheReadTokens: ctx.turnCacheReadTokens,
    cacheCreationTokens: ctx.turnCacheCreationTokens,
  };
}

function describeNonSuccessStopReason(stopReason: string): { message: string; reason: string } {
  switch (stopReason) {
    case 'max_tokens':
      return {
        message: 'Antigravity reached the model output token limit. The response may be incomplete.',
        reason: 'output-limit',
      };
    case 'max_turn_requests':
      return {
        message: 'Antigravity reached the maximum number of model requests for this turn.',
        reason: 'max_turn_requests',
      };
    case 'refusal':
      return {
        message: 'Antigravity refused to complete this request.',
        reason: 'refusal',
      };
    default:
      return {
        message: `Antigravity turn ended with stop reason: ${stopReason}`,
        reason: stopReason,
      };
  }
}

export function finalizeAntigravityTurn(
  queue: AsyncQueue<AgentEvent>,
  ctx: AntigravityTranslateContext,
  stopReason: string,
  promptUsage?: Record<string, unknown>,
): void {
  closeActiveThinking(queue, ctx);
  flushActiveTextSegment(queue, ctx);
  applyAntigravityUsage(ctx, promptUsage);
  ctx.isStreaming = false;

  const normalizedStopReason =
    typeof stopReason === 'string' && stopReason.trim().length > 0 ? stopReason.trim() : 'end_turn';
  const usage = buildAntigravityTurnUsage(ctx);

  // Emit idle status BEFORE terminal done/error so Session.fanOutEvent stamps
  // turnOrigin on the idle status and leaves no trailing event after done.
  pushAntigravityStatus(queue, ctx, 'Done', false);

  if (normalizedStopReason === 'end_turn' || normalizedStopReason === 'stop') {
    queue.push({
      type: 'done',
      data: {
        type: 'antigravity/prompt_complete',
        stopReason: normalizedStopReason,
        result: ctx.turnFinalText,
        status: 'completed',
        usage,
      },
      source: 'antigravity',
    });
    return;
  }

  if (normalizedStopReason === 'cancelled') {
    queue.push({
      type: 'done',
      data: {
        type: 'antigravity/prompt_complete',
        stopReason: 'cancelled',
        cancelled: true,
        result: ctx.turnFinalText,
        status: 'cancelled',
        usage,
      },
      source: 'antigravity',
    });
    return;
  }

  // Non-cancelled non-success stopReason (e.g. refusal, max_tokens, max_turn_requests):
  // emit terminal error followed by paired done so Session clears terminalErrorDrain
  // without tearing down the session and does not mask the failure as 'completed'.
  const detail = describeNonSuccessStopReason(normalizedStopReason);
  queue.push({
    type: 'error',
    data: {
      message: detail.message,
      isTerminal: true,
      reason: detail.reason,
      stopReason: normalizedStopReason,
      result: ctx.turnFinalText,
      usage,
    },
    source: 'antigravity',
  });
  queue.push({
    type: 'done',
    data: {
      type: 'antigravity/prompt_complete',
      stopReason: normalizedStopReason,
      result: ctx.turnFinalText,
      status: 'failed',
      usage,
    },
    source: 'antigravity',
  });
}

export function failAntigravityTurn(
  queue: AsyncQueue<AgentEvent>,
  ctx: AntigravityTranslateContext,
  message: string,
  reason?: string,
): void {
  closeActiveThinking(queue, ctx);
  flushActiveTextSegment(queue, ctx);
  ctx.isStreaming = false;

  const usage = buildAntigravityTurnUsage(ctx);
  // Emit idle status BEFORE terminal error, and follow error with paired done
  // so Session.fanOutEvent clears its 250ms terminalErrorDrain timer cleanly.
  pushAntigravityStatus(queue, ctx, 'Done', false);
  queue.push({
    type: 'error',
    data: {
      message: redactSensitiveText(message),
      isTerminal: true,
      ...(reason ? { reason } : {}),
      usage,
    },
    source: 'antigravity',
  });
  queue.push({
    type: 'done',
    data: {
      type: 'antigravity/prompt_complete',
      stopReason: reason ?? 'error',
      result: '',
      status: 'failed',
      usage,
    },
    source: 'antigravity',
  });
}
