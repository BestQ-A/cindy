/**
 * Tailscale Direct Mesh HTTP Server & Peer Discovery Client for cross-computer
 * Task Flow and Goal Board sync.
 *
 * Security invariants:
 * - Production listener ALWAYS binds strictly to `topology.self.ip` which must
 *   satisfy `isTailscaleIpv4(ip)` (`100.64.0.0/10`) — NEVER `0.0.0.0`.
 * - Active cloud Cindy account required: rejects signed-out, `'local'`, and
 *   `LOCAL_DATA_OWNER_ID` (`'local-v1'`); skips binding & closes server/timers
 *   whenever no cloud owner is active.
 * - Peer IP must be in `100.64.0.0/10` (or `127.0.0.1` strictly when
 *   `allowLoopbackForTests === true`), present in the local Tailnet topology
 *   (with 1/5s throttled refresh), AND belong to the same Tailscale user
 *   (`topology.self.userId !== null && peer.userId === topology.self.userId`)
 *   whenever `!allowLoopbackForTests`.
 * - Discovery (`GET /v1/health`) NEVER broadcasts a static bearer tag: clients
 *   send only a fresh random challenge nonce; servers prove account identity
 *   with a domain-separated HMAC (`health-response`) and issue a peer-bound
 *   server challenge.
 * - Authenticated requests require either a per-account secret (`getMeshSecret`)
 *   or a device-link-verified peer device allowlist (`getVerifiedPeerDeviceIds`),
 *   plus a directional HMAC-SHA256 bound to `(ownerId, senderDeviceId,
 *   targetDeviceId, method, path, timestamp, single-use nonce, serverChallenge,
 *   bodySha256)` so probed peers cannot harvest or reflect credentials.
 * - Owner/session scope is re-verified after every `await` in inbound and
 *   outbound handlers so account switches or sign-out never cross-contaminate.
 * - Outbound requests use Node `http.request` directly (`agent: false`) to avoid
 *   Electron/system proxy interference on private Tailnet CGNAT addresses.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import { promisify } from 'node:util';

import {
  normalizeGoalRecord,
  type GoalBoardConfigV1,
  type GoalItemTransitionInput,
  type GoalRecord,
} from '../../shared/goalBoard.js';
import type { TaskFlowSnapshot } from '../../shared/taskFlowGraph.js';
import { LOCAL_DATA_OWNER_ID } from '../appSessionState.js';
import type { TaskFlowSnapshotRequest } from '../localDb/ipc/taskFlow.js';
import { createLogger } from '../logger.js';
import type {
  GoalBoardSnapshot,
  GoalBoardTransitionStoreResult,
  GoalUpsertInput,
} from '../maker-ipc/goalBoardStore.js';
import {
  discoverTailscaleTopology,
  isTailscaleIpv4,
  normalizeIpAddress,
  type TailscalePeerInfo,
  type TailscaleTopology,
} from './tailscaleDiscovery.js';
import {
  MAX_TASK_FLOW_WIRE_JSON_BYTES,
  decodeTaskFlowWireSnapshot,
  sanitizeRemoteGoalBoardSnapshot,
} from './wireCodec.js';

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify(gunzipCb);
const log = createLogger('task-flow-mesh:tailscale');

export const DEFAULT_TAILSCALE_MESH_PORT =
  Number(process.env.CINDY_TASK_FLOW_MESH_PORT) || 47831;

export const TAILSCALE_MESH_PROTOCOL_VERSION = 2 as const;
export const TAILSCALE_MESH_CHALLENGE_HEADER = 'x-cindy-challenge' as const;
export const TAILSCALE_MESH_DEVICE_ID_HEADER = 'x-cindy-device-id' as const;
export const TAILSCALE_MESH_TARGET_DEVICE_ID_HEADER = 'x-cindy-target-device-id' as const;
export const TAILSCALE_MESH_TIMESTAMP_HEADER = 'x-cindy-timestamp' as const;
export const TAILSCALE_MESH_NONCE_HEADER = 'x-cindy-nonce' as const;
export const TAILSCALE_MESH_SERVER_CHALLENGE_HEADER = 'x-cindy-server-challenge' as const;
export const TAILSCALE_MESH_AUTH_HEADER = 'x-cindy-auth' as const;

const MAX_POST_BODY_BYTES = 256 * 1024;
const MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;
const TOPOLOGY_REFRESH_THROTTLE_MS = 5_000;
const VERIFIED_PEERS_REFRESH_THROTTLE_MS = 5_000;
const RETRY_LISTEN_INTERVAL_MS = 60_000;
const HEALTH_PROBE_TIMEOUT_MS = 1_500;
const TASK_FLOW_FETCH_TIMEOUT_MS = 5_000;
const GOAL_BOARD_FETCH_TIMEOUT_MS = 4_000;
const WRITE_REMOTE_TIMEOUT_MS = 5_000;
const PEER_CONCURRENCY = 4;
const HEALTHY_PEER_CACHE_TTL_MS = 30_000;
const NEGATIVE_PEER_CACHE_TTL_MS = 120_000;
const SERVER_CHALLENGE_TTL_MS = 120_000;
const CLIENT_CHALLENGE_REUSE_TTL_MS = 90_000;
const MAX_CLOCK_SKEW_MS = 60_000;
const REQUEST_NONCE_TTL_MS = MAX_CLOCK_SKEW_MS * 2;
const MAX_ISSUED_CHALLENGES = 256;
const MAX_SEEN_REQUEST_NONCES = 2048;

const HEX_NONCE_RE = /^[0-9a-f]{32,64}$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

const VALID_TRANSITION_ERROR_CODES = new Set([
  'GOAL_NOT_FOUND',
  'ITEM_NOT_FOUND',
  'WAVE_GATE_BLOCKED',
  'REVIEW_REQUIRED',
  'ORIGIN_DEVICE_OFFLINE',
]);

export function deriveMeshAuthKey(ownerId: string, meshSecret?: string | null): Buffer {
  const secret = typeof meshSecret === 'string' ? meshSecret.trim() : '';
  if (secret) {
    return createHmac('sha256', secret)
      .update(`cindy-task-flow-mesh:v2:secret-key:${ownerId}`)
      .digest();
  }
  return createHash('sha256')
    .update(`cindy-task-flow-mesh:v2:allowlist-key:${ownerId}`)
    .digest();
}

export function computeHealthResponseProof(input: {
  ownerId: string;
  meshSecret?: string | null;
  serverDeviceId: string;
  clientNonce: string;
  serverChallenge: string;
}): string {
  const key = deriveMeshAuthKey(input.ownerId, input.meshSecret);
  const transcript = [
    'cindy-task-flow-mesh:v2:health-response',
    input.ownerId,
    input.serverDeviceId,
    input.clientNonce,
    input.serverChallenge,
  ].join('\n');
  return createHmac('sha256', key).update(transcript).digest('hex');
}

export function computeMeshRequestSignature(input: {
  ownerId: string;
  meshSecret?: string | null;
  senderDeviceId: string;
  targetDeviceId: string;
  method: string;
  path: string;
  timestampMs: number;
  nonce: string;
  serverChallenge: string;
  body?: Buffer | string;
}): string {
  const key = deriveMeshAuthKey(input.ownerId, input.meshSecret);
  const bodyBuf =
    input.body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(input.body)
        ? input.body
        : Buffer.from(input.body, 'utf8');
  const bodyHash = createHash('sha256').update(bodyBuf).digest('hex');
  const transcript = [
    'cindy-task-flow-mesh:v2:request',
    input.ownerId,
    input.senderDeviceId,
    input.targetDeviceId,
    input.method.toUpperCase(),
    input.path,
    String(input.timestampMs),
    input.nonce,
    input.serverChallenge,
    bodyHash,
  ].join('\n');
  return createHmac('sha256', key).update(transcript).digest('hex');
}

export function buildMeshRequestAuthHeaders(input: {
  ownerId: string;
  meshSecret?: string | null;
  senderDeviceId: string;
  targetDeviceId: string;
  method: string;
  path: string;
  timestampMs: number;
  nonce: string;
  serverChallenge: string;
  body?: Buffer | string;
}): Record<string, string> {
  const signature = computeMeshRequestSignature(input);
  return {
    [TAILSCALE_MESH_DEVICE_ID_HEADER]: input.senderDeviceId,
    [TAILSCALE_MESH_TARGET_DEVICE_ID_HEADER]: input.targetDeviceId,
    [TAILSCALE_MESH_TIMESTAMP_HEADER]: String(input.timestampMs),
    [TAILSCALE_MESH_NONCE_HEADER]: input.nonce,
    [TAILSCALE_MESH_SERVER_CHALLENGE_HEADER]: input.serverChallenge,
    [TAILSCALE_MESH_AUTH_HEADER]: signature,
  };
}

export interface DiscoveredTailscalePeer {
  deviceId: string;
  deviceName: string;
  ip: string;
  port: number;
  lastSeenAt: number;
}

export interface TailscaleRemoteTaskFlowResult {
  deviceId: string;
  deviceName: string;
  tailscaleIp: string;
  snapshot: TaskFlowSnapshot;
}

export interface TailscaleRemoteGoalBoardResult {
  deviceId: string;
  deviceName: string;
  tailscaleIp: string;
  config: GoalBoardConfigV1;
}

export interface TailscaleTaskFlowMeshDeps {
  getOwnerId: () => string | null;
  getSelfDeviceId: () => string | null;
  getSelfDeviceName: () => string;
  /**
   * Optional per-account shared secret. When provided, all challenge-response
   * proofs and directional request HMACs are keyed with this secret.
   */
  getMeshSecret?: () => string | null;
  /**
   * Optional device-link-verified peer device allowlist for the active cloud
   * account. At least one of `getMeshSecret` or `getVerifiedPeerDeviceIds` must
   * authorize a peer; requests fail closed when neither is available.
   */
  getVerifiedPeerDeviceIds?: (
    force?: boolean,
  ) => Promise<ReadonlySet<string> | null> | ReadonlySet<string> | null;
  collectLocalTaskFlow: (opts?: TaskFlowSnapshotRequest) => Promise<TaskFlowSnapshot>;
  readLocalGoalBoard: () => Promise<GoalBoardSnapshot>;
  upsertLocalGoal: (
    input: GoalUpsertInput,
  ) => Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }>;
  transitionLocalGoalItem: (
    input: { goalId: string } & GoalItemTransitionInput,
  ) => Promise<GoalBoardTransitionStoreResult>;
  removeLocalGoal: (goalId: string) => Promise<GoalBoardConfigV1>;
  discoverTopology?: (opts?: { force?: boolean }) => Promise<TailscaleTopology>;
  port?: number;
  /** Outbound peer port override (for loopback unit tests with ephemeral ports). */
  peerPort?: number;
  /** Loopback bind override for unit tests ONLY. Never binds to 0.0.0.0. */
  bindHostOverride?: string;
  allowLoopbackForTests?: boolean;
  nowMs?: () => number;
}

