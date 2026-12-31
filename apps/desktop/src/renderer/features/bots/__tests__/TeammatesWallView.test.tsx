// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../BotAvatar', () => ({
  BotAvatar: ({ bot, size }: { bot: { name: string }; size?: string }) => (
    <span data-testid="mock-bot-avatar" data-size={size}>
      {bot.name.slice(0, 1)}
    </span>
  ),
}));

vi.mock('../BotGroupAvatars', () => ({
  BotGroupSidebarAvatar: ({ group }: { group?: { name: string } }) => (
    <span data-testid="mock-group-avatar">{group?.name ?? 'G'}</span>
  ),
}));

vi.mock('../TeammateStatusDot', () => ({
  TeammateStatusDot: ({ status }: { status: string }) => (
    <span data-testid="mock-status-dot" data-status={status} />
  ),
}));

vi.mock('../animated-avatar/RemoteCompanionAvatar', () => ({
  RemoteCompanionAvatar: ({ name }: { name: string }) => (
    <span data-testid="mock-remote-avatar">{name.slice(0, 1)}</span>
  ),
}));

import {
  assignItemsToFolder,
  botHierarchyItemKey,
  createBotFolder,
  createEmptyBotHierarchyConfig,
} from '../../../../shared/botHierarchy';
import type { BotGroupSummary } from '../../../../shared/botGroupChat';
import type { BotProfile } from '../botStore';
import { TeammatesWallView, type WallEntryVisual } from '../TeammatesWallView';
import type { TeammateWallItem } from '../teammatesWallModel';

afterEach(() => {
  cleanup();
});

function makeBotProfile(id: string, name: string): BotProfile {
  return {
    id,
    name,
    avatar: 'A',
    avatarColor: 'blue',
    description: `${name} desc`,
    status: 'active',
    createdAt: 1000,
    updatedAt: 1000,
    sessions: [],
  } as unknown as BotProfile;
}

function makeWallItem(
  overrides: Partial<TeammateWallItem> & { key: string; name?: string },
): TeammateWallItem {
  const kind = overrides.kind ?? 'bot';
  const botId = overrides.botId ?? (kind === 'group' ? undefined : overrides.key.replace(/^local:/, ''));
  const itemKey =
    overrides.itemKey ??
    (kind === 'group'
      ? `group:${overrides.key.replace(/^group:/, '')}`
      : botHierarchyItemKey(botId ?? overrides.key, overrides.deviceId));
  return {
    key: overrides.key,
    itemKey,
    kind,
    botId,
    deviceId: overrides.deviceId ?? null,
    name: overrides.name ?? overrides.key,
    pinned: overrides.pinned ?? false,
    status: overrides.status ?? 'idle',
    typing: overrides.typing ?? false,
    unreadCount: overrides.unreadCount ?? 0,
    awaitingCount: overrides.awaitingCount ?? 0,
    mentioned: overrides.mentioned ?? false,
    activityAt: overrides.activityAt ?? 100,
    timestamp: overrides.timestamp ?? '1m',
    subtitle: overrides.subtitle ?? `${overrides.name ?? overrides.key} preview`,
    selected: overrides.selected ?? false,
    online: overrides.online ?? true,
  };
}

function makeVisuals(items: readonly TeammateWallItem[]): Map<string, WallEntryVisual> {
  const map = new Map<string, WallEntryVisual>();
  for (const item of items) {
    if (item.kind === 'group') {
      map.set(item.key, {
        kind: 'group',
        group: {
          id: item.key.replace(/^group:/, ''),
          name: item.name,
          members: [{ botId: 'm1', name: 'Member', avatar: 'M', avatarColor: 'green' }],
        } as unknown as BotGroupSummary,
      });
    } else {
      const bot = makeBotProfile(item.botId ?? item.key, item.name);
      map.set(item.key, {
        kind: 'bot',
        bot,
        avatarProps: {
          ownerId: bot.id,
          name: bot.name,
          avatar: bot.avatar,
          avatarColor: bot.avatarColor,
          ownerKey: `local:${bot.id}`,
          activity: null,
        },
      });
    }
  }
  return map;
}

function renderWall(
  items: readonly TeammateWallItem[],
  overrides: Partial<React.ComponentProps<typeof TeammatesWallView>> = {},
) {
  const handlers = {
    onToggleShortcuts: vi.fn(),
    onSmartOrganize: vi.fn(),
    onOpen: vi.fn(),
    onAuxOpen: vi.fn(),
    onContextMenu: vi.fn(),
    onPreloadIntent: vi.fn(),
    onPrefetchPointerDown: vi.fn(),
    getDragProps: vi.fn(() => ({ draggable: true })),
  };
  const utils = render(
    <TeammatesWallView
      items={items}
      visualByKey={makeVisuals(items)}
      hierarchyConfig={createEmptyBotHierarchyConfig()}
      showShortcuts={false}
      {...handlers}
      {...overrides}
    />,
  );
  return { ...utils, ...handlers };
}

