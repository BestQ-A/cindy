import {
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { Folder, Sparkles, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TeammateStatus } from '@cindy/maker-shared/teammate-status';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { preventMiddleClickAutoscroll } from '@/lib/sidebarNewWindowActivation';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import type { BotHierarchyConfigV1 } from '../../../shared/botHierarchy';
import { BotAvatar } from './BotAvatar';
import { BotGroupSidebarAvatar } from './BotGroupAvatars';
import { TeammateStatusDot } from './TeammateStatusDot';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import { RemoteCompanionAvatar } from './animated-avatar/RemoteCompanionAvatar';
import type { CompanionAvatarActivity } from './animated-avatar/companionAvatarState';
import type { CompanionCatState } from './companionCatState';
import type { BotProfile } from './botStore';
import type { RemoteBot } from './remoteBotRoster';
import {
  buildTeammatesWallProjection,
  isWallItemAwaiting,
  isWallItemWorking,
  type TeammateWallFilter,
  type TeammateWallItem,
  type WallFolderCard,
} from './teammatesWallModel';

export interface WallTeammateAvatarProps {
  deviceId?: string;
  sessionId?: string | null;
  ownerId: string;
  name: string;
  avatar: string;
  avatarUrl?: string | null;
  avatarColor: string;
  ownerKey: string;
  activity: CompanionAvatarActivity | null;
  liveState?: CompanionCatState;
  livePriority?: 'high' | 'normal';
  sidebarPresenceKey?: string;
  interactive?: boolean;
}

export type WallEntryVisual =
  | {
      kind: 'group';
      group: BotGroupSummary;
    }
  | {
      kind: 'bot';
      bot: BotProfile | RemoteBot;
      avatarProps: WallTeammateAvatarProps;
    };

export interface TeammatesWallViewProps {
  items: readonly TeammateWallItem[];
  visualByKey: ReadonlyMap<string, WallEntryVisual>;
  hierarchyConfig: BotHierarchyConfigV1;
  localDeviceId?: string | null;
  showShortcuts: boolean;
  onToggleShortcuts: () => void;
  onSmartOrganize: () => void;
  onOpen: (key: string, event?: MouseEvent<HTMLButtonElement>) => void;
  onAuxOpen: (key: string, event: MouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (key: string, origin: HTMLButtonElement, x: number, y: number) => void;
  onPreloadIntent: (key: string) => void;
  onPrefetchPointerDown: (key: string, event: PointerEvent<HTMLButtonElement>) => void;
  getDragProps: (key: string) => Record<string, unknown>;
  avatarComponent?: ComponentType<WallTeammateAvatarProps & { size: 'row' | 'strip' }>;
}

const RECENT_PREVIEW_LIMIT = 8;

const FOCUS_RING_CLASS =
  'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

function FallbackTeammateAvatar({
  deviceId,
  sessionId,
  ownerId,
  name,
  avatar,
  avatarUrl,
  avatarColor,
  ownerKey,
  size,
  activity,
  liveState,
  livePriority,
  sidebarPresenceKey,
  interactive,
}: WallTeammateAvatarProps & { size: 'row' | 'strip' }) {
  if (isLiveBlackCatAvatar(avatar)) {
    return (
      <BotAvatar
        bot={{ deviceId, name, avatar, avatarUrl, avatarColor }}
        size={size}
        liveState={liveState}
        livePriority={livePriority}
        sidebarPresenceKey={sidebarPresenceKey}
        interactive={interactive}
      />
    );
  }
  if (deviceId) {
    return (
      <RemoteCompanionAvatar
        deviceId={deviceId}
        sessionId={sessionId ?? null}
        ownerId={ownerId}
        name={name}
        avatar={avatar}
        avatarUrl={avatarUrl}
        avatarColor={avatarColor}
        ownerKey={ownerKey}
        size={size}
      />
    );
  }
  return (
    <BotAvatar
      bot={{ name, avatar, avatarUrl, avatarColor }}
      size={size}
      motion={{ ownerKey, activity }}
    />
  );
}

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

function statusDotColorVar(status: TeammateStatus): string | null {
  if (status === 'error') return 'var(--card-status-error)';
  if (status === 'awaiting') return 'var(--card-status-awaiting)';
  if (status === 'running') return 'var(--status-bar-accent)';
  if (status === 'done' || status === 'unread') return 'var(--card-status-done)';
  return null;
}

function renderMiniAvatar(item: TeammateWallItem, visual: WallEntryVisual | undefined) {
  if (visual?.kind === 'bot') {
    return <BotAvatar bot={visual.bot} size="xs" />;
  }
  if (visual?.kind === 'group') {
    if (visual.group.avatarUrl) {
      return <BotAvatar bot={visual.group} size="xs" />;
    }
    const firstMember = visual.group.members[0];
    if (firstMember) {
      return <BotAvatar bot={firstMember} size="xs" />;
    }
  }
  return (
    <span
      aria-hidden
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--sidebar-list-muted)]"
    >
      <Users size={11} strokeWidth={2} />
    </span>
  );
}

