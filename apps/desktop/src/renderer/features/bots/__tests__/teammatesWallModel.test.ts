import { describe, expect, it } from 'vitest';

import {
  assignItemsToFolder,
  botHierarchyItemKey,
  createBotFolder,
  createEmptyBotHierarchyConfig,
  groupHierarchyItemKey,
} from '../../../../shared/botHierarchy';
import {
  buildTeammatesWallProjection,
  isWallItemAwaiting,
  isWallItemDone,
  isWallItemWorking,
  type TeammateWallItem,
} from '../teammatesWallModel';

function makeItem(overrides: Partial<TeammateWallItem> & { key: string }): TeammateWallItem {
  const kind = overrides.kind ?? 'bot';
  const botId = overrides.botId ?? (kind === 'group' ? undefined : overrides.key);
  const itemKey =
    overrides.itemKey
    ?? (kind === 'group'
      ? groupHierarchyItemKey(overrides.key)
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
    activityAt: overrides.activityAt ?? 0,
    timestamp: overrides.timestamp ?? '',
    subtitle: overrides.subtitle ?? '',
    selected: overrides.selected ?? false,
    online: overrides.online ?? true,
  };
}

describe('teammatesWallModel predicates', () => {
  it('classifies awaiting, working, and done items consistently', () => {
    expect(isWallItemAwaiting(makeItem({ key: 'a', status: 'awaiting' }))).toBe(true);
    expect(isWallItemAwaiting(makeItem({ key: 'b', status: 'error' }))).toBe(true);
    expect(isWallItemAwaiting(makeItem({ key: 'c', awaitingCount: 2 }))).toBe(true);
    expect(isWallItemAwaiting(makeItem({ key: 'd', mentioned: true }))).toBe(true);
    expect(isWallItemAwaiting(makeItem({ key: 'e', status: 'running' }))).toBe(false);

    expect(isWallItemWorking(makeItem({ key: 'f', status: 'running' }))).toBe(true);
    expect(isWallItemWorking(makeItem({ key: 'g', typing: true }))).toBe(true);
    expect(isWallItemWorking(makeItem({ key: 'h', status: 'done' }))).toBe(false);

    expect(isWallItemDone(makeItem({ key: 'i', status: 'done' }))).toBe(true);
    expect(isWallItemDone(makeItem({ key: 'j', status: 'unread' }))).toBe(true);
    expect(isWallItemDone(makeItem({ key: 'k', unreadCount: 1 }))).toBe(true);
    expect(isWallItemDone(makeItem({ key: 'l', status: 'done', awaitingCount: 1 }))).toBe(false);
    expect(isWallItemDone(makeItem({ key: 'm', status: 'unread', typing: true }))).toBe(false);
  });
});