describe('TeammatesWallView', () => {
  it('renders 4-column wall tiles with pinned bots, status dots, unread badges, and active ring', () => {
    const items = [
      makeWallItem({ key: 'local:alpha', name: 'Alpha', pinned: true, selected: true, status: 'running' }),
      makeWallItem({ key: 'local:beta', name: 'Beta', pinned: true, awaitingCount: 2, status: 'awaiting' }),
      makeWallItem({ key: 'local:gamma', name: 'Gamma', pinned: true, unreadCount: 5, status: 'unread' }),
      makeWallItem({ key: 'group:team', kind: 'group', name: 'Team', pinned: true, status: 'done' }),
    ];

    renderWall(items);

    const grid = screen.getByTestId('teammates-wall-grid');
    expect(grid.className).toContain('grid-cols-4');

    const tiles = within(grid).getAllByTestId('teammates-wall-tile');
    expect(tiles).toHaveLength(4);
    expect(tiles[0]?.getAttribute('aria-current')).toBe('page');
    expect(tiles[0]?.className).toContain('ring-[var(--status-bar-accent)]');
    expect(within(tiles[0]!).getByTestId('mock-status-dot').getAttribute('data-status')).toBe('running');

    expect(within(tiles[1]!).getByTestId('teammates-wall-badge').textContent).toBe('2');
    expect(within(tiles[2]!).getByTestId('teammates-wall-badge').textContent).toBe('5');
    expect(within(tiles[3]!).getByTestId('mock-group-avatar').textContent).toBe('Team');
  });

  it('shows 1-9 keycaps when shortcuts are enabled and triggers Alt+1 quick switch ignoring inputs', () => {
    const items = [
      makeWallItem({ key: 'local:one', name: 'One', pinned: true }),
      makeWallItem({ key: 'local:two', name: 'Two', pinned: true }),
    ];
    const onToggleShortcuts = vi.fn();
    const onOpen = vi.fn();

    const { rerender } = render(
      <>
        <input data-testid="wall-test-input" />
        <TeammatesWallView
          items={items}
          visualByKey={makeVisuals(items)}
          hierarchyConfig={createEmptyBotHierarchyConfig()}
          showShortcuts={false}
          onToggleShortcuts={onToggleShortcuts}
          onSmartOrganize={vi.fn()}
          onOpen={onOpen}
          onAuxOpen={vi.fn()}
          onContextMenu={vi.fn()}
          onPreloadIntent={vi.fn()}
          onPrefetchPointerDown={vi.fn()}
          getDragProps={() => ({})}
        />
      </>,
    );

    expect(screen.queryAllByTestId('teammates-wall-keycap')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('teammates-wall-shortcuts-toggle'));
    expect(onToggleShortcuts).toHaveBeenCalledTimes(1);

    rerender(
      <>
        <input data-testid="wall-test-input" />
        <TeammatesWallView
          items={items}
          visualByKey={makeVisuals(items)}
          hierarchyConfig={createEmptyBotHierarchyConfig()}
          showShortcuts
          onToggleShortcuts={onToggleShortcuts}
          onSmartOrganize={vi.fn()}
          onOpen={onOpen}
          onAuxOpen={vi.fn()}
          onContextMenu={vi.fn()}
          onPreloadIntent={vi.fn()}
          onPrefetchPointerDown={vi.fn()}
          getDragProps={() => ({})}
        />
      </>,
    );

    const keycaps = screen.getAllByTestId('teammates-wall-keycap');
    expect(keycaps.map((el) => el.textContent)).toEqual(['1', '2']);

    fireEvent.keyDown(screen.getByTestId('wall-test-input'), { key: '1', altKey: true });
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: '1', altKey: true });
    expect(onOpen).toHaveBeenCalledWith('local:one');
  });

  it('renders inline awaiting spotlight card, opens on click, and cycles multiple awaiting bots', () => {
    const items = [
      makeWallItem({
        key: 'local:wait-1',
        name: 'WaitOne',
        status: 'awaiting',
        subtitle: 'Need approval on PR #1',
        activityAt: 200,
      }),
      makeWallItem({
        key: 'local:wait-2',
        name: 'WaitTwo',
        status: 'error',
        subtitle: 'Build crashed',
        activityAt: 100,
      }),
    ];

    const { onOpen } = renderWall(items);

    const card = screen.getByTestId('teammates-wall-awaiting-card');
    expect(card.textContent).toContain('WaitOne');
    expect(card.textContent).toContain('Need approval on PR #1');

    fireEvent.click(screen.getByTestId('teammates-wall-awaiting-open'));
    expect(onOpen).toHaveBeenCalledWith('local:wait-1', expect.anything());

    const nextButton = screen.getByTestId('teammates-wall-awaiting-next');
    expect(nextButton.textContent).toBe('1/2');
    fireEvent.click(nextButton);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(card.textContent).toContain('WaitTwo');
    expect(card.textContent).toContain('bots.wall.needsAttention');
    expect(nextButton.textContent).toBe('2/2');
  });

  it('renders 2-column folder cards and toggles inline member list on click', () => {
    const items = [
      makeWallItem({ key: 'local:dev', name: 'DevBot', pinned: true, status: 'running' }),
      makeWallItem({ key: 'local:ops', name: 'OpsBot', status: 'idle' }),
    ];
    let config = createEmptyBotHierarchyConfig();
    const eng = createBotFolder(config, { name: 'Engineering', parentId: null });
    config = assignItemsToFolder(eng.config, [botHierarchyItemKey('dev')], eng.folder.id);
    const emptyFolder = createBotFolder(config, { name: 'Empty', parentId: null });
    config = emptyFolder.config;

    const { onOpen } = renderWall(items, { hierarchyConfig: config });

    const folderSection = screen.getByTestId('teammates-wall-folders');
    const pills = within(folderSection).getAllByTestId('teammates-wall-folder-pill');
    expect(pills).toHaveLength(2);
    expect(pills[0]?.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(pills[0]!);
    expect(pills[0]?.getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByTestId('teammates-wall-folder-panel');
    expect(within(panel).getByText('DevBot')).toBeTruthy();

    fireEvent.click(within(panel).getByText('DevBot'));
    expect(onOpen).toHaveBeenCalledWith('local:dev', expect.anything());

    fireEvent.click(pills[1]!);
    expect(screen.getByTestId('teammates-wall-folder-panel').textContent).toContain(
      'bots.wall.folderEmpty',
    );

    fireEvent.click(pills[1]!);
    expect(screen.queryByTestId('teammates-wall-folder-panel')).toBeNull();
  });

  it('filters from top strip and footer and expands/collapses recent feed', () => {
    const items = [
      makeWallItem({ key: 'local:pin', name: 'PinnedBot', pinned: true, status: 'done', activityAt: 999 }),
      makeWallItem({ key: 'local:wait', name: 'WaitBot', status: 'awaiting', subtitle: 'Check diff', activityAt: 900 }),
      makeWallItem({ key: 'local:work', name: 'WorkBot', status: 'running', activityAt: 850 }),
      ...Array.from({ length: 8 }, (_, idx) =>
        makeWallItem({
          key: `local:r${idx}`,
          name: `Recent${idx}`,
          status: 'idle',
          activityAt: 700 - idx,
        }),
      ),
    ];

    renderWall(items);

    expect(screen.getAllByTestId('teammates-wall-recent-row')).toHaveLength(8);
    const expandBtn = screen.getByTestId('teammates-wall-expand-all');
    expect(expandBtn.textContent).toContain('bots.wall.expandAll');

    fireEvent.click(expandBtn);
    expect(screen.getAllByTestId('teammates-wall-recent-row')).toHaveLength(10);
    expect(expandBtn.textContent).toBe('bots.wall.collapseAll');

    fireEvent.click(expandBtn);
    expect(screen.getAllByTestId('teammates-wall-recent-row')).toHaveLength(8);

    fireEvent.click(screen.getByTestId('teammates-wall-footer-awaiting'));
    const awaitingRows = screen.getAllByTestId('teammates-wall-recent-row');
    expect(awaitingRows).toHaveLength(1);
    expect(awaitingRows[0]?.textContent).toContain('WaitBot');
    expect(awaitingRows[0]?.textContent).toContain('Check diff');

    fireEvent.click(screen.getByTestId('teammates-wall-footer-working'));
    const workingRows = screen.getAllByTestId('teammates-wall-recent-row');
    expect(workingRows).toHaveLength(1);
    expect(workingRows[0]?.textContent).toContain('WorkBot');

    fireEvent.click(screen.getByTestId('teammates-wall-footer-done'));
    expect(screen.getAllByTestId('teammates-wall-recent-row')).toHaveLength(items.length);

    const filterBar = screen.getByTestId('teammates-wall-filter-bar');
    fireEvent.click(within(filterBar).getByText('bots.wall.overview'));
    expect(screen.getByTestId('teammates-wall-grid')).toBeTruthy();
  });

  it('supports context menu and middle-click new window', () => {
    const items = [
      makeWallItem({ key: 'local:ctx', name: 'CtxBot', pinned: true }),
    ];

    const { onContextMenu, onAuxOpen, onSmartOrganize } = renderWall(items);

    const tile = screen.getByTestId('teammates-wall-tile');
    fireEvent.contextMenu(tile, { clientX: 42, clientY: 84 });
    expect(onContextMenu).toHaveBeenCalledWith('local:ctx', tile, 42, 84);

    tile.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    expect(onAuxOpen).toHaveBeenCalledWith('local:ctx', expect.anything());

    fireEvent.click(screen.getByTestId('teammates-wall-organize-btn'));
    expect(onSmartOrganize).toHaveBeenCalledTimes(1);
  });
});