export function TeammatesWallView({
  items,
  visualByKey,
  hierarchyConfig,
  localDeviceId,
  showShortcuts,
  onToggleShortcuts,
  onSmartOrganize,
  onOpen,
  onAuxOpen,
  onContextMenu,
  onPreloadIntent,
  onPrefetchPointerDown,
  getDragProps,
  avatarComponent,
}: TeammatesWallViewProps) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState<TeammateWallFilter>('all');
  const [awaitingIndex, setAwaitingIndex] = useState(0);
  const [expandedFolderId, setExpandedFolderId] = useState<string | null>(null);
  const [showAllRecent, setShowAllRecent] = useState(false);

  const TeammateAvatar = avatarComponent ?? FallbackTeammateAvatar;

  const projection = useMemo(
    () =>
      buildTeammatesWallProjection(items, hierarchyConfig, {
        filter,
        localDeviceId,
      }),
    [items, hierarchyConfig, filter, localDeviceId],
  );

  const { counts, wallItems, awaitingItems, folderCards, recentItems, filteredItems } = projection;

  useEffect(() => {
    if (!showShortcuts || wallItems.length === 0) return undefined;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) {
        return;
      }
      if (isEditableTarget(event.target)) return;
      if (!/^[1-9]$/.test(event.key)) return;
      const index = Number(event.key) - 1;
      const target = wallItems[index];
      if (!target) return;
      event.preventDefault();
      onOpen(target.key);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showShortcuts, wallItems, onOpen]);

  const safeAwaitingIndex = awaitingItems.length > 0 ? awaitingIndex % awaitingItems.length : 0;
  const spotlight = awaitingItems[safeAwaitingIndex] ?? null;

  const expandedFolder: WallFolderCard | null =
    expandedFolderId ? folderCards.find((card) => card.folderId === expandedFolderId) ?? null : null;

  const visibleRecentItems = showAllRecent
    ? recentItems
    : recentItems.slice(0, RECENT_PREVIEW_LIMIT);
  const feedItems = filter === 'all' ? visibleRecentItems : filteredItems;
  const canToggleExpandAll = filter === 'all' && recentItems.length > RECENT_PREVIEW_LIMIT;

  const buildItemInteractionProps = (item: TeammateWallItem) => ({
    ...getDragProps(item.key),
    'aria-haspopup': 'menu' as const,
    onMouseEnter: () => onPreloadIntent(item.key),
    onFocus: () => onPreloadIntent(item.key),
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) =>
      onPrefetchPointerDown(item.key, event),
    onMouseDown: preventMiddleClickAutoscroll,
    onClick: (event: MouseEvent<HTMLButtonElement>) => onOpen(item.key, event),
    onAuxClick: (event: MouseEvent<HTMLButtonElement>) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      onAuxOpen(item.key, event);
    },
    onContextMenu: (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      onContextMenu(item.key, event.currentTarget, event.clientX, event.clientY);
    },
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onContextMenu(item.key, event.currentTarget, rect.left + 10, rect.bottom);
    },
  });

  const renderFeedRow = (item: TeammateWallItem, showSubtitle: boolean) => {
    const visual = visualByKey.get(item.key);
    const awaiting = isWallItemAwaiting(item);
    const working = isWallItemWorking(item);
    const badgeCount = item.awaitingCount > 0 ? item.awaitingCount : item.unreadCount;
    const dotColor = statusDotColorVar(item.status);
    const isError = item.status === 'error';

    return (
      <button
        key={item.key}
        type="button"
        data-testid="teammates-wall-recent-row"
        data-wall-item-key={item.key}
        aria-current={item.selected ? 'page' : undefined}
        {...buildItemInteractionProps(item)}
        className={cn(
          'flex w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left transition-colors',
          FOCUS_RING_CLASS,
          showSubtitle ? 'min-h-7 py-1.5' : 'h-7',
          item.selected
            ? 'bg-sidebar-item-active text-[var(--text-primary)]'
            : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
        )}
      >
        {renderMiniAvatar(item, visual)}
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-12 leading-tight font-normal">{item.name}</span>
            {badgeCount > 0 ? (
              <span
                className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-10 leading-none font-medium tabular-nums"
                style={
                  awaiting
                    ? {
                        backgroundColor: isError
                          ? 'var(--card-status-error)'
                          : 'var(--card-status-awaiting)',
                        color: 'var(--surface)',
                      }
                    : {
                        backgroundColor: 'var(--surface-chip)',
                        color: 'var(--text-primary)',
                      }
                }
              >
                {formatBadgeCount(badgeCount)}
              </span>
            ) : dotColor ? (
              <span
                aria-hidden
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  working && !awaiting && 'session-status-breathing',
                )}
                style={{ backgroundColor: dotColor }}
              />
            ) : null}
          </span>
          {showSubtitle && item.subtitle ? (
            <span className="truncate text-11 leading-snug text-[var(--text-secondary)]">
              {item.subtitle}
            </span>
          ) : null}
        </span>
        {item.timestamp ? (
          <span className="shrink-0 whitespace-nowrap text-right text-11 leading-tight tabular-nums text-[var(--sidebar-list-muted)]">
            {item.timestamp}
          </span>
        ) : null}
      </button>
    );
  };

  const renderFilterPill = (
    mode: TeammateWallFilter,
    label: string,
    count: number | null,
    tone: 'neutral' | 'awaiting' | 'working',
  ) => {
    const active = filter === mode;
    const isAwaitingTone = tone === 'awaiting' && (counts.awaiting > 0 || active);
    const isWorkingTone = tone === 'working' && counts.working > 0;
    const pillStyle =
      tone === 'awaiting' && (counts.awaiting > 0 || active)
        ? {
            backgroundColor:
              'color-mix(in srgb, var(--card-status-awaiting) 14%, transparent)',
          }
        : undefined;

    return (
      <button
        type="button"
        aria-pressed={active}
        data-wall-filter={mode}
        onClick={() => setFilter(mode)}
        style={pillStyle}
        className={cn(
          'inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-11 leading-none font-medium transition-colors',
          FOCUS_RING_CLASS,
          isAwaitingTone
            ? 'text-[var(--card-status-awaiting)]'
            : active
              ? 'bg-sidebar-item-active text-[var(--text-primary)]'
              : isWorkingTone
                ? 'text-[var(--status-bar-accent)] hover:bg-sidebar-item-hover'
                : 'text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
        )}
      >
        <span>{label}</span>
        {count !== null ? (
          <span className="tabular-nums">{count}</span>
        ) : null}
      </button>
    );
  };

  return (
    <div data-testid="teammates-wall-view" className="flex flex-col gap-2 pr-2 pl-2">
      <div
        data-testid="teammates-wall-filter-bar"
        className="flex flex-wrap items-center gap-1 pb-1.5"
      >
        {renderFilterPill('all', t('bots.wall.overview'), null, 'neutral')}
        {renderFilterPill(
          'awaiting',
          t('bots.wall.awaiting'),
          counts.awaiting > 0 ? counts.awaiting : null,
          'awaiting',
        )}
        {renderFilterPill(
          'working',
          t('bots.wall.working'),
          counts.working > 0 ? counts.working : null,
          'working',
        )}
        {renderFilterPill('bots', t('bots.wall.allBots'), counts.total, 'neutral')}
      </div>

      {filter === 'all' && wallItems.length > 0 ? (
        <section aria-label={t('bots.wall.frequent')} className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-1 px-0.5">
            <span className="text-11 leading-snug font-medium text-[var(--sidebar-list-muted)]">
              {t('bots.wall.frequent')}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                data-testid="teammates-wall-shortcuts-toggle"
                aria-pressed={showShortcuts}
                title={t('bots.wall.shortcutsTitle')}
                onClick={onToggleShortcuts}
                className={cn(
                  'inline-flex h-5 shrink-0 items-center rounded-full border px-1.5 text-10 leading-none font-medium transition-colors',
                  FOCUS_RING_CLASS,
                  showShortcuts
                    ? 'border-[var(--status-bar-accent)] bg-sidebar-item-active text-[var(--text-primary)]'
                    : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
                )}
              >
                {t('bots.wall.shortcuts')}
              </button>
              <button
                type="button"
                data-testid="teammates-wall-organize-btn"
                onClick={onSmartOrganize}
                className={cn(
                  'inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-1.5 text-10 leading-none font-medium text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
                  FOCUS_RING_CLASS,
                )}
              >
                <Sparkles size={10} strokeWidth={2} className="text-[var(--status-bar-accent)]" aria-hidden />
                <span>{t('bots.wall.organize')}</span>
              </button>
            </div>
          </div>

          <div data-testid="teammates-wall-grid" className="grid grid-cols-4 gap-1">
            {wallItems.map((item, index) => {
              const visual = visualByKey.get(item.key);
              const isError = item.status === 'error';
              const isAwaiting = isWallItemAwaiting(item);
              const hasNumericBadge = item.awaitingCount > 0 || item.unreadCount > 0;
              const badgeValue = item.awaitingCount > 0 ? item.awaitingCount : item.unreadCount;
              const tooltipParts = [
                item.name,
                ...(item.pinned ? [t('bots.list.pinned')] : []),
                ...(item.status !== 'idle' ? [t(`bots.avatarStatus.${item.status}`)] : []),
                ...(item.subtitle ? [item.subtitle] : []),
              ];
              const tooltipText = tooltipParts.join(' · ');
              const tileStyle =
                !item.selected && isAwaiting
                  ? {
                      backgroundColor: isError
                        ? 'color-mix(in srgb, var(--card-status-error) 10%, var(--surface-elevated))'
                        : 'color-mix(in srgb, var(--card-status-awaiting) 10%, var(--surface-elevated))',
                    }
                  : undefined;

              return (
                <Tip key={item.key} text={tooltipText} side="bottom">
                  <button
                    type="button"
                    data-testid="teammates-wall-tile"
                    data-wall-item-key={item.key}
                    aria-current={item.selected ? 'page' : undefined}
                    aria-label={item.name}
                    style={tileStyle}
                    {...buildItemInteractionProps(item)}
                    className={cn(
                      'flex min-w-0 flex-col items-center rounded-xl px-1 py-1.5 transition-colors',
                      FOCUS_RING_CLASS,
                      item.selected
                        ? 'bg-sidebar-item-active ring-1 ring-[var(--status-bar-accent)]'
                        : isAwaiting
                          ? isError
                            ? 'ring-1 ring-[var(--card-status-error)]'
                            : 'ring-1 ring-[var(--card-status-awaiting)]'
                          : 'hover:bg-sidebar-item-hover',
                    )}
                  >
                    <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl overflow-visible">
                      {visual?.kind === 'group' ? (
                        <BotGroupSidebarAvatar
                          members={visual.group.members}
                          group={visual.group}
                          compact
                        />
                      ) : visual?.kind === 'bot' ? (
                        <TeammateAvatar {...visual.avatarProps} size="strip" />
                      ) : (
                        <span
                          aria-hidden
                          className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--sidebar-list-muted)]"
                        >
                          <Users size={16} strokeWidth={2} />
                        </span>
                      )}

                      {hasNumericBadge ? (
                        <span
                          data-testid="teammates-wall-badge"
                          className="pointer-events-none absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-10 leading-none font-medium tabular-nums"
                          style={
                            item.awaitingCount > 0 || item.mentioned
                              ? {
                                  backgroundColor: isError
                                    ? 'var(--card-status-error)'
                                    : 'var(--card-status-awaiting)',
                                  color: 'var(--surface)',
                                }
                              : {
                                  backgroundColor: 'var(--surface-chip)',
                                  color: 'var(--text-primary)',
                                }
                          }
                        >
                          {formatBadgeCount(badgeValue)}
                        </span>
                      ) : item.status !== 'idle' ? (
                        <TeammateStatusDot
                          status={item.status}
                          mentioned={item.mentioned}
                          group={item.kind === 'group'}
                        />
                      ) : null}

                      {showShortcuts && index < 9 ? (
                        <span
                          data-testid="teammates-wall-keycap"
                          className="pointer-events-none absolute -top-1 -left-1 flex h-4 min-w-4 items-center justify-center rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-0.5 text-10 leading-none font-medium tabular-nums text-[var(--text-secondary)]"
                        >
                          {index + 1}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-1 w-full truncate text-center text-11 leading-tight text-[var(--sidebar-nav-text)]">
                      {item.name}
                    </span>
                  </button>
                </Tip>
              );
            })}
          </div>
        </section>
      ) : null}

      {filter === 'all' && spotlight ? (
        <section
          data-testid="teammates-wall-awaiting-card"
          aria-label={t('bots.wall.waitingOnYou')}
          className="flex items-start gap-1.5 rounded-xl border px-2.5 py-2 transition-colors"
          style={{
            borderColor:
              spotlight.status === 'error'
                ? 'color-mix(in srgb, var(--card-status-error) 32%, var(--border-default))'
                : 'color-mix(in srgb, var(--card-status-awaiting) 32%, var(--border-default))',
            backgroundColor:
              spotlight.status === 'error'
                ? 'color-mix(in srgb, var(--card-status-error) 10%, var(--surface-elevated))'
                : 'color-mix(in srgb, var(--card-status-awaiting) 10%, var(--surface-elevated))',
          }}
        >
          <button
            type="button"
            data-testid="teammates-wall-awaiting-open"
            {...buildItemInteractionProps(spotlight)}
            className={cn(
              'flex min-w-0 flex-1 flex-col gap-0.5 rounded-lg text-left',
              FOCUS_RING_CLASS,
            )}
          >
            <span className="flex min-w-0 items-center justify-between gap-2">
              <span
                className={cn(
                  'min-w-0 truncate text-11 leading-snug font-medium',
                  spotlight.status === 'error'
                    ? 'text-[var(--error-fg)]'
                    : 'text-[var(--card-status-awaiting)]',
                )}
              >
                {spotlight.name} ·{' '}
                {spotlight.status === 'error'
                  ? t('bots.wall.needsAttention')
                  : t('bots.wall.waitingOnYou')}
              </span>
              {spotlight.timestamp ? (
                <span className="shrink-0 whitespace-nowrap text-10 leading-snug tabular-nums text-[var(--sidebar-list-muted)]">
                  {spotlight.timestamp}
                </span>
              ) : null}
            </span>
            {spotlight.subtitle ? (
              <span className="truncate text-11 leading-snug text-[var(--text-secondary)]">
                {spotlight.subtitle}
              </span>
            ) : null}
          </button>

          {awaitingItems.length > 1 ? (
            <button
              type="button"
              data-testid="teammates-wall-awaiting-next"
              aria-label={t('bots.wall.nextAwaiting')}
              onClick={() => setAwaitingIndex((idx) => (idx + 1) % awaitingItems.length)}
              className={cn(
                'inline-flex h-5 shrink-0 items-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-1.5 text-10 leading-none font-medium tabular-nums text-[var(--text-secondary)] transition-colors hover:bg-sidebar-item-hover',
                FOCUS_RING_CLASS,
              )}
            >
              {safeAwaitingIndex + 1}/{awaitingItems.length}
            </button>
          ) : null}
        </section>
      ) : null}

      {filter === 'all' && folderCards.length > 0 ? (
        <section
          data-testid="teammates-wall-folders"
          aria-label={t('bots.wall.groupsSection')}
          className="flex flex-col gap-1.5"
        >
          <div className="flex items-center justify-between px-0.5">
            <span className="text-11 leading-snug font-medium text-[var(--sidebar-list-muted)]">
              {t('bots.wall.groupsSection')}
            </span>
            <span className="text-10 leading-snug tabular-nums text-[var(--sidebar-list-muted)]">
              {t('bots.wall.groupsCount', { count: folderCards.length })}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            {folderCards.map((folder) => {
              const isExpanded = expandedFolder?.folderId === folder.folderId;
              const dotColor = statusDotColorVar(folder.aggregatedStatus);

              return (
                <button
                  key={folder.folderId}
                  type="button"
                  data-testid="teammates-wall-folder-pill"
                  data-folder-id={folder.folderId}
                  aria-expanded={isExpanded}
                  onClick={() =>
                    setExpandedFolderId((current) =>
                      current === folder.folderId ? null : folder.folderId,
                    )
                  }
                  className={cn(
                    'flex min-w-0 items-center gap-1.5 rounded-xl border px-2 py-1.5 text-left transition-colors',
                    FOCUS_RING_CLASS,
                    isExpanded
                      ? 'border-[var(--status-bar-accent)] bg-sidebar-item-active'
                      : 'border-[var(--border-default)] bg-[var(--surface-elevated)] hover:bg-sidebar-item-hover',
                  )}
                >
                  <span aria-hidden className="flex shrink-0 items-center">
                    {folder.previewItems.length > 0 ? (
                      folder.previewItems.map((previewItem, idx) => (
                        <span
                          key={previewItem.key}
                          className={cn('flex shrink-0 rounded-full', idx > 0 && '-ml-1.5')}
                        >
                          {renderMiniAvatar(previewItem, visualByKey.get(previewItem.key))}
                        </span>
                      ))
                    ) : (
                      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--sidebar-list-muted)]">
                        <Folder size={12} strokeWidth={2} />
                      </span>
                    )}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-11 leading-tight font-medium text-[var(--sidebar-nav-text)]">
                      {folder.name}
                    </span>
                    <span className="flex items-center gap-1 text-10 leading-tight tabular-nums text-[var(--sidebar-list-muted)]">
                      <span>{folder.totalCount}</span>
                      {dotColor ? (
                        <span
                          aria-hidden
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: dotColor }}
                        />
                      ) : null}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {expandedFolder ? (
            <div
              data-testid="teammates-wall-folder-panel"
              className="flex flex-col gap-0.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1"
            >
              {expandedFolder.items.length > 0 ? (
                expandedFolder.items.map((item) => renderFeedRow(item, false))
              ) : (
                <p className="px-2 py-1.5 text-11 leading-snug text-[var(--sidebar-list-muted)]">
                  {t('bots.wall.folderEmpty')}
                </p>
              )}
            </div>
          ) : null}
        </section>
      ) : null}

      <section aria-label={t('bots.wall.recentSection')} className="flex flex-col gap-1">
        {filter === 'all' ? (
          <div className="flex items-center justify-between px-0.5">
            <span className="text-11 leading-snug font-medium text-[var(--sidebar-list-muted)]">
              {t('bots.wall.recentSection')}
            </span>
          </div>
        ) : null}

        {feedItems.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            {feedItems.map((item) => renderFeedRow(item, filter === 'awaiting'))}
          </div>
        ) : filter === 'awaiting' ? (
          <p className="px-2 py-2 text-center text-11 leading-snug text-[var(--sidebar-list-muted)]">
            {t('bots.wall.emptyAwaiting')}
          </p>
        ) : filter === 'working' ? (
          <p className="px-2 py-2 text-center text-11 leading-snug text-[var(--sidebar-list-muted)]">
            {t('bots.wall.emptyWorking')}
          </p>
        ) : null}

        {canToggleExpandAll ? (
          <button
            type="button"
            data-testid="teammates-wall-expand-all"
            aria-expanded={showAllRecent}
            onClick={() => setShowAllRecent((value) => !value)}
            className={cn(
              'flex h-6 w-full items-center justify-center rounded-full px-2 text-11 leading-none font-normal text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
              FOCUS_RING_CLASS,
            )}
          >
            {showAllRecent
              ? t('bots.wall.collapseAll')
              : t('bots.wall.expandAll', { count: counts.total })}
          </button>
        ) : null}
      </section>

      <div
        data-testid="teammates-wall-footer"
        className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 text-10 leading-tight tabular-nums text-[var(--sidebar-list-muted)]"
      >
        <button
          type="button"
          data-testid="teammates-wall-footer-awaiting"
          onClick={() => setFilter('awaiting')}
          className={cn(
            'inline-flex items-center gap-1 rounded px-0.5 transition-colors hover:text-[var(--sidebar-nav-text)]',
            FOCUS_RING_CLASS,
            counts.awaiting > 0 && 'text-[var(--card-status-awaiting)]',
          )}
        >
          <span
            aria-hidden
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{
              backgroundColor:
                counts.awaiting > 0
                  ? 'var(--card-status-awaiting)'
                  : 'var(--border-default)',
            }}
          />
          <span>{t('bots.wall.footerAwaiting', { count: counts.awaiting })}</span>
        </button>
        <span aria-hidden>·</span>
        <button
          type="button"
          data-testid="teammates-wall-footer-working"
          onClick={() => setFilter('working')}
          className={cn(
            'rounded px-0.5 transition-colors hover:text-[var(--sidebar-nav-text)]',
            FOCUS_RING_CLASS,
            counts.working > 0 && 'text-[var(--status-bar-accent)]',
          )}
        >
          {t('bots.wall.footerWorking', { count: counts.working })}
        </button>
        <span aria-hidden>·</span>
        <button
          type="button"
          data-testid="teammates-wall-footer-done"
          onClick={() => setFilter('bots')}
          className={cn(
            'rounded px-0.5 transition-colors hover:text-[var(--sidebar-nav-text)]',
            FOCUS_RING_CLASS,
          )}
        >
          {t('bots.wall.footerDone', { count: counts.done })}
        </button>
      </div>
    </div>
  );
}
