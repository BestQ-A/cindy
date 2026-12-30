export const HOST_HANDOFF_CALLBACK_MARKER = '[HOST_HANDOFF_CALLBACK]';

export type HandoffCallbackStatusKind = 'completed' | 'error' | 'unverified' | 'unknown';

export interface HandoffCallbackNotice {
  isHandoffCallback: true;
  statusKind: HandoffCallbackStatusKind;
  statusLabel: string;
  targetLabel?: string;
  targetSessionId?: string;
  endedAt?: string;
  triggerReason?: string;
  dispatchSummary?: string;
  bodyText: string;
  rawText: string;
}

const TARGET_LINE_RE = /^目标会话\s*[:：]\s*(.*)$/;
const STATUS_LINE_RE = /^状态\s*[:：]\s*(.*)$/;
const TRIGGER_REASON_LINE_RE = /^触发原因\s*[:：]\s*(.*)$/;
const DISPATCH_SUMMARY_LINE_RE = /^原派单摘要\s*[:：]\s*(.*)$/;
const RESULT_SECTION_RE = /^目标最新结果摘要\s*[:：]/;

function classifyStatus(statusLabel: string): HandoffCallbackStatusKind {
  const trimmed = statusLabel.trim();
  if (!trimmed) return 'unknown';
  const lower = trimmed.toLowerCase();
  if (
    trimmed === '已完成'
    || lower === 'completed'
    || lower === 'done'
    || lower === 'succeeded'
  ) {
    return 'completed';
  }
  if (
    trimmed === '执行异常'
    || trimmed.includes('异常')
    || trimmed.includes('失败')
    || trimmed.includes('中断')
    || trimmed.includes('错误')
    || lower === 'error'
    || lower === 'failed'
    || lower === 'interrupted'
  ) {
    return 'error';
  }
  if (
    trimmed === '结果待核验'
    || trimmed.includes('待核验')
    || trimmed.includes('未确认')
    || lower === 'unverified'
    || lower === 'needs_verification'
    || lower === 'pending'
  ) {
    return 'unverified';
  }
  return 'unknown';
}

function parseTargetLine(rawValue: string): { targetLabel?: string; targetSessionId?: string } {
  const value = rawValue.trim();
  if (!value) return {};
  const match = /^(.*?)\s*\(([^()\s]+)\)$/.exec(value);
  if (match) {
    const title = match[1].trim();
    const sessionId = match[2].trim();
    return {
      targetLabel: title || sessionId,
      targetSessionId: sessionId,
    };
  }
  return { targetLabel: value };
}

function parseStatusLine(rawValue: string): {
  statusKind: HandoffCallbackStatusKind;
  statusLabel: string;
  endedAt?: string;
} {
  const value = rawValue.trim();
  if (!value) return { statusKind: 'unknown', statusLabel: '' };
  const match = /^(.*?)(?:\s*\(\s*endedAt\s*[:：]\s*([^)]+?)\s*\))?$/i.exec(value);
  const statusLabel = (match?.[1] ?? value).trim();
  const endedAt = match?.[2]?.trim() || undefined;
  return {
    statusKind: classifyStatus(statusLabel),
    statusLabel,
    ...(endedAt ? { endedAt } : {}),
  };
}

export function parseHandoffCallbackNotice(content: string): HandoffCallbackNotice | null {
  if (typeof content !== 'string' || !content) return null;

  const normalized = content.replace(/\r\n?/g, '\n');
  const trimmedStart = normalized.trimStart();
  if (!trimmedStart.startsWith(HOST_HANDOFF_CALLBACK_MARKER)) return null;

  const newlineIdx = trimmedStart.indexOf('\n');
  const firstLine = (newlineIdx === -1 ? trimmedStart : trimmedStart.slice(0, newlineIdx)).trimEnd();
  if (firstLine !== HOST_HANDOFF_CALLBACK_MARKER) return null;

  const bodyText = (newlineIdx === -1 ? '' : trimmedStart.slice(newlineIdx + 1)).trim();
  if (!bodyText) return null;

  let statusKind: HandoffCallbackStatusKind = 'unknown';
  let statusLabel = '';
  let hasStatus = false;
  let targetLabel: string | undefined;
  let targetSessionId: string | undefined;
  let endedAt: string | undefined;
  let triggerReason: string | undefined;
  let dispatchSummary: string | undefined;

  const lines = bodyText.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || RESULT_SECTION_RE.test(line)) break;

    if (targetLabel === undefined) {
      const targetMatch = TARGET_LINE_RE.exec(line);
      if (targetMatch) {
        const parsedTarget = parseTargetLine(targetMatch[1]);
        targetLabel = parsedTarget.targetLabel;
        targetSessionId = parsedTarget.targetSessionId;
        continue;
      }
    }

    if (!hasStatus) {
      const statusMatch = STATUS_LINE_RE.exec(line);
      if (statusMatch) {
        const parsedStatus = parseStatusLine(statusMatch[1]);
        statusKind = parsedStatus.statusKind;
        statusLabel = parsedStatus.statusLabel;
        endedAt = parsedStatus.endedAt;
        hasStatus = true;
        continue;
      }
    }

    if (triggerReason === undefined) {
      const reasonMatch = TRIGGER_REASON_LINE_RE.exec(line);
      if (reasonMatch) {
        const reason = reasonMatch[1].trim();
        if (reason) triggerReason = reason;
        continue;
      }
    }

    if (dispatchSummary === undefined) {
      const summaryMatch = DISPATCH_SUMMARY_LINE_RE.exec(line);
      if (summaryMatch) {
        const summary = summaryMatch[1].trim();
        if (summary) dispatchSummary = summary;
      }
    }
  }

  return {
    isHandoffCallback: true,
    statusKind,
    statusLabel,
    ...(targetLabel ? { targetLabel } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(endedAt ? { endedAt } : {}),
    ...(triggerReason ? { triggerReason } : {}),
    ...(dispatchSummary ? { dispatchSummary } : {}),
    bodyText,
    rawText: trimmedStart.trimEnd(),
  };
}

export function isHandoffCallbackMessage(content: string): boolean {
  return parseHandoffCallbackNotice(content) !== null;
}
