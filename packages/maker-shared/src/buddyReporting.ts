/** Account-wide reporting relationships. Pure data: never an authorization or execution graph. */
export const BUDDY_REPORTING_PREFERENCE_KEY = 'companion.reporting.v1';
export interface BuddyReportingLink { reportsTo: string | null; order: number }
export interface BuddyReportingState {
  version: 1;
  revision: string;
  links: Record<string, BuddyReportingLink>;
  /** Only the immediately preceding explicit migration can be undone. */
  migration?: { id: string; previous: Record<string, BuddyReportingLink> };
}
export interface BuddyReportingMember { id: string; name: string }
export interface BuddyReportingSnapshot { ownerId: string; ownerGeneration: number; state: BuddyReportingState; members: BuddyReportingMember[] }
export interface BuddyReportingChange extends BuddyReportingLink { id: string }
export interface BuddyReportingRequest {
  expectedRevision: string;
  dryRun: boolean;
  changes: BuddyReportingChange[];
  migrationId?: string;
  rollbackMigrationId?: string;
}
export class BuddyReportingError extends Error {
  constructor(readonly code: 'INVALID_PARAMS' | 'PRECONDITION_FAILED', message: string) {
    super(message); this.name = 'BuddyReportingError';
  }
}
const invalid = (): never => { throw new BuddyReportingError('INVALID_PARAMS', 'Invalid reporting hierarchy'); };
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
/** Authoritative cloud actor identity, or explicitly device-scoped legacy identity. Never a display name. */
export function buddyReportingId(ownerId: string, identity: { actorId: string } | { botId: string; originDeviceId: string }): string {
  if (!ownerId.trim()) return invalid();
  if ('actorId' in identity) {
    if (!identity.actorId.trim()) return invalid();
    return `actor:${encodeURIComponent(ownerId)}:${encodeURIComponent(identity.actorId)}`;
  }
  if (!identity.botId.trim() || !identity.originDeviceId.trim()) return invalid();
  return `legacy:${encodeURIComponent(ownerId)}:${encodeURIComponent(identity.originDeviceId)}:${encodeURIComponent(identity.botId)}`;
}
function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 1024 && /^(actor:[^:]+:[^:]+|legacy:[^:]+:[^:]+:[^:]+)$/.test(id);
}
export function emptyBuddyReporting(): BuddyReportingState { return { version: 1, revision: '', links: {} }; }
function parseLinks(raw: unknown): Record<string, BuddyReportingLink> {
  if (!record(raw) || Object.keys(raw).length > 10000) return invalid();
  const links: Record<string, BuddyReportingLink> = {};
  for (const [id, link] of Object.entries(raw)) {
    if (!validId(id) || !record(link) || !(link.reportsTo === null || validId(link.reportsTo)) ||
      typeof link.order !== 'number' || !Number.isFinite(link.order)) return invalid();
    links[id] = { reportsTo: link.reportsTo, order: link.order };
  }
  // Iterative traversal: corrupt or very deep input must not overflow the stack.
  const done = new Set<string>();
  for (const id of Object.keys(links)) {
    const path = new Set<string>();
    let cursor: string | null = id;
    while (cursor !== null && links[cursor] && !done.has(cursor)) {
      if (path.has(cursor)) return invalid();
      path.add(cursor); cursor = links[cursor].reportsTo;
    }
    for (const visited of path) done.add(visited);
  }
  return links;
}
/** Strict parsing preserves damaged/unknown versions rather than overwriting them with empty data. */
export function parseBuddyReporting(raw: unknown): BuddyReportingState {
  if (!record(raw) || raw.version !== 1 || typeof raw.revision !== 'string' || raw.revision.length > 128) return invalid();
  const state: BuddyReportingState = { version: 1, revision: raw.revision, links: parseLinks(raw.links) };
  if (raw.migration !== undefined) {
    if (!record(raw.migration) || typeof raw.migration.id !== 'string' || !raw.migration.id || raw.migration.id.length > 128) return invalid();
    state.migration = { id: raw.migration.id, previous: parseLinks(raw.migration.previous) };
  }
  return state;
}
export function parseBuddyReportingRequest(raw: unknown): BuddyReportingRequest {
  if (!record(raw) || typeof raw.expectedRevision !== 'string' || raw.expectedRevision.length > 128 ||
    typeof raw.dryRun !== 'boolean' || !Array.isArray(raw.changes) || raw.changes.length > 10000) return invalid();
  const seen = new Set<string>();
  const changes = raw.changes.map((change): BuddyReportingChange => {
    if (!record(change) || !validId(change.id) || seen.has(change.id) ||
      !(change.reportsTo === null || validId(change.reportsTo)) || typeof change.order !== 'number' || !Number.isFinite(change.order)) return invalid();
    seen.add(change.id);
    return { id: change.id, reportsTo: change.reportsTo, order: change.order };
  });
  for (const key of ['migrationId', 'rollbackMigrationId']) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'string' || !raw[key] || raw[key].length > 128)) return invalid();
  }
  if (raw.rollbackMigrationId && (changes.length || raw.migrationId)) return invalid();
  return { expectedRevision: raw.expectedRevision, dryRun: raw.dryRun, changes,
    ...(raw.migrationId ? { migrationId: raw.migrationId as string } : {}),
    ...(raw.rollbackMigrationId ? { rollbackMigrationId: raw.rollbackMigrationId as string } : {}) };
}
/** One transaction, one revision. Concurrent edits fail as a unit, including disjoint edits forming a cycle. */
export function applyBuddyReporting(
  currentRaw: BuddyReportingState, requestRaw: BuddyReportingRequest,
  availableIds: ReadonlySet<string>, revision: string,
): BuddyReportingState {
  const current = parseBuddyReporting(currentRaw);
  const request = parseBuddyReportingRequest(requestRaw);
  if (request.expectedRevision !== current.revision) throw new BuddyReportingError('PRECONDITION_FAILED', 'Reporting hierarchy changed; preview again');
  if (request.rollbackMigrationId) {
    if (current.migration?.id !== request.rollbackMigrationId) throw new BuddyReportingError('PRECONDITION_FAILED', 'Migration can no longer be undone');
    return { version: 1, revision, links: current.migration.previous };
  }
  const links = { ...current.links };
  for (const change of request.changes) {
    if (!availableIds.has(change.id) || (change.reportsTo !== null && !availableIds.has(change.reportsTo))) return invalid();
    links[change.id] = { reportsTo: change.reportsTo, order: change.order };
  }
  return parseBuddyReporting({ version: 1, revision, links,
    // Any later edit invalidates migration undo; it must never erase subsequent work.
    ...(request.migrationId ? { migration: { id: request.migrationId, previous: current.links } } : {}) });
}
/** Missing managers become visible roots only in the projection; stored links survive incomplete rosters. */
export function projectBuddyReporting(state: BuddyReportingState, ids: readonly string[]): Array<{ id: string; depth: number; orphan: boolean }> {
  // Never silently omit an entire cyclic component supplied by a corrupt caller.
  state = parseBuddyReporting(state);
  const present = new Set(ids);
  const children = new Map<string | null, string[]>();
  for (const id of present) {
    const parent = state.links[id]?.reportsTo ?? null;
    const key = parent !== null && present.has(parent) ? parent : null;
    const siblings = children.get(key) ?? []; siblings.push(id); children.set(key, siblings);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => (state.links[a]?.order ?? 0) - (state.links[b]?.order ?? 0) || a.localeCompare(b));
  const result: Array<{ id: string; depth: number; orphan: boolean }> = [];
  const stack = [...(children.get(null) ?? [])].reverse().map(id => ({ id, depth: 0 }));
  const visited = new Set<string>();
  while (stack.length) {
    const item = stack.pop()!;
    if (visited.has(item.id)) continue;
    visited.add(item.id);
    const parent = state.links[item.id]?.reportsTo;
    result.push({ ...item, orphan: Boolean(parent && !present.has(parent)) });
    for (const child of [...(children.get(item.id) ?? [])].reverse()) stack.push({ id: child, depth: item.depth + 1 });
  }
  return result;
}
