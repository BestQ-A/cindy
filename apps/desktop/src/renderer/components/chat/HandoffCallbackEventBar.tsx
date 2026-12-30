import { useId, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  TriangleAlert,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { CHAT_COLOR_TRANSITION_CLASS, CHAT_FOCUS_CLASS } from './chatChrome';
import type {
  HandoffCallbackNotice,
  HandoffCallbackStatusKind,
} from './handoffCallbackNotice';

export interface HandoffCallbackEventBarProps {
  notice: HandoffCallbackNotice;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  pendingActions?: ReactNode;
  className?: string;
}

const TONE_ICON_CLASS: Record<HandoffCallbackStatusKind, string> = {
  completed: 'text-[var(--text-secondary)]',
  unverified: 'text-[var(--warning-fg)]',
  error: 'text-[var(--error-fg)]',
  unknown: 'text-[var(--text-secondary)]',
};

const TONE_PILL_CLASS: Record<HandoffCallbackStatusKind, string> = {
  completed: 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
  unverified: 'bg-[var(--warning-bg-soft)] text-[var(--upgrade-banner-fg)]',
  error: 'bg-[var(--error-bg)] text-[var(--error-fg-strong)]',
  unknown: 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
};

const TONE_BORDER_CLASS: Record<HandoffCallbackStatusKind, string> = {
  completed: 'border-[var(--msg-tool-card-border)]',
  unverified: 'border-[var(--upgrade-banner-border)]',
  error: 'border-[var(--error-border)]',
  unknown: 'border-[var(--msg-tool-card-border)]',
};

function StatusIcon({ kind }: { kind: HandoffCallbackStatusKind }) {
  const iconClass = cn('shrink-0', TONE_ICON_CLASS[kind]);
  if (kind === 'error') {
    return <AlertCircle size={12} strokeWidth={1.85} aria-hidden className={iconClass} />;
  }
  if (kind === 'unverified') {
    return <TriangleAlert size={12} strokeWidth={1.85} aria-hidden className={iconClass} />;
  }
  if (kind === 'completed') {
    return <CheckCircle2 size={12} strokeWidth={1.85} aria-hidden className={iconClass} />;
  }
  return <Bell size={12} strokeWidth={1.85} aria-hidden className={iconClass} />;
}

export function HandoffCallbackEventBar({
  notice,
  expanded: controlledExpanded,
  onExpandedChange,
  pendingActions,
  className,
}: HandoffCallbackEventBarProps) {
  const { t } = useTranslation();
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const detailsId = useId();
  const isExpanded = controlledExpanded ?? uncontrolledExpanded;

  const handleToggle = () => {
    const next = !isExpanded;
    if (controlledExpanded === undefined) {
      setUncontrolledExpanded(next);
    }
    onExpandedChange?.(next);
  };

  const displayTarget =
    notice.targetLabel || notice.targetSessionId || t('chat.userMessage.agentSender.task');

  const displayStatus =
    notice.statusKind === 'completed'
      ? t('chat.userMessage.handoffCallback.statusCompleted')
      : notice.statusKind === 'error'
        ? t('chat.userMessage.handoffCallback.statusError')
        : notice.statusKind === 'unverified'
          ? t('chat.userMessage.handoffCallback.statusUnverified')
          : notice.statusLabel || t('chat.userMessage.handoffCallback.statusUnknown');

  const secondarySummary = notice.triggerReason || t('chat.userMessage.handoffCallback.label');

  const tooltip = [
    displayTarget,
    displayStatus,
    notice.triggerReason,
    notice.targetSessionId
      ? t('chat.userMessage.sourceIds.session', { id: notice.targetSessionId })
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      data-testid="handoff-callback-event-bar"
      data-handoff-status={notice.statusKind}
      className={cn('flex w-full min-w-0 flex-col items-start gap-1.5', className)}
    >
      <div className="flex w-full min-w-0 items-center gap-2">
        <button
          type="button"
          data-testid="handoff-callback-toggle"
          aria-expanded={isExpanded}
          aria-controls={detailsId}
          title={tooltip}
          onClick={handleToggle}
          className={cn(
            'inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-left',
            'bg-[var(--msg-tool-card-bg)] text-12 leading-[1.45] text-[var(--text-secondary)]',
            'hover:bg-[var(--surface-hover-soft)]',
            TONE_BORDER_CLASS[notice.statusKind],
            CHAT_COLOR_TRANSITION_CLASS,
            CHAT_FOCUS_CLASS,
          )}
        >
          <StatusIcon kind={notice.statusKind} />
          <span
            data-testid="handoff-callback-target"
            className="min-w-0 shrink truncate font-medium text-[var(--text-primary)]"
          >
            {displayTarget}
          </span>
          <span
            data-testid="handoff-callback-status"
            data-status={notice.statusKind}
            className={cn(
              'inline-flex shrink-0 items-center rounded-full px-1.5 py-px text-11 font-medium leading-[1.35]',
              TONE_PILL_CLASS[notice.statusKind],
            )}
          >
            {displayStatus}
          </span>
          <span aria-hidden className="shrink-0 text-[var(--text-tertiary)]">
            ·
          </span>
          <span
            data-testid="handoff-callback-reason"
            className="min-w-0 truncate text-11 text-[var(--text-secondary)]"
          >
            {secondarySummary}
          </span>
          {isExpanded ? (
            <ChevronDown size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
          ) : (
            <ChevronRight size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
          )}
        </button>
        {pendingActions && <div className="shrink-0">{pendingActions}</div>}
      </div>
      {isExpanded && (
        <div
          id={detailsId}
          data-testid="handoff-callback-details"
          className={cn(
            'w-full min-w-0 rounded-lg border bg-[var(--msg-tool-card-bg)] px-3 py-2',
            TONE_BORDER_CLASS[notice.statusKind],
          )}
        >
          <pre
            data-selection-quote-body=""
            className="chat-content-text m-0 max-h-72 overflow-y-auto select-text whitespace-pre-wrap font-mono text-12 leading-[1.55] text-[var(--text-secondary)] [overflow-wrap:anywhere]"
          >
            {notice.rawText}
          </pre>
        </div>
      )}
    </div>
  );
}