describe('buildTeammatesWallProjection', () => {
  it('computes summary counts and keeps pinned order without fallback', () => {
    const items = [
      makeItem({ key: 'pin-second', pinned: true, status: 'done', activityAt: 500 }),
      makeItem({ key: 'await-1', status: 'awaiting', activityAt: 100 }),
      makeItem({ key: 'pin-first', pinned: true, status: 'running', activityAt: 200 }),
      makeItem({ key: 'unread-1', status: 'unread', unreadCount: 3, activityAt: 300 }),
      makeItem({ key: 'idle-1', status: 'idle', activityAt: 400 }),
      makeItem({ key: 'dual-1', status: 'running', mentioned: true, unreadCount: 2, activityAt: 150 }),
    ];

    const projection = buildTeammatesWallProjection(items, createEmptyBotHierarchyConfig());

    expect(projection.wallUsesFallback).toBe(false);
    expect(projection.wallItems.map((item) => item.key)).toEqual(['pin-second', 'pin-first']);
    expect(projection.counts).toEqual({
      total: 6,
      awaiting: 2,
      working: 2,
      done: 2,
    });
    expect(projection.recentItems.map((item) => item.key)).toEqual([
      'idle-1',
      'unread-1',
      'dual-1',
      'await-1',
    ]);
  });

  it('falls back to top activityAt items when nothing is pinned', () => {
    const items = Array.from({ length: 10 }, (_, idx) =>
      makeItem({ key: `bot-${idx}`, activityAt: idx * 10 }),
    );

    const defaultProjection = buildTeammatesWallProjection(items, createEmptyBotHierarchyConfig());
    expect(defaultProjection.wallUsesFallback).toBe(true);
    expect(defaultProjection.wallItems.map((item) => item.key)).toEqual([
      'bot-9',
      'bot-8',
      'bot-7',
      'bot-6',
      'bot-5',
      'bot-4',
      'bot-3',
      'bot-2',
    ]);
    expect(defaultProjection.recentItems.map((item) => item.key)).toEqual(['bot-1', 'bot-0']);

    const limitedProjection = buildTeammatesWallProjection(items, createEmptyBotHierarchyConfig(), {
      fallbackWallLimit: 3,
    });
    expect(limitedProjection.wallItems.map((item) => item.key)).toEqual(['bot-9', 'bot-8', 'bot-7']);
    expect(limitedProjection.recentItems).toHaveLength(7);
  });

  it('prioritizes selected awaiting items, then awaiting ahead of error, then activityAt desc', () => {
    const items = [
      makeItem({ key: 'err-new', status: 'error', activityAt: 900 }),
      makeItem({ key: 'await-old', status: 'awaiting', activityAt: 100 }),
      makeItem({ key: 'await-new', status: 'awaiting', activityAt: 800 }),
      makeItem({ key: 'err-selected', status: 'error', selected: true, activityAt: 50 }),
      makeItem({ key: 'await-selected', status: 'awaiting', selected: true, activityAt: 40 }),
      makeItem({ key: 'mention-only', status: 'idle', mentioned: true, activityAt: 999 }),
      makeItem({ key: 'working-fast', status: 'running', activityAt: 1000 }),
      makeItem({ key: 'typing-only', status: 'idle', typing: true, activityAt: 1200 }),
    ];

    const projection = buildTeammatesWallProjection(items, createEmptyBotHierarchyConfig());
    expect(projection.awaitingItems.map((item) => item.key)).toEqual([
      'await-selected',
      'err-selected',
      'await-new',
      'await-old',
      'err-new',
      'mention-only',
    ]);
    expect(projection.workingItems.map((item) => item.key)).toEqual([
      'typing-only',
      'working-fast',
    ]);
  });

  it('aggregates nested folder descendants into root folder cards and keeps empty roots visible', () => {
    let config = createEmptyBotHierarchyConfig(1);
    const rootA = createBotFolder(config, { id: 'root-a', name: 'Product', order: 0, now: 2 });
    config = rootA.config;
    const childA = createBotFolder(config, { id: 'child-a', name: 'Design', parentId: 'root-a', order: 0, now: 3 });
    config = childA.config;
    const grandChildA = createBotFolder(config, { id: 'grand-a', name: 'Research', parentId: 'child-a', order: 0, now: 4 });
    config = grandChildA.config;
    const emptyRoot = createBotFolder(config, { id: 'root-empty', name: 'Archive', order: 1, now: 5 });
    config = emptyRoot.config;

    config = assignItemsToFolder(config, [botHierarchyItemKey('local-bot')], 'root-a', { now: 10 });
    config = assignItemsToFolder(config, [groupHierarchyItemKey('grp-1')], 'child-a', { now: 11 });
    config = assignItemsToFolder(config, [botHierarchyItemKey('remote-bot', 'mac-2')], 'grand-a', { now: 12 });
    config = assignItemsToFolder(config, [botHierarchyItemKey('self-bot', 'self-dev')], 'child-a', { now: 20 });
    config = assignItemsToFolder(config, [botHierarchyItemKey('self-bot')], 'root-empty', { now: 15 });

    const items = [
      makeItem({ key: 'local-bot', botId: 'local-bot', status: 'done', activityAt: 500 }),
      makeItem({ key: 'local-bot', botId: 'local-bot', status: 'done', activityAt: 400 }),
      makeItem({ key: 'grp-1', kind: 'group', status: 'running', activityAt: 300 }),
      makeItem({ key: 'remote-bot', botId: 'remote-bot', deviceId: 'mac-2', status: 'awaiting', activityAt: 100 }),
      makeItem({ key: 'self-bot', botId: 'self-bot', status: 'idle', activityAt: 600 }),
      makeItem({ key: 'ungrouped', botId: 'ungrouped', status: 'error', activityAt: 900 }),
    ];

    const projection = buildTeammatesWallProjection(items, config, {
      localDeviceId: 'self-dev',
    });

    expect(projection.folderCards).toHaveLength(2);

    const [productCard, archiveCard] = projection.folderCards;
    expect(productCard.folderId).toBe('root-a');
    expect(productCard.name).toBe('Product');
    expect(productCard.totalCount).toBe(4);
    expect(productCard.awaitingCount).toBe(1);
    expect(productCard.workingCount).toBe(1);
    expect(productCard.aggregatedStatus).toBe('awaiting');
    expect(productCard.items.map((item) => item.key)).toEqual([
      'remote-bot',
      'grp-1',
      'self-bot',
      'local-bot',
    ]);
    expect(productCard.previewItems.map((item) => item.key)).toEqual(['remote-bot', 'grp-1']);

    expect(archiveCard.folderId).toBe('root-empty');
    expect(archiveCard.name).toBe('Archive');
    expect(archiveCard.totalCount).toBe(0);
    expect(archiveCard.awaitingCount).toBe(0);
    expect(archiveCard.workingCount).toBe(0);
    expect(archiveCard.aggregatedStatus).toBe('idle');
    expect(archiveCard.previewItems).toEqual([]);
    expect(archiveCard.items).toEqual([]);
  });

  it('prefers newer canonical assignment over older self-remote key for local bots', () => {
    let config = createEmptyBotHierarchyConfig(1);
    config = createBotFolder(config, { id: 'f-old', name: 'Old', order: 0, now: 2 }).config;
    config = createBotFolder(config, { id: 'f-new', name: 'New', order: 1, now: 3 }).config;

    config = assignItemsToFolder(config, [botHierarchyItemKey('self-bot', 'self-dev')], 'f-old', { now: 10 });
    config = assignItemsToFolder(config, [botHierarchyItemKey('self-bot')], 'f-new', { now: 20 });

    const projection = buildTeammatesWallProjection(
      [makeItem({ key: 'self-bot', botId: 'self-bot', status: 'idle', activityAt: 1 })],
      config,
      { localDeviceId: 'self-dev' },
    );

    expect(projection.folderCards[0].totalCount).toBe(0);
    expect(projection.folderCards[1].totalCount).toBe(1);
  });

  it('returns the right filteredItems slice for all four filter modes', () => {
    const items = [
      makeItem({ key: 'pinned-bot', pinned: true, status: 'idle', activityAt: 500 }),
      makeItem({ key: 'await-bot', status: 'awaiting', activityAt: 100 }),
      makeItem({ key: 'work-bot', status: 'running', activityAt: 300 }),
      makeItem({ key: 'idle-bot', status: 'idle', activityAt: 200 }),
    ];
    const config = createEmptyBotHierarchyConfig();

    expect(
      buildTeammatesWallProjection(items, config, { filter: 'all' }).filteredItems.map((i) => i.key),
    ).toEqual(['work-bot', 'idle-bot', 'await-bot']);

    expect(
      buildTeammatesWallProjection(items, config, { filter: 'awaiting' }).filteredItems.map((i) => i.key),
    ).toEqual(['await-bot']);

    expect(
      buildTeammatesWallProjection(items, config, { filter: 'working' }).filteredItems.map((i) => i.key),
    ).toEqual(['work-bot']);

    expect(
      buildTeammatesWallProjection(items, config, { filter: 'bots' }).filteredItems.map((i) => i.key),
    ).toEqual(['pinned-bot', 'work-bot', 'idle-bot', 'await-bot']);
  });
});