export interface TailscaleTaskFlowMesh {
  start(): Promise<boolean>;
  ensureListening(): Promise<boolean>;
  stop(): Promise<void>;
  isListening(): boolean;
  getListeningAddress(): { host: string; port: number } | null;
  getKnownPeers(): DiscoveredTailscalePeer[];
  hasHealthyPeer(deviceId: string): boolean;
  discoverCindyPeers(force?: boolean): Promise<DiscoveredTailscalePeer[]>;
  fetchRemoteTaskFlows(opts?: TaskFlowSnapshotRequest): Promise<TailscaleRemoteTaskFlowResult[]>;
  fetchRemoteGoalBoards(): Promise<TailscaleRemoteGoalBoardResult[]>;
  writeRemoteGoal(
    deviceId: string,
    action: 'upsert',
    payload: GoalUpsertInput,
  ): Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }>;
  writeRemoteGoal(
    deviceId: string,
    action: 'transition',
    payload: { goalId: string } & GoalItemTransitionInput,
  ): Promise<GoalBoardTransitionStoreResult>;
  writeRemoteGoal(
    deviceId: string,
    action: 'remove',
    payload: { goalId: string },
  ): Promise<GoalBoardConfigV1>;
  clearPeerCaches(): void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function makeUnreachableError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'TAILSCALE_PEER_UNREACHABLE' });
}

function generateNonceHex(): string {
  return randomBytes(16).toString('hex');
}

function readSingleHeader(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= items.length) return;
        results[current] = await worker(items[current]!, current);
      }
    }),
  );

  return results;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.length),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function sendJsonMaybeGzip(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): Promise<void> {
  if (res.writableEnded || res.destroyed) return;
  const rawBuf = Buffer.from(JSON.stringify(body), 'utf8');
  const acceptEncoding =
    typeof req.headers['accept-encoding'] === 'string'
      ? req.headers['accept-encoding'].toLowerCase()
      : '';

  if (acceptEncoding.includes('gzip')) {
    const compressed = await gzipAsync(rawBuf);
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Content-Length': String(compressed.length),
      'Cache-Control': 'no-store',
    });
    res.end(compressed);
    return;
  }

  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(rawBuf.length),
    'Cache-Control': 'no-store',
  });
  res.end(rawBuf);
}

type ReadRawBodyResult =
  | { ok: true; rawBody: Buffer }
  | { ok: false; statusCode: 400 | 413; error: 'INVALID_JSON' | 'PAYLOAD_TOO_LARGE' };

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<ReadRawBodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: ReadRawBodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause();
        finish({ ok: false, statusCode: 413, error: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      finish({ ok: true, rawBody: Buffer.concat(chunks, totalBytes) });
    });

    req.on('error', () => {
      finish({ ok: false, statusCode: 400, error: 'INVALID_JSON' });
    });
  });
}

function parseJsonBuffer(rawBody: Buffer): { ok: true; data: unknown } | { ok: false } {
  const raw = rawBody.toString('utf8').trim();
  if (!raw) return { ok: false };
  try {
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

interface HttpJsonResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

function httpJsonRequest(opts: {
  host: string;
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  rawBody?: Buffer;
  timeoutMs: number;
}): Promise<HttpJsonResponse> {
  return new Promise((resolve, reject) => {
    const encodedBody = opts.rawBody;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(opts.headers ?? {}),
    };
    if (encodedBody !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = String(encodedBody.length);
    }

    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;

    const finishResolve = (result: HttpJsonResponse) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      resolve(result);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      reject(err);
    };

    const req = http.request(
      {
        host: opts.host,
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          totalBytes += buf.length;
          if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
            res.destroy();
            finishReject(new Error('RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          void (async () => {
            try {
              const rawBuf = Buffer.concat(chunks, totalBytes);
              const contentEncoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
              const decodedBuf =
                contentEncoding.includes('gzip') && rawBuf.length > 0
                  ? await gunzipAsync(rawBuf, { maxOutputLength: MAX_TASK_FLOW_WIRE_JSON_BYTES })
                  : rawBuf;
              const text = decodedBuf.toString('utf8').trim();
              const parsed = text ? (JSON.parse(text) as unknown) : null;
              finishResolve({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                body: parsed,
              });
            } catch (err) {
              finishReject(err instanceof Error ? err : new Error(String(err)));
            }
          })();
        });

        res.on('error', (err) => {
          finishReject(err);
        });
      },
    );

    hardTimer = setTimeout(() => {
      req.destroy(new Error('REQUEST_TIMEOUT'));
      finishReject(new Error('REQUEST_TIMEOUT'));
    }, opts.timeoutMs);
    hardTimer.unref?.();

    req.setTimeout(opts.timeoutMs, () => {
      req.destroy(new Error('REQUEST_TIMEOUT'));
      finishReject(new Error('REQUEST_TIMEOUT'));
    });

    req.on('error', (err) => {
      finishReject(err);
    });

    if (encodedBody !== undefined) {
      req.write(encodedBody);
    }
    req.end();
  });
}

