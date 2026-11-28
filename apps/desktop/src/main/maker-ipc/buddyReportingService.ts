import { randomUUID } from 'node:crypto';
import {
  applyBuddyReporting, emptyBuddyReporting, parseBuddyReporting, parseBuddyReportingRequest,
  type BuddyReportingState, type BuddyReportingRequest, type BuddyReportingMember, type BuddyReportingSnapshot,
} from '@cindy/maker-shared/buddy-reporting';

export type { BuddyReportingMember, BuddyReportingSnapshot } from '@cindy/maker-shared/buddy-reporting';
/** Ports bind every asynchronous operation to the captured owner, not whichever account is active later. */
export interface BuddyReportingPorts {
  ownerId: string;
  ownerGeneration: number;
  assertCurrent(): void;
  members(): Promise<BuddyReportingMember[]>;
  read(): Promise<BuddyReportingState>;
  update(transform: (current: BuddyReportingState) => BuddyReportingState): Promise<BuddyReportingState>;
}
/** Shared UI/tool transaction entry. Preview never calls update; all validation repeats inside CAS. */
export function createBuddyReportingService(ports: BuddyReportingPorts) {
  return {
    async get(): Promise<BuddyReportingSnapshot> {
      ports.assertCurrent();
      const [state, members] = await Promise.all([ports.read(), ports.members()]);
      ports.assertCurrent();
      return { ownerId: ports.ownerId, ownerGeneration: ports.ownerGeneration, state: parseBuddyReporting(state), members };
    },
    async apply(raw: BuddyReportingRequest): Promise<BuddyReportingSnapshot> {
      const request = parseBuddyReportingRequest(raw);
      ports.assertCurrent();
      const members = await ports.members();
      ports.assertCurrent();
      const ids = new Set(members.map(member => member.id));
      const revision = randomUUID();
      const transform = (current: BuddyReportingState) => {
        ports.assertCurrent();
        return applyBuddyReporting(current, request, ids, revision);
      };
      const state = request.dryRun ? transform(await ports.read()) : await ports.update(transform);
      ports.assertCurrent();
      return { ownerId: ports.ownerId, ownerGeneration: ports.ownerGeneration, state, members };
    },
  };
}
export { emptyBuddyReporting };
