import { BrowserWindow, ipcMain } from 'electron';
import { ne } from 'drizzle-orm';
import {
  BUDDY_REPORTING_PREFERENCE_KEY, BuddyReportingError, buddyReportingId,
  emptyBuddyReporting, parseBuddyReporting, type BuddyReportingState, type BuddyReportingRequest,
} from '@cindy/maker-shared/buddy-reporting';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getDeviceId } from '../authManager.js';
import { companionHomes, inactiveCompanionCopyIds } from '../companion-cloud/homes.js';
import { readAccountPreference, updateAccountPreference } from '../device-link/relayAccountPreferences.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createBuddyReportingService, type BuddyReportingMember } from './buddyReportingService.js';

const log = createLogger('buddy-reporting');
export const BUDDY_REPORTING_CHANGED = 'local-db:bots:reporting:changed';
/** Local-mode data only. Cloud accounts use the independent account preference as the CAS authority. */
function service() {
  const scope = activeOwnerScopeKey();
  const session = getActiveAppSession();
  const ownerId = session.dataOwnerId;
  if (!ownerId || isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Account unavailable');
  const assertCurrent = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) throwIpcError('PRECONDITION_FAILED', 'Account changed');
  };
  const filePath = ownerScopedUserDataPath('buddy-reporting.v1.json');
  const file = createOverrideSettingsFile<BuddyReportingState>({
    filePath: () => filePath, defaults: emptyBuddyReporting, normalize: parseBuddyReporting,
    mergeOverrides: ({ next }) => ({ ...next }), scopeKey: activeOwnerScopeKey,
    log, label: 'buddy-reporting', maxBytes: 2 * 1024 * 1024,
    preserveUnreadableFile: true, logLoadedValue: false, logReadErrorDetails: false,
  });
  return createBuddyReportingService({
    ownerId, ownerGeneration: session.generation, assertCurrent,
    async members() {
      const cloud = companionHomes.snapshot();
      const inactive = new Set(inactiveCompanionCopyIds(cloud));
      const originDeviceId = cloud.selfDeviceId || getDeviceId();
      const rows = await getDbClient().drizzle.select({ id: botProfiles.id, name: botProfiles.displayName }).from(botProfiles).where(ne(botProfiles.status, 'archived'));
      assertCurrent();
      const members = new Map<string, BuddyReportingMember>();
      for (const row of rows) if (!inactive.has(row.id)) {
        const actors = cloud.actors.filter(actor => actor.externalId === row.id);
        if (actors.length > 1) throw new BuddyReportingError('PRECONDITION_FAILED', 'Ambiguous companion identity');
        const actor = actors[0];
        if (actor && actor.homeDeviceId === originDeviceId) continue;
        if (actor) throw new BuddyReportingError('PRECONDITION_FAILED', 'Local companion identity requires explicit mapping');
        if (!originDeviceId) throw new BuddyReportingError('PRECONDITION_FAILED', 'Origin device identity unavailable');
        const id = buddyReportingId(ownerId, { botId: row.id, originDeviceId });
        members.set(id, { id, name: row.name });
      }
      for (const actor of cloud.actors) {
        const id = buddyReportingId(ownerId, { actorId: actor.id }); members.set(id, { id, name: actor.name });
      }
      return [...members.values()];
    },
    async read() {
      if (session.mode !== 'cloud') return file.readStrict();
      const { value } = await readAccountPreference(BUDDY_REPORTING_PREFERENCE_KEY, assertCurrent);
      assertCurrent();
      return value == null ? emptyBuddyReporting() : parseBuddyReporting(value);
    },
    async update(transform) {
      if (session.mode !== 'cloud') return file.updateAtomic(({ value }) => {
        assertCurrent();
        const next = transform(value);
        // updateAtomic merges patches: explicitly clear undo metadata after ordinary edits.
        return { ...next, migration: next.migration };
      }, { preserveDefaults: true });
      let committed: BuddyReportingState | undefined;
      await updateAccountPreference(BUDDY_REPORTING_PREFERENCE_KEY, raw => {
        assertCurrent();
        committed = transform(raw == null ? emptyBuddyReporting() : parseBuddyReporting(raw));
        return committed;
      }, assertCurrent);
      assertCurrent();
      if (!committed) throwIpcError('PRECONDITION_FAILED', 'Reporting update not confirmed');
      const confirmed = await readAccountPreference(BUDDY_REPORTING_PREFERENCE_KEY, assertCurrent);
      assertCurrent();
      const state = parseBuddyReporting(confirmed.value);
      if (state.revision !== committed.revision) throw new BuddyReportingError('PRECONDITION_FAILED', 'Reporting changed after commit; reload before retrying');
      return state;
    },
  });
}
export async function getBuddyReporting() { return service().get(); }
export async function applyMainBuddyReporting(request: BuddyReportingRequest) {
  const result = await service().apply(request);
  if (!request.dryRun) notifyBuddyReportingChanged(BUDDY_REPORTING_PREFERENCE_KEY);
  return result;
}
/** Invalidation only: no per-event network request or background polling. */
export function notifyBuddyReportingChanged(key?: string) {
  if (key !== undefined && key !== BUDDY_REPORTING_PREFERENCE_KEY) return;
  const ownerId = getActiveAppSession().dataOwnerId;
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(BUDDY_REPORTING_CHANGED, { ownerId });
  }
}
export function registerBuddyReportingIpc() {
  const wrap = async (event: Electron.IpcMainInvokeEvent, operation: () => Promise<unknown>) => {
    assertTrustedAppRendererEvent(event);
    try { return await operation(); }
    catch (error) {
      if (error instanceof BuddyReportingError) throwIpcError(error.code, error.message);
      log.warn('Reporting operation failed');
      throwIpcError('PRECONDITION_FAILED', 'Reporting data could not be confirmed');
    }
  };
  ipcMain.handle('local-db:bots:reporting:get', event => wrap(event, getBuddyReporting));
  ipcMain.handle('local-db:bots:reporting:apply', (event, body: { ownerId?: unknown; ownerGeneration?: unknown; request?: BuddyReportingRequest }) => wrap(event, async () => {
    if (!body || body.ownerId !== getActiveAppSession().dataOwnerId || body.ownerGeneration !== getActiveAppSession().generation || !body.request) throwIpcError('PRECONDITION_FAILED', 'Account changed');
    return applyMainBuddyReporting(body.request);
  }));
}
