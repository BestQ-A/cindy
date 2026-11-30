import { isTerminalAgentErrorEvent, type AgentEvent, type Session } from '@cindy/maker-core';
import { buildTurnUsageDetails } from '../../shared/turnUsageDetails.js';
import { recordSessionTurnTokens } from '../sessionSpendBroadcaster.js';
import { recordTurnUsageOnMessage } from '../turnCostBroadcaster.js';
import { rebroadcastTodaySpend, recordModelTurnUsage } from '../usageBroadcaster.js';
import { captureTurnUsageContext, type TurnUsageContext } from './turnUsageContext.js';

interface AntigravityTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

function readTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export interface RecordSessionAntigravityTurnUsageDeps {
  readonly turnModelPromiseBySession: Map<string, Promise<string>>;
  readonly turnUsageContextBySession: Map<string, TurnUsageContext>;
  readonly readSessionModelForUsage: (sessionId: string) => Promise<string>;
  readonly log: { warn: (message: string, meta?: unknown) => void };
}

/**
 * Record Antigravity turn token usage into daily_model_usage, daily_session_usage,
 * and assistant message metadata, including $0 subscription turns.
 */
export function recordSessionAntigravityTurnUsage(
  deps: RecordSessionAntigravityTurnUsageDeps,
  session: Session,
  event: AgentEvent,
  turnAssistantPersistId: string | undefined,
): void {
  if (event.source !== 'antigravity') return;

  const isDone = event.type === 'done';
  const isTerminalError = event.type === 'error' && isTerminalAgentErrorEvent(event);
  if (!isDone && !isTerminalError) return;

  const data = event.data as { usage?: AntigravityTurnUsage; durationMs?: unknown } | null;
  const rawUsage = data?.usage && typeof data.usage === 'object' ? data.usage : null;
  const inputTokensDelta = readTokenCount(rawUsage?.inputTokens);
  const outputTokensDelta = readTokenCount(rawUsage?.outputTokens);
  const cacheReadTokensDelta = readTokenCount(rawUsage?.cacheReadTokens);
  const cacheCreateTokensDelta = readTokenCount(rawUsage?.cacheCreationTokens);
  const totalTokens =
    inputTokensDelta + outputTokensDelta + cacheReadTokensDelta + cacheCreateTokensDelta;

  if (totalTokens <= 0) {
    if (isDone) {
      deps.turnModelPromiseBySession.delete(session.id);
      deps.turnUsageContextBySession.delete(session.id);
    }
    return;
  }

  const modelPromise =
    deps.turnModelPromiseBySession.get(session.id) ?? deps.readSessionModelForUsage(session.id);
  const turnContext =
    deps.turnUsageContextBySession.get(session.id) ?? captureTurnUsageContext(session.id);
  deps.turnModelPromiseBySession.delete(session.id);
  deps.turnUsageContextBySession.delete(session.id);

  recordSessionTurnTokens(session.id, totalTokens);

  const durationMs =
    typeof data?.durationMs === 'number' && Number.isFinite(data.durationMs) && data.durationMs >= 0
      ? data.durationMs
      : undefined;

  void (async () => {
    try {
      let model = 'unknown';
      try {
        const resolved = await modelPromise;
        if (resolved && resolved.trim()) model = resolved.trim();
      } catch {
        // Model lookup failure must not drop token accounting.
      }

      await recordModelTurnUsage({
        agentKind: 'antigravity',
        model,
        sessionId: session.id,
        inputTokensDelta,
        outputTokensDelta,
        cacheReadTokensDelta,
        cacheCreateTokensDelta,
      });
      void rebroadcastTodaySpend();

      if (turnAssistantPersistId) {
        const turnUsageDetails = buildTurnUsageDetails({
          inputTokens: inputTokensDelta,
          outputTokens: outputTokensDelta,
          cacheReadTokens: cacheReadTokensDelta,
          cacheCreateTokens: cacheCreateTokensDelta,
          model,
          providerId: turnContext.providerId ?? 'antigravity',
          billingSource: 'subscription',
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
        await recordTurnUsageOnMessage({
          sessionId: session.id,
          clientId: turnAssistantPersistId,
          turnUsageDetails,
        });
      }
    } catch (err) {
      deps.log.warn('recordSessionAntigravityTurnUsage failed:', err);
    }
  })();
}