function parseLimitSessions(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(10, Math.min(500, Math.trunc(parsed)));
}

function isSameTailscaleUserPeer(
  topology: TailscaleTopology,
  peer: TailscalePeerInfo,
  allowLoopbackForTests: boolean,
): boolean {
  const normalizedPeerIp = normalizeIpAddress(peer.ip);
  if (allowLoopbackForTests && normalizedPeerIp === '127.0.0.1') {
    return true;
  }
  const selfUserId = topology.self?.userId;
  return (
    typeof selfUserId === 'number' &&
    Number.isFinite(selfUserId) &&
    typeof peer.userId === 'number' &&
    Number.isFinite(peer.userId) &&
    peer.userId === selfUserId
  );
}

export function collectTopologyIps(
  topology: TailscaleTopology,
  allowLoopbackForTests: boolean,
): Set<string> {
  const ips = new Set<string>();
  const addIfAllowed = (raw: string | null | undefined) => {
    const normalized = normalizeIpAddress(raw);
    if (!normalized) return;
    if (isTailscaleIpv4(normalized) || (allowLoopbackForTests && normalized === '127.0.0.1')) {
      ips.add(normalized);
    }
  };

  const selfUserId = topology.self?.userId;
  const hasValidSelfUser = typeof selfUserId === 'number' && Number.isFinite(selfUserId);
  if (allowLoopbackForTests || hasValidSelfUser) {
    addIfAllowed(topology.self?.ip);
  }

  for (const peer of topology.peers) {
    if (!isSameTailscaleUserPeer(topology, peer, allowLoopbackForTests)) {
      continue;
    }
    addIfAllowed(peer.ip);
  }
  return ips;
}

interface IssuedServerChallenge {
  remoteIp: string;
  ownerId: string;
  meshSecret: string | null;
  issuedAtMs: number;
}

interface PeerChallengeEntry {
  challenge: string;
  issuedAtMs: number;
}

