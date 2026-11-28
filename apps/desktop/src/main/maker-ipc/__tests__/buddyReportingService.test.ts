import { describe, expect, it } from 'vitest';
import { createBuddyReportingService } from '../buddyReportingService';
import { buddyReportingId, emptyBuddyReporting } from '@cindy/maker-shared/buddy-reporting';

// Unit: production transaction entry; reporting-hierarchy conflict/undo/account contract.
// Old folder tests do not exercise these independent revisions. Minimal inputs: two
// actors, an outdated preview, or an account switch while awaiting members.
// Standalone Vitest duration: 1.97s (3 cases).
const a = buddyReportingId('owner', { actorId: 'a' });
const b = buddyReportingId('owner', { actorId: 'b' });
function fixture() {
  let state = emptyBuddyReporting();
  let current = true;
  let writes = 0;
  const service = createBuddyReportingService({
    ownerId: 'owner', ownerGeneration: 1,
    assertCurrent() { if (!current) throw new Error('Account changed'); },
    async members() { return [{ id: a, name: 'A' }, { id: b, name: 'B' }]; },
    async read() { return state; },
    async update(transform) { state = transform(state); writes++; return state; },
  });
  return { service, state: () => state, writes: () => writes, switchOwner: () => { current = false; } };
}
describe('reporting transactions', () => {
  it('previews without persistence, commits, and undoes with a new revision', async () => {
    const f = fixture();
    const request = { expectedRevision: '', dryRun: true, migrationId: 'import', changes: [{ id: b, reportsTo: a, order: 0 }] };
    expect((await f.service.apply(request)).state.links[b].reportsTo).toBe(a);
    expect(f.writes()).toBe(0);
    const saved = await f.service.apply({ ...request, dryRun: false });
    const undone = await f.service.apply({ expectedRevision: saved.state.revision, dryRun: false, changes: [], rollbackMigrationId: 'import' });
    expect(undone.state.links).toEqual({});
    expect(undone.state.revision).not.toBe(saved.state.revision);
  });
  it('rejects stale revisions and cycles without partial writes', async () => {
    const f = fixture();
    await f.service.apply({ expectedRevision: '', dryRun: false, changes: [{ id: b, reportsTo: a, order: 0 }] });
    await expect(f.service.apply({ expectedRevision: '', dryRun: false, changes: [] })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(f.service.apply({ expectedRevision: f.state().revision, dryRun: false, changes: [{ id: a, reportsTo: b, order: 0 }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(f.writes()).toBe(1);
    expect(f.state().links[a]).toBeUndefined();
  });
  it('rejects an owner switch while the roster promise is pending', async () => {
    const f = fixture();
    const pending = f.service.apply({ expectedRevision: '', dryRun: false, changes: [] });
    f.switchOwner();
    await expect(pending).rejects.toThrow('Account changed');
    expect(f.writes()).toBe(0);
  });
});
