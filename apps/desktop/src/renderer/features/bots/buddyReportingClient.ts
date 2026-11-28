import type { BuddyReportingRequest, BuddyReportingSnapshot } from '@cindy/maker-shared/buddy-reporting';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

/** No optimistic writes: a preview or a failed cloud commit must never look saved. */
export async function getBuddyReportingSnapshot(): Promise<BuddyReportingSnapshot> {
  const owner = getDataOwnerGeneration();
  const result = await window.electronAPI.localDb.bots.reporting.get();
  if (!isDataOwnerGenerationCurrent(owner) || result.ownerId !== owner.dataOwnerId) throw new Error('Account changed');
  return result;
}
export async function applyBuddyReportingSnapshot(snapshot: BuddyReportingSnapshot, request: BuddyReportingRequest): Promise<BuddyReportingSnapshot> {
  const owner = getDataOwnerGeneration();
  if (snapshot.ownerId !== owner.dataOwnerId) throw new Error('Account changed');
  const result = await window.electronAPI.localDb.bots.reporting.apply({ ownerId: snapshot.ownerId, ownerGeneration: snapshot.ownerGeneration, request });
  if (!isDataOwnerGenerationCurrent(owner) || result.ownerId !== owner.dataOwnerId) throw new Error('Account changed');
  return result;
}