export function createTailscaleTaskFlowMesh(
  deps: TailscaleTaskFlowMeshDeps,
): TailscaleTaskFlowMesh {
  const discoverTopology =
    deps.discoverTopology ?? ((opts?: { force?: boolean }) => discoverTailscaleTopology(opts));
  const nowMs = deps.nowMs ?? Date.now;
  const allowLoopbackForTests = deps.allowLoopbackForTests === true;
  const hasVerifiedPeerProvider = typeof deps.getVerifiedPeerDeviceIds === 'function';
  const listenPort =
    typeof deps.port === 'number' && Number.isFinite(deps.port) && deps.port >= 0
      ? Math.trunc(deps.port)
      : DEFAULT_TAILSCALE_MESH_PORT;
  const defaultPeerPort =
    typeof deps.peerPort === 'number' && Number.isFinite(deps.peerPort) && deps.peerPort > 0
      ? Math.trunc(deps.peerPort)
      : listenPort > 0
        ? listenPort
        : DEFAULT_TAILSCALE_MESH_PORT;

  let server: http.Server | null = null;
  let listeningHost: string | null = null;
  let listeningPort: number | null = null;
  let listeningPromise: Promise<boolean> | null = null;
  let listeningPromiseEpoch = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let lifecycleEpoch = 0;
  let peerCacheEpoch = 0;

  let knownTailnetIps = new Set<string>();
  let lastInboundTopologyRefreshAtMs = 0;
  let lastInboundVerifiedRefreshAtMs = 0;

  let cachedAuthScopeKey: string | null = null;
  const healthyPeers = new Map<string, DiscoveredTailscalePeer>();
  const peerChallenges = new Map<string, PeerChallengeEntry>();
  const negativePeerIps = new Map<string, number>();
  const issuedChallenges = new Map<string, IssuedServerChallenge>();
  const seenRequestNonces = new Map<string, number>();

  const getEffectiveOwnerId = (): string | null => {
    try {
      const raw = deps.getOwnerId();
      if (typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      if (!trimmed || trimmed === 'local' || trimmed === LOCAL_DATA_OWNER_ID) return null;
      return trimmed;
    } catch {
      return null;
    }
  };

  const getEffectiveSelfDeviceId = (): string | null => {
    try {
      const raw = deps.getSelfDeviceId();
      if (typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      return trimmed ? trimmed : null;
    } catch {
      return null;
    }
  };

  const getEffectiveMeshSecret = (): string | null => {
    try {
      const raw =
        typeof deps.getMeshSecret === 'function'
          ? deps.getMeshSecret()
          : process.env.CINDY_TASK_FLOW_MESH_SECRET;
      if (typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      return trimmed ? trimmed : null;
    } catch {
      return null;
    }
  };

  const resolveVerifiedPeerDeviceIds = async (
    force = false,
  ): Promise<ReadonlySet<string> | null> => {
    if (!deps.getVerifiedPeerDeviceIds) return null;
    try {
      const result = await deps.getVerifiedPeerDeviceIds(force);
      return result ?? null;
    } catch {
      return null;
    }
  };

  const syncAuthScope = (ownerId: string, meshSecret: string | null): void => {
    const scopeKey = `${ownerId}\0${meshSecret ?? ''}`;
    if (cachedAuthScopeKey !== scopeKey) {
      healthyPeers.clear();
      peerChallenges.clear();
      negativePeerIps.clear();
      issuedChallenges.clear();
      seenRequestNonces.clear();
      cachedAuthScopeKey = scopeKey;
    }
  };

  const prunePeerCaches = (now: number): void => {
    for (const [deviceId, peer] of healthyPeers.entries()) {
      if (now - peer.lastSeenAt >= HEALTHY_PEER_CACHE_TTL_MS) {
        healthyPeers.delete(deviceId);
        peerChallenges.delete(deviceId);
      }
    }
    for (const [deviceId, entry] of peerChallenges.entries()) {
      if (now - entry.issuedAtMs >= CLIENT_CHALLENGE_REUSE_TTL_MS) {
        peerChallenges.delete(deviceId);
      }
    }
    for (const [ip, recordedAt] of negativePeerIps.entries()) {
      if (now - recordedAt >= NEGATIVE_PEER_CACHE_TTL_MS) {
        negativePeerIps.delete(ip);
      }
    }
  };

  const pruneServerSecurityCaches = (now: number): void => {
    for (const [challenge, meta] of issuedChallenges.entries()) {
      if (now - meta.issuedAtMs >= SERVER_CHALLENGE_TTL_MS || now < meta.issuedAtMs - MAX_CLOCK_SKEW_MS) {
        issuedChallenges.delete(challenge);
      }
    }
    while (issuedChallenges.size > MAX_ISSUED_CHALLENGES) {
      const oldestKey = issuedChallenges.keys().next().value;
      if (oldestKey === undefined) break;
      issuedChallenges.delete(oldestKey);
    }

    for (const [nonceKey, seenAt] of seenRequestNonces.entries()) {
      if (now - seenAt >= REQUEST_NONCE_TTL_MS || now < seenAt - MAX_CLOCK_SKEW_MS) {
        seenRequestNonces.delete(nonceKey);
      }
    }
    while (seenRequestNonces.size > MAX_SEEN_REQUEST_NONCES) {
      const oldestKey = seenRequestNonces.keys().next().value;
      if (oldestKey === undefined) break;
      seenRequestNonces.delete(oldestKey);
    }
  };

  const updateTopologyState = (topology: TailscaleTopology): void => {
    knownTailnetIps = collectTopologyIps(topology, allowLoopbackForTests);
  };

  const safeDiscoverTopology = async (force = false): Promise<TailscaleTopology> => {
    try {
      const topology = await discoverTopology(force ? { force: true } : undefined);
      updateTopologyState(topology);
      return topology;
    } catch {
      return {
        available: false,
        self: null,
        peers: [],
        observedAtMs: nowMs(),
      };
    }
  };

  const resolveBindHost = (topology: TailscaleTopology): string | null => {
    if (deps.bindHostOverride !== undefined) {
      const normalized = normalizeIpAddress(deps.bindHostOverride);
      // Guardrail: bindHostOverride is strictly for loopback or valid Tailscale IPv4 tests,
      // NEVER `0.0.0.0`, `::`, or arbitrary LAN/public interfaces.
      if (normalized && (normalized === '127.0.0.1' || isTailscaleIpv4(normalized))) {
        return normalized;
      }
      log.warn('Ignoring unsafe bindHostOverride for Tailscale mesh listener', {
        bindHostOverride: deps.bindHostOverride,
      });
      return null;
    }

    if (!topology.available || !topology.self?.ip) return null;
    const normalizedSelfIp = normalizeIpAddress(topology.self.ip);
    if (!normalizedSelfIp || !isTailscaleIpv4(normalizedSelfIp)) return null;
    return normalizedSelfIp;
  };

  const clearRetryTimer = (): void => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleRetryListen = (): void => {
    if (stopped || retryTimer || !getEffectiveOwnerId()) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (stopped || !getEffectiveOwnerId()) return;
      void ensureListening().catch(() => false);
    }, RETRY_LISTEN_INTERVAL_MS);
    retryTimer.unref?.();
  };

  const closeServerInstance = async (target: http.Server): Promise<void> => {
    await new Promise<void>((resolve) => {
      try {
        target.close(() => resolve());
        if (typeof target.closeAllConnections === 'function') {
          target.closeAllConnections();
        }
      } catch {
        resolve();
      }
    });
  };

  const closeCurrentServer = async (): Promise<void> => {
    const active = server;
    server = null;
    listeningHost = null;
    listeningPort = null;
    if (!active) return;
    await closeServerInstance(active);
  };

  const handleInboundRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    try {
      // 1. Account authentication required (reject signed-out and local-only modes)
      const ownerId = getEffectiveOwnerId();
      const selfDeviceId = getEffectiveSelfDeviceId();
      const meshSecret = getEffectiveMeshSecret();
      const requestEpoch = lifecycleEpoch;
      if (!ownerId || !selfDeviceId) {
        sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
        return;
      }
      // Require either a per-account secret or a device-link-verified peer allowlist.
      if (!meshSecret && !hasVerifiedPeerProvider) {
        sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
        return;
      }
      syncAuthScope(ownerId, meshSecret);

      const isRequestScopeCurrent = (): boolean =>
        !stopped &&
        lifecycleEpoch === requestEpoch &&
        getEffectiveOwnerId() === ownerId &&
        getEffectiveMeshSecret() === meshSecret &&
        getEffectiveSelfDeviceId() === selfDeviceId;

      // 2. Peer IP must be in Tailscale CGNAT range (or loopback only when enabled for tests)
      const remoteIp = normalizeIpAddress(req.socket.remoteAddress);
      const validIpRange = Boolean(
        remoteIp && (isTailscaleIpv4(remoteIp) || (allowLoopbackForTests && remoteIp === '127.0.0.1')),
      );
      if (!validIpRange || !remoteIp) {
        sendJson(res, 403, { ok: false, error: 'PEER_NOT_IN_TAILNET' });
        return;
      }

      // 3. Peer IP must belong to our same-user Tailnet topology (refresh once, throttled to 1/5s)
      if (!knownTailnetIps.has(remoteIp)) {
        const now = nowMs();
        if (now - lastInboundTopologyRefreshAtMs >= TOPOLOGY_REFRESH_THROTTLE_MS) {
          lastInboundTopologyRefreshAtMs = now;
          await safeDiscoverTopology(true);
          if (!isRequestScopeCurrent()) {
            sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
            return;
          }
        }
        if (!knownTailnetIps.has(remoteIp)) {
          sendJson(res, 403, { ok: false, error: 'PEER_NOT_IN_TAILNET' });
          return;
        }
      }

      const method = (req.method ?? 'GET').toUpperCase();
      const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
      const pathname = parsedUrl.pathname;
      const canonicalPath = `${parsedUrl.pathname}${parsedUrl.search}`;

      // 4a. Challenge-response discovery on GET /v1/health (never accepts/broadcasts static bearer tags)
      if (method === 'GET' && pathname === '/v1/health') {
        const clientNonce = readSingleHeader(req, TAILSCALE_MESH_CHALLENGE_HEADER);
        if (!clientNonce || !HEX_NONCE_RE.test(clientNonce)) {
          sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
          return;
        }

        if (!meshSecret && hasVerifiedPeerProvider) {
          const verifiedIds = await resolveVerifiedPeerDeviceIds(false);
          if (!isRequestScopeCurrent()) {
            sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
            return;
          }
          if (!verifiedIds || verifiedIds.size === 0) {
            sendJson(res, 403, { ok: false, error: 'PEER_NOT_VERIFIED' });
            return;
          }
        }

        const now = nowMs();
        pruneServerSecurityCaches(now);
        const serverChallenge = generateNonceHex();
        issuedChallenges.set(serverChallenge, {
          remoteIp,
          ownerId,
          meshSecret,
          issuedAtMs: now,
        });
        pruneServerSecurityCaches(now);

        const proof = computeHealthResponseProof({
          ownerId,
          meshSecret,
          serverDeviceId: selfDeviceId,
          clientNonce,
          serverChallenge,
        });

        sendJson(res, 200, {
          ok: true,
          protocolVersion: TAILSCALE_MESH_PROTOCOL_VERSION,
          deviceId: selfDeviceId,
          deviceName: deps.getSelfDeviceName(),
          challenge: serverChallenge,
          proof,
        });
        return;
      }

      // 4b. Directional challenge-response HMAC verification for all data & mutation endpoints
      const callerDeviceId = readSingleHeader(req, TAILSCALE_MESH_DEVICE_ID_HEADER);
      const targetDeviceId = readSingleHeader(req, TAILSCALE_MESH_TARGET_DEVICE_ID_HEADER);
      const timestampRaw = readSingleHeader(req, TAILSCALE_MESH_TIMESTAMP_HEADER);
      const requestNonce = readSingleHeader(req, TAILSCALE_MESH_NONCE_HEADER);
      const serverChallenge = readSingleHeader(req, TAILSCALE_MESH_SERVER_CHALLENGE_HEADER);
      const providedSignature = readSingleHeader(req, TAILSCALE_MESH_AUTH_HEADER);

      if (
        !callerDeviceId ||
        callerDeviceId === selfDeviceId ||
        !targetDeviceId ||
        targetDeviceId !== selfDeviceId ||
        !timestampRaw ||
        !requestNonce ||
        !HEX_NONCE_RE.test(requestNonce) ||
        !serverChallenge ||
        !HEX_NONCE_RE.test(serverChallenge) ||
        !providedSignature ||
        !HEX_SHA256_RE.test(providedSignature)
      ) {
        sendJson(res, 403, { ok: false, error: 'OWNER_MISMATCH' });
        return;
      }

      const timestampMs = Number(timestampRaw);
      const now = nowMs();
      if (!Number.isSafeInteger(timestampMs) || Math.abs(now - timestampMs) > MAX_CLOCK_SKEW_MS) {
        sendJson(res, 403, { ok: false, error: 'AUTH_EXPIRED' });
        return;
      }

      pruneServerSecurityCaches(now);

      const issued = issuedChallenges.get(serverChallenge);
      if (
        !issued ||
        issued.remoteIp !== remoteIp ||
        issued.ownerId !== ownerId ||
        issued.meshSecret !== meshSecret ||
        now - issued.issuedAtMs >= SERVER_CHALLENGE_TTL_MS
      ) {
        sendJson(res, 403, { ok: false, error: 'CHALLENGE_EXPIRED' });
        return;
      }

      const nonceKey = `${callerDeviceId}:${requestNonce.toLowerCase()}`;
      if (seenRequestNonces.has(nonceKey)) {
        sendJson(res, 403, { ok: false, error: 'REPLAY_DETECTED' });
        return;
      }

      // Verify caller device against device-link-verified allowlist when configured.
      if (hasVerifiedPeerProvider) {
        let verifiedIds = await resolveVerifiedPeerDeviceIds(false);
        if (!isRequestScopeCurrent()) {
          sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
          return;
        }
        if (verifiedIds === null || !verifiedIds.has(callerDeviceId)) {
          const refreshNow = nowMs();
          if (refreshNow - lastInboundVerifiedRefreshAtMs >= VERIFIED_PEERS_REFRESH_THROTTLE_MS) {
            lastInboundVerifiedRefreshAtMs = refreshNow;
            verifiedIds = await resolveVerifiedPeerDeviceIds(true);
            if (!isRequestScopeCurrent()) {
              sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
              return;
            }
          }
        }
        if (verifiedIds === null) {
          if (!meshSecret) {
            sendJson(res, 403, { ok: false, error: 'PEER_NOT_VERIFIED' });
            return;
          }
        } else if (!verifiedIds.has(callerDeviceId)) {
          sendJson(res, 403, { ok: false, error: 'PEER_NOT_VERIFIED' });
          return;
        }
      }

      // Read body bytes (for POST) before verifying body-bound HMAC and executing mutations.
      let rawBody: Buffer = Buffer.alloc(0);
      if (method === 'POST') {
        const bodyRes = await readRawBody(req, MAX_POST_BODY_BYTES);
        if (!isRequestScopeCurrent()) {
          sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
          return;
        }
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.statusCode, { ok: false, error: bodyRes.error });
          return;
        }
        rawBody = bodyRes.rawBody;
      }

      const expectedSignature = computeMeshRequestSignature({
        ownerId,
        meshSecret,
        senderDeviceId: callerDeviceId,
        targetDeviceId: selfDeviceId,
        method,
        path: canonicalPath,
        timestampMs,
        nonce: requestNonce,
        serverChallenge,
        body: rawBody,
      });

      if (!timingSafeEqualUtf8(providedSignature.toLowerCase(), expectedSignature)) {
        sendJson(res, 403, { ok: false, error: 'OWNER_MISMATCH' });
        return;
      }

      // Re-check single-use nonce after async awaits to block concurrent replay races.
      const postAuthNow = nowMs();
      pruneServerSecurityCaches(postAuthNow);
      if (seenRequestNonces.has(nonceKey)) {
        sendJson(res, 403, { ok: false, error: 'REPLAY_DETECTED' });
        return;
      }
      seenRequestNonces.set(nonceKey, postAuthNow);
      pruneServerSecurityCaches(postAuthNow);

      if (method === 'GET' && pathname === '/v1/task-flow/snapshot') {
        const includeScheduledParam = parsedUrl.searchParams.get('includeScheduled');
        const includeScheduled =
          includeScheduledParam === '1' || includeScheduledParam === 'true';
        const limitSessions = parseLimitSessions(parsedUrl.searchParams.get('limitSessions'));
        const snapshot = await deps.collectLocalTaskFlow({
          includeScheduled,
          includeRemote: false,
          ...(limitSessions !== undefined ? { limitSessions } : {}),
        });
        if (!isRequestScopeCurrent()) {
          sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
          return;
        }
        await sendJsonMaybeGzip(req, res, 200, snapshot);
        return;
      }

      if (method === 'GET' && pathname === '/v1/goal-board/snapshot') {
        const snapshot = await deps.readLocalGoalBoard();
        if (!isRequestScopeCurrent()) {
          sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
          return;
        }
        sendJson(res, 200, snapshot);
        return;
      }

      if (method === 'POST' && pathname === '/v1/goal-board/upsert') {
        const parsed = parseJsonBuffer(rawBody);
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, error: 'INVALID_JSON' });
          return;
        }
        const rec = asRecord(parsed.data);
        if (!rec || typeof rec.title !== 'string' || !rec.title.trim()) {
          sendJson(res, 400, { ok: false, error: 'INVALID_PARAMS' });
          return;
        }
        // Strip targetDeviceId so an inbound remote write always commits locally.
        const sanitizedInput: GoalUpsertInput = {
          ...(rec as unknown as GoalUpsertInput),
          targetDeviceId: undefined,
        };
        const saved = await deps.upsertLocalGoal(sanitizedInput);
        if (!isRequestScopeCurrent()) {
          sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
          return;
        }
        sendJson(res, 200, { ok: true, config: saved.config, goal: saved.goal });
        return;
      }

      if (method === 'POST' && pathname === '/v1/goal-board/transition') {
        const parsed = parseJsonBuffer(rawBody);
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, error: 'INVALID_JSON' });
          return;
        }
        const rec = asRecord(parsed.data);
        if (
          !rec ||
          typeof rec.goalId !== 'string' ||
          !rec.goalId.trim() ||
          typeof rec.itemId !== 'string' ||
          !rec.itemId.trim()
        ) {
          sendJson(res, 400, { ok: false, error: 'INVALID_PARAMS' });
          return;
        }
        const outcome = await deps.transitionLocalGoalItem(
          rec as unknown as { goalId: string } & GoalItemTransitionInput,
        );
        if (!isRequestScopeCurrent()) {
          sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
          return;
        }
        sendJson(res, 200, outcome);
        return;
      }

      if (method === 'POST' && pathname === '/v1/goal-board/remove') {
        const parsed = parseJsonBuffer(rawBody);
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, error: 'INVALID_JSON' });
          return;
        }
        const rec = asRecord(parsed.data);
        if (!rec || typeof rec.goalId !== 'string' || !rec.goalId.trim()) {
          sendJson(res, 400, { ok: false, error: 'INVALID_PARAMS' });
          return;
        }
        const config = await deps.removeLocalGoal(rec.goalId.trim());
        if (!isRequestScopeCurrent()) {
          sendJson(res, 403, { ok: false, error: 'AUTH_REQUIRED' });
          return;
        }
        sendJson(res, 200, { ok: true, config });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    } catch (error) {
      log.warn('Tailscale mesh inbound request failed', {
        url: req.url,
        error: error instanceof Error ? error.message : String(error),
      });
      sendJson(res, 500, {
        ok: false,
        error: 'INTERNAL',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const ensureListening = async (): Promise<boolean> => {
    if (stopped) return false;

    const initialOwnerId = getEffectiveOwnerId();
    if (!initialOwnerId) {
      clearRetryTimer();
      if (listeningPromise) {
        await listeningPromise.catch(() => false);
      }
      if (server) {
        await closeCurrentServer();
      }
      return false;
    }

    if (listeningPromise) {
      if (listeningPromiseEpoch === lifecycleEpoch) {
        return listeningPromise;
      }
      await listeningPromise.catch(() => false);
      if (stopped || !getEffectiveOwnerId()) return false;
    }

    const startEpoch = lifecycleEpoch;
    const startOwnerId = getEffectiveOwnerId();
    if (!startOwnerId) {
      clearRetryTimer();
      if (server) {
        await closeCurrentServer();
      }
      return false;
    }

    const isStartCurrent = (): boolean =>
      !stopped && lifecycleEpoch === startEpoch && getEffectiveOwnerId() === startOwnerId;

    const run = (async (): Promise<boolean> => {
      const topology = await safeDiscoverTopology(false);
      if (!isStartCurrent()) {
        clearRetryTimer();
        if (!getEffectiveOwnerId()) {
          await closeCurrentServer();
        }
        return false;
      }

      const bindHost = resolveBindHost(topology);
      if (!bindHost) {
        if (isStartCurrent()) {
          scheduleRetryListen();
        }
        return false;
      }

      if (server && server.listening && listeningHost === bindHost) {
        return true;
      }

      if (server) {
        await closeCurrentServer();
        if (!isStartCurrent()) {
          clearRetryTimer();
          return false;
        }
      }

      const candidate = http.createServer((req, res) => {
        void handleInboundRequest(req, res);
      });

      const bound = await new Promise<boolean>((resolve) => {
        const onError = (err: NodeJS.ErrnoException) => {
          candidate.removeListener('listening', onListening);
          if (err.code === 'EADDRINUSE') {
            log.warn('Tailscale mesh port already in use; skipping local listener', {
              host: bindHost,
              port: listenPort,
            });
          } else {
            log.warn('Tailscale mesh failed to bind listener', {
              host: bindHost,
              port: listenPort,
              code: err.code,
              error: err.message,
            });
          }
          try {
            candidate.close();
          } catch {
            // Ignore cleanup failure
          }
          resolve(false);
        };

        const onListening = () => {
          candidate.removeListener('error', onError);
          resolve(true);
        };

        candidate.once('error', onError);
        candidate.once('listening', onListening);
        candidate.listen(listenPort, bindHost);
      });

      if (!bound) {
        if (isStartCurrent()) {
          scheduleRetryListen();
        }
        return false;
      }

      if (!isStartCurrent()) {
        await closeServerInstance(candidate);
        clearRetryTimer();
        return false;
      }

      const addr = candidate.address();
      const actualPort =
        addr && typeof addr === 'object' && typeof addr.port === 'number'
          ? addr.port
          : listenPort;

      server = candidate;
      listeningHost = bindHost;
      listeningPort = actualPort;
      clearRetryTimer();

      candidate.on('error', (err) => {
        log.warn('Tailscale mesh server runtime error', {
          host: bindHost,
          port: actualPort,
          error: err.message,
        });
      });

      log.info('Tailscale Task Flow mesh listening', {
        host: bindHost,
        port: actualPort,
      });
      return true;
    })();

    listeningPromiseEpoch = startEpoch;
    listeningPromise = run.finally(() => {
      if (listeningPromise === run) {
        listeningPromise = null;
      }
    });
    return listeningPromise;
  };

  const discoverCindyPeers = async (force = false): Promise<DiscoveredTailscalePeer[]> => {
    const ownerId = getEffectiveOwnerId();
    const selfDeviceId = getEffectiveSelfDeviceId();
    const meshSecret = getEffectiveMeshSecret();
    if (!ownerId || !selfDeviceId) return [];
    if (!meshSecret && !hasVerifiedPeerProvider) return [];

    syncAuthScope(ownerId, meshSecret);
    const scopeEpoch = peerCacheEpoch;

    const isOutboundScopeCurrent = (): boolean =>
      peerCacheEpoch === scopeEpoch &&
      getEffectiveOwnerId() === ownerId &&
      getEffectiveMeshSecret() === meshSecret &&
      getEffectiveSelfDeviceId() === selfDeviceId;

    const now = nowMs();
    prunePeerCaches(now);

    const [topology, verifiedIds] = await Promise.all([
      safeDiscoverTopology(force),
      hasVerifiedPeerProvider ? resolveVerifiedPeerDeviceIds(force) : Promise.resolve(null),
    ]);

    if (!isOutboundScopeCurrent()) return [];
    if (!topology.available && !allowLoopbackForTests) {
      return [];
    }
    if (hasVerifiedPeerProvider && verifiedIds === null && !meshSecret) {
      return [];
    }
    if (verifiedIds !== null && verifiedIds.size === 0) {
      healthyPeers.clear();
      peerChallenges.clear();
      return [];
    }

    const selfIp = normalizeIpAddress(topology.self?.ip);

    const candidateIps: string[] = [];
    const seenCandidateIps = new Set<string>();
    for (const peer of topology.peers) {
      if (!peer.online) continue;
      if (!isSameTailscaleUserPeer(topology, peer, allowLoopbackForTests)) continue;
      const peerIp = normalizeIpAddress(peer.ip);
      if (!peerIp) continue;
      if (selfIp && peerIp === selfIp) continue;
      if (!isTailscaleIpv4(peerIp) && !(allowLoopbackForTests && peerIp === '127.0.0.1')) {
        continue;
      }
      if (seenCandidateIps.has(peerIp)) continue;
      seenCandidateIps.add(peerIp);
      candidateIps.push(peerIp);
    }

    const healthyByIp = new Map<string, DiscoveredTailscalePeer>();
    for (const [deviceId, peer] of healthyPeers.entries()) {
      if (verifiedIds !== null && !verifiedIds.has(deviceId)) {
        healthyPeers.delete(deviceId);
        peerChallenges.delete(deviceId);
        continue;
      }
      healthyByIp.set(peer.ip, peer);
    }

    const ipsToProbe: string[] = [];
    const activePeers = new Map<string, DiscoveredTailscalePeer>();

    for (const ip of candidateIps) {
      if (!force) {
        const negAt = negativePeerIps.get(ip);
        if (negAt !== undefined && now - negAt < NEGATIVE_PEER_CACHE_TTL_MS) {
          continue;
        }
        const cached = healthyByIp.get(ip);
        const challengeEntry = cached ? peerChallenges.get(cached.deviceId) : undefined;
        if (
          cached &&
          challengeEntry &&
          now - cached.lastSeenAt < HEALTHY_PEER_CACHE_TTL_MS &&
          now - challengeEntry.issuedAtMs < CLIENT_CHALLENGE_REUSE_TTL_MS
        ) {
          activePeers.set(cached.deviceId, cached);
          continue;
        }
      }
      ipsToProbe.push(ip);
    }

    await mapWithConcurrency(ipsToProbe, PEER_CONCURRENCY, async (ip) => {
      if (!isOutboundScopeCurrent()) return;
      const clientNonce = generateNonceHex();
      try {
        // Send ONLY a random challenge nonce on /v1/health — zero reusable credentials.
        const resp = await httpJsonRequest({
          host: ip,
          port: defaultPeerPort,
          method: 'GET',
          path: '/v1/health',
          headers: {
            [TAILSCALE_MESH_CHALLENGE_HEADER]: clientNonce,
          },
          timeoutMs: HEALTH_PROBE_TIMEOUT_MS,
        });

        if (!isOutboundScopeCurrent()) return;

        const rec = asRecord(resp.body);
        const peerDeviceId =
          typeof rec?.deviceId === 'string' && rec.deviceId.trim() ? rec.deviceId.trim() : null;
        const peerDeviceName =
          typeof rec?.deviceName === 'string' && rec.deviceName.trim()
            ? rec.deviceName.trim()
            : peerDeviceId ?? ip;
        const serverChallenge =
          typeof rec?.challenge === 'string' && HEX_NONCE_RE.test(rec.challenge)
            ? rec.challenge
            : null;
        const respProof = typeof rec?.proof === 'string' ? rec.proof : '';

        const verifiedDeviceAllowed =
          verifiedIds === null ? meshSecret !== null : Boolean(peerDeviceId && verifiedIds.has(peerDeviceId));

        const expectedProof =
          peerDeviceId && serverChallenge
            ? computeHealthResponseProof({
                ownerId,
                meshSecret,
                serverDeviceId: peerDeviceId,
                clientNonce,
                serverChallenge,
              })
            : null;

        if (
          resp.statusCode === 200 &&
          rec?.ok === true &&
          rec?.protocolVersion === TAILSCALE_MESH_PROTOCOL_VERSION &&
          peerDeviceId &&
          peerDeviceId !== selfDeviceId &&
          verifiedDeviceAllowed &&
          serverChallenge &&
          expectedProof !== null &&
          timingSafeEqualUtf8(respProof.toLowerCase(), expectedProof)
        ) {
          const seenAt = nowMs();
          const entry: DiscoveredTailscalePeer = {
            deviceId: peerDeviceId,
            deviceName: peerDeviceName,
            ip,
            port: defaultPeerPort,
            lastSeenAt: seenAt,
          };
          healthyPeers.set(peerDeviceId, entry);
          peerChallenges.set(peerDeviceId, {
            challenge: serverChallenge,
            issuedAtMs: seenAt,
          });
          negativePeerIps.delete(ip);
          activePeers.set(peerDeviceId, entry);
          return;
        }
      } catch {
        // Non-Cindy host, closed port, or unreachable peer -> negative-cache below.
      }

      if (!isOutboundScopeCurrent()) return;
      negativePeerIps.set(ip, nowMs());
      for (const [devId, peer] of healthyPeers.entries()) {
        if (peer.ip === ip) {
          healthyPeers.delete(devId);
          peerChallenges.delete(devId);
        }
      }
    });

    if (!isOutboundScopeCurrent()) return [];
    return [...activePeers.values()];
  };

  const signedPeerRequest = async (opts: {
    peer: DiscoveredTailscalePeer;
    ownerId: string;
    meshSecret: string | null;
    selfDeviceId: string;
    scopeEpoch: number;
    method: 'GET' | 'POST';
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs: number;
  }): Promise<HttpJsonResponse | null> => {
    const isCurrent = (): boolean =>
      peerCacheEpoch === opts.scopeEpoch &&
      getEffectiveOwnerId() === opts.ownerId &&
      getEffectiveMeshSecret() === opts.meshSecret &&
      getEffectiveSelfDeviceId() === opts.selfDeviceId;

    const rawBody =
      opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), 'utf8') : undefined;

    const attempt = async (peer: DiscoveredTailscalePeer): Promise<HttpJsonResponse | null> => {
      const challengeEntry = peerChallenges.get(peer.deviceId);
      if (!challengeEntry) return null;
      const authHeaders = buildMeshRequestAuthHeaders({
        ownerId: opts.ownerId,
        meshSecret: opts.meshSecret,
        senderDeviceId: opts.selfDeviceId,
        targetDeviceId: peer.deviceId,
        method: opts.method,
        path: opts.path,
        timestampMs: nowMs(),
        nonce: generateNonceHex(),
        serverChallenge: challengeEntry.challenge,
        body: rawBody,
      });
      return httpJsonRequest({
        host: peer.ip,
        port: peer.port,
        method: opts.method,
        path: opts.path,
        headers: {
          ...(opts.headers ?? {}),
          ...authHeaders,
        },
        rawBody,
        timeoutMs: opts.timeoutMs,
      });
    };

    let resp = await attempt(opts.peer);
    if (!isCurrent()) return null;

    const errCode = asRecord(resp?.body)?.error;
    if (resp === null || (resp.statusCode === 403 && errCode === 'CHALLENGE_EXPIRED')) {
      peerChallenges.delete(opts.peer.deviceId);
      healthyPeers.delete(opts.peer.deviceId);
      await discoverCindyPeers(true);
      if (!isCurrent()) return null;
      const refreshedPeer = healthyPeers.get(opts.peer.deviceId);
      if (!refreshedPeer) return resp;
      resp = await attempt(refreshedPeer);
      if (!isCurrent()) return null;
    }

    return resp;
  };

  const fetchRemoteTaskFlows = async (
    opts?: TaskFlowSnapshotRequest,
  ): Promise<TailscaleRemoteTaskFlowResult[]> => {
    const ownerId = getEffectiveOwnerId();
    const selfDeviceId = getEffectiveSelfDeviceId();
    const meshSecret = getEffectiveMeshSecret();
    if (!ownerId || !selfDeviceId) return [];
    if (!meshSecret && !hasVerifiedPeerProvider) return [];
    syncAuthScope(ownerId, meshSecret);
    const scopeEpoch = peerCacheEpoch;

    const isCurrent = (): boolean =>
      peerCacheEpoch === scopeEpoch &&
      getEffectiveOwnerId() === ownerId &&
      getEffectiveMeshSecret() === meshSecret &&
      getEffectiveSelfDeviceId() === selfDeviceId;

    const peers = await discoverCindyPeers(false);
    if (!isCurrent() || peers.length === 0) return [];

    const params = new URLSearchParams();
    if (opts?.includeScheduled === true) {
      params.set('includeScheduled', '1');
    }
    if (typeof opts?.limitSessions === 'number' && Number.isFinite(opts.limitSessions)) {
      params.set('limitSessions', String(Math.max(10, Math.min(500, Math.trunc(opts.limitSessions)))));
    }
    const qs = params.toString();
    const requestPath = qs ? `/v1/task-flow/snapshot?${qs}` : '/v1/task-flow/snapshot';

    const results = await mapWithConcurrency(peers, PEER_CONCURRENCY, async (peer) => {
      if (!isCurrent()) return null;
      try {
        const resp = await signedPeerRequest({
          peer,
          ownerId,
          meshSecret,
          selfDeviceId,
          scopeEpoch,
          method: 'GET',
          path: requestPath,
          headers: {
            'Accept-Encoding': 'gzip',
          },
          timeoutMs: TASK_FLOW_FETCH_TIMEOUT_MS,
        });
        if (!resp || !isCurrent()) return null;
        if (resp.statusCode !== 200) {
          if (resp.statusCode === 403) {
            healthyPeers.delete(peer.deviceId);
            peerChallenges.delete(peer.deviceId);
          }
          return null;
        }
        const snapshot = await decodeTaskFlowWireSnapshot(
          resp.body,
          peer.deviceId,
          peer.deviceName,
        );
        if (!snapshot || !isCurrent()) return null;
        healthyPeers.set(peer.deviceId, { ...peer, lastSeenAt: nowMs() });
        return {
          deviceId: peer.deviceId,
          deviceName: peer.deviceName,
          tailscaleIp: peer.ip,
          snapshot,
        };
      } catch {
        return null;
      }
    });

    if (!isCurrent()) return [];
    return results.filter((entry): entry is TailscaleRemoteTaskFlowResult => entry !== null);
  };

  const fetchRemoteGoalBoards = async (): Promise<TailscaleRemoteGoalBoardResult[]> => {
    const ownerId = getEffectiveOwnerId();
    const selfDeviceId = getEffectiveSelfDeviceId();
    const meshSecret = getEffectiveMeshSecret();
    if (!ownerId || !selfDeviceId) return [];
    if (!meshSecret && !hasVerifiedPeerProvider) return [];
    syncAuthScope(ownerId, meshSecret);
    const scopeEpoch = peerCacheEpoch;

    const isCurrent = (): boolean =>
      peerCacheEpoch === scopeEpoch &&
      getEffectiveOwnerId() === ownerId &&
      getEffectiveMeshSecret() === meshSecret &&
      getEffectiveSelfDeviceId() === selfDeviceId;

    const peers = await discoverCindyPeers(false);
    if (!isCurrent() || peers.length === 0) return [];

    const results = await mapWithConcurrency(peers, PEER_CONCURRENCY, async (peer) => {
      if (!isCurrent()) return null;
      try {
        const resp = await signedPeerRequest({
          peer,
          ownerId,
          meshSecret,
          selfDeviceId,
          scopeEpoch,
          method: 'GET',
          path: '/v1/goal-board/snapshot',
          timeoutMs: GOAL_BOARD_FETCH_TIMEOUT_MS,
        });
        if (!resp || !isCurrent()) return null;
        if (resp.statusCode !== 200) {
          if (resp.statusCode === 403) {
            healthyPeers.delete(peer.deviceId);
            peerChallenges.delete(peer.deviceId);
          }
          return null;
        }
        const config = sanitizeRemoteGoalBoardSnapshot(
          resp.body,
          peer.deviceId,
          peer.deviceName,
        );
        if (!config || !isCurrent()) return null;
        healthyPeers.set(peer.deviceId, { ...peer, lastSeenAt: nowMs() });
        return {
          deviceId: peer.deviceId,
          deviceName: peer.deviceName,
          tailscaleIp: peer.ip,
          config,
        };
      } catch {
        return null;
      }
    });

    if (!isCurrent()) return [];
    return results.filter((entry): entry is TailscaleRemoteGoalBoardResult => entry !== null);
  };

  const resolvePeerForWrite = async (deviceId: string): Promise<DiscoveredTailscalePeer> => {
    const now = nowMs();
    prunePeerCaches(now);
    const cached = healthyPeers.get(deviceId);
    const challengeEntry = cached ? peerChallenges.get(deviceId) : undefined;
    if (
      cached &&
      challengeEntry &&
      now - cached.lastSeenAt < HEALTHY_PEER_CACHE_TTL_MS &&
      now - challengeEntry.issuedAtMs < CLIENT_CHALLENGE_REUSE_TTL_MS
    ) {
      return cached;
    }
    await discoverCindyPeers(true);
    const refreshed = healthyPeers.get(deviceId);
    if (!refreshed || !peerChallenges.has(deviceId)) {
      throw makeUnreachableError(`Tailscale peer ${deviceId} not found or offline`);
    }
    return refreshed;
  };

  async function writeRemoteGoal(
    deviceId: string,
    action: 'upsert',
    payload: GoalUpsertInput,
  ): Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }>;
  async function writeRemoteGoal(
    deviceId: string,
    action: 'transition',
    payload: { goalId: string } & GoalItemTransitionInput,
  ): Promise<GoalBoardTransitionStoreResult>;
  async function writeRemoteGoal(
    deviceId: string,
    action: 'remove',
    payload: { goalId: string },
  ): Promise<GoalBoardConfigV1>;
  async function writeRemoteGoal(
    deviceId: string,
    action: 'upsert' | 'transition' | 'remove',
    payload: unknown,
  ): Promise<
    | { config: GoalBoardConfigV1; goal: GoalRecord }
    | GoalBoardTransitionStoreResult
    | GoalBoardConfigV1
  > {
    const ownerId = getEffectiveOwnerId();
    const selfDeviceId = getEffectiveSelfDeviceId();
    const meshSecret = getEffectiveMeshSecret();
    if (!ownerId || !selfDeviceId || (!meshSecret && !hasVerifiedPeerProvider)) {
      throw makeUnreachableError('Tailscale mesh requires an authenticated cloud account');
    }
    syncAuthScope(ownerId, meshSecret);
    const scopeEpoch = peerCacheEpoch;

    const isCurrent = (): boolean =>
      peerCacheEpoch === scopeEpoch &&
      getEffectiveOwnerId() === ownerId &&
      getEffectiveMeshSecret() === meshSecret &&
      getEffectiveSelfDeviceId() === selfDeviceId;

    const peer = await resolvePeerForWrite(deviceId);
    if (!isCurrent()) {
      throw makeUnreachableError('Tailscale write aborted due to account session change');
    }

    const endpoint =
      action === 'upsert'
        ? '/v1/goal-board/upsert'
        : action === 'transition'
          ? '/v1/goal-board/transition'
          : '/v1/goal-board/remove';

    let resp: HttpJsonResponse | null;
    try {
      resp = await signedPeerRequest({
        peer,
        ownerId,
        meshSecret,
        selfDeviceId,
        scopeEpoch,
        method: 'POST',
        path: endpoint,
        body: payload,
        timeoutMs: WRITE_REMOTE_TIMEOUT_MS,
      });
    } catch (error) {
      if (isCurrent()) {
        healthyPeers.delete(deviceId);
        peerChallenges.delete(deviceId);
      }
      throw makeUnreachableError(
        `Tailscale write (${action}) to ${deviceId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!resp || !isCurrent()) {
      throw makeUnreachableError(`Tailscale write (${action}) to ${deviceId} aborted`);
    }

    if (resp.statusCode !== 200) {
      if (resp.statusCode === 403) {
        healthyPeers.delete(deviceId);
        peerChallenges.delete(deviceId);
      }
      throw makeUnreachableError(
        `Tailscale write (${action}) to ${deviceId} returned HTTP ${resp.statusCode}`,
      );
    }

    healthyPeers.set(deviceId, { ...peer, lastSeenAt: nowMs() });
    const rec = asRecord(resp.body);
    if (!rec) {
      throw makeUnreachableError(`Tailscale write (${action}) returned empty response`);
    }

    if (action === 'transition') {
      if (rec.ok === false) {
        const code =
          typeof rec.errorCode === 'string' && VALID_TRANSITION_ERROR_CODES.has(rec.errorCode)
            ? (rec.errorCode as Extract<GoalBoardTransitionStoreResult, { ok: false }>['errorCode'])
            : 'ORIGIN_DEVICE_OFFLINE';
        const message =
          typeof rec.message === 'string' && rec.message.trim()
            ? rec.message
            : `Remote transition failed (${code})`;
        return { ok: false, errorCode: code, message };
      }

      const config = sanitizeRemoteGoalBoardSnapshot(rec.config, peer.deviceId, peer.deviceName);
      const goal = normalizeGoalRecord(rec.goal);
      if (!config || !goal) {
        throw makeUnreachableError('Malformed remote transition response');
      }
      const stampedGoal: GoalRecord = {
        ...goal,
        originDeviceId: goal.originDeviceId ?? peer.deviceId,
        originDeviceName: goal.originDeviceName ?? peer.deviceName,
        isRemote: true,
      };
      const itemObj = asRecord(rec.item);
      const itemId = typeof itemObj?.id === 'string' ? itemObj.id : '';
      const matchedItem = stampedGoal.items.find((i) => i.id === itemId);
      if (!matchedItem) {
        throw makeUnreachableError('Malformed remote transition item');
      }
      const newlyUnlockedIds = Array.isArray(rec.newlyUnlockedIds)
        ? rec.newlyUnlockedIds.filter((entry): entry is string => typeof entry === 'string')
        : [];
      return {
        ok: true,
        config,
        goal: stampedGoal,
        item: matchedItem,
        newlyUnlockedIds,
      };
    }

    if (action === 'upsert') {
      const config = sanitizeRemoteGoalBoardSnapshot(rec.config, peer.deviceId, peer.deviceName);
      const goal = normalizeGoalRecord(rec.goal);
      if (!config || !goal) {
        throw makeUnreachableError('Malformed remote upsert response');
      }
      return {
        config,
        goal: {
          ...goal,
          originDeviceId: goal.originDeviceId ?? peer.deviceId,
          originDeviceName: goal.originDeviceName ?? peer.deviceName,
          isRemote: true,
        },
      };
    }

    const config = sanitizeRemoteGoalBoardSnapshot(
      rec.config ?? rec,
      peer.deviceId,
      peer.deviceName,
    );
    if (!config) {
      throw makeUnreachableError('Malformed remote remove response');
    }
    return config;
  }

  return {
    start(): Promise<boolean> {
      stopped = false;
      return ensureListening();
    },

    ensureListening,

    async stop(): Promise<void> {
      stopped = true;
      lifecycleEpoch += 1;
      peerCacheEpoch += 1;
      clearRetryTimer();
      const pending = listeningPromise;
      if (pending) {
        await pending.catch(() => false);
      }
      await closeCurrentServer();
      healthyPeers.clear();
      peerChallenges.clear();
      negativePeerIps.clear();
      knownTailnetIps.clear();
      issuedChallenges.clear();
      seenRequestNonces.clear();
      cachedAuthScopeKey = null;
    },

    isListening(): boolean {
      return Boolean(server && server.listening);
    },

    getListeningAddress(): { host: string; port: number } | null {
      if (!server || !server.listening || !listeningHost || listeningPort === null) {
        return null;
      }
      return { host: listeningHost, port: listeningPort };
    },

    getKnownPeers(): DiscoveredTailscalePeer[] {
      prunePeerCaches(nowMs());
      return [...healthyPeers.values()];
    },

    hasHealthyPeer(deviceId: string): boolean {
      prunePeerCaches(nowMs());
      return healthyPeers.has(deviceId) && peerChallenges.has(deviceId);
    },

    discoverCindyPeers,
    fetchRemoteTaskFlows,
    fetchRemoteGoalBoards,
    writeRemoteGoal,

    clearPeerCaches(): void {
      peerCacheEpoch += 1;
      healthyPeers.clear();
      peerChallenges.clear();
      negativePeerIps.clear();
      issuedChallenges.clear();
      seenRequestNonces.clear();
      cachedAuthScopeKey = null;
    },
  };
}
