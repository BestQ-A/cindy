import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const TAILSCALE_TOPOLOGY_CACHE_TTL_MS = 15_000;
const DEFAULT_CLI_TIMEOUT_MS = 2_500;
const CLI_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

const DECIMAL_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const PREFERRED_TAILSCALE_IFACE_RE = /(?:tailscale|utun|ts\d)/i;

const PLATFORM_TAILSCALE_CANDIDATES: ReadonlyArray<string> = [
  'C:\\Program Files\\Tailscale\\tailscale.exe',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
];

export interface TailscaleSelfInfo {
  ip: string;
  hostName: string;
  dnsName: string | null;
  userId: number | null;
  online: boolean;
}

export interface TailscalePeerInfo {
  ip: string;
  hostName: string;
  dnsName: string | null;
  userId: number | null;
  online: boolean;
  active: boolean;
  os: string | null;
}

export interface TailscaleTopology {
  available: boolean;
  self: TailscaleSelfInfo | null;
  peers: TailscalePeerInfo[];
  observedAtMs: number;
}

export interface DiscoverTailscaleTopologyOptions {
  force?: boolean;
  timeoutMs?: number;
  execStatus?: () => Promise<string>;
  nowMs?: () => number;
}

/**
 * Normalizes a raw IP literal (trimming whitespace, unwrapping IPv6 brackets,
 * stripping IPv6 zone IDs and IPv4-mapped IPv6 `::ffff:` prefixes).
 * Returns `null` for empty or invalid IP strings.
 */
export function normalizeIpAddress(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!candidate) return null;

  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1).trim();
    if (!candidate) return null;
  }

  // Strip IPv6 zone identifier (e.g. `fe80::1%eth0`) only on IPv6 literals.
  if (candidate.includes(':')) {
    const zoneIdx = candidate.indexOf('%');
    if (zoneIdx > 0) {
      candidate = candidate.slice(0, zoneIdx);
    }
  }

  // Strip IPv4-mapped IPv6 prefix (`::ffff:100.64.x.y`).
  if (/^::ffff:/i.test(candidate)) {
    const mappedV4 = candidate.slice(7);
    if (net.isIP(mappedV4) === 4) {
      return mappedV4;
    }
  }

  const version = net.isIP(candidate);
  if (version === 4) return candidate;
  if (version === 6) return candidate.toLowerCase();
  return null;
}

/**
 * Checks whether `ip` is strictly inside Tailscale's CGNAT IPv4 range `100.64.0.0/10`
 * (`100.64.0.0` – `100.127.255.255`), handling IPv4-mapped IPv6 `::ffff:` prefixes.
 */
export function isTailscaleIpv4(ip: string): boolean {
  if (typeof ip !== 'string') return false;
  const normalized = normalizeIpAddress(ip);
  if (!normalized) return false;

  const parts = normalized.split('.');
  if (parts.length !== 4) return false;

  const octets: number[] = [];
  for (const part of parts) {
    if (!DECIMAL_OCTET_RE.test(part)) return false;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return false;
    octets.push(value);
  }

  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanDnsName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\.+$/, '');
  return trimmed ? trimmed : null;
}

function cleanOptionalString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function cleanUserId(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function extractFirstTailscaleIpv4(ips: unknown): string | null {
  if (!Array.isArray(ips)) return null;
  for (const candidate of ips) {
    if (typeof candidate !== 'string') continue;
    if (isTailscaleIpv4(candidate)) {
      return normalizeIpAddress(candidate);
    }
  }
  return null;
}

function unavailableTopology(observedAtMs: number): TailscaleTopology {
  return {
    available: false,
    self: null,
    peers: [],
    observedAtMs,
  };
}

/**
 * Pure parser for `tailscale status --json` output.
 * Never throws; returns `available: false` whenever the backend is not `Running`
 * or the payload cannot be parsed.
 */
export function parseTailscaleStatusJson(
  rawJson: string,
  observedAtMs = Date.now(),
): TailscaleTopology {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return unavailableTopology(observedAtMs);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return unavailableTopology(observedAtMs);
  }

  const root = asRecord(parsed);
  if (!root || root.BackendState !== 'Running') {
    return unavailableTopology(observedAtMs);
  }

  let self: TailscaleSelfInfo | null = null;
  const selfRec = asRecord(root.Self);
  if (selfRec) {
    const selfIp = extractFirstTailscaleIpv4(selfRec.TailscaleIPs);
    if (selfIp) {
      const dnsName = cleanDnsName(selfRec.DNSName);
      const hostName = cleanOptionalString(selfRec.HostName) ?? dnsName ?? selfIp;
      self = {
        ip: selfIp,
        hostName,
        dnsName,
        userId: cleanUserId(selfRec.UserID),
        online: typeof selfRec.Online === 'boolean' ? selfRec.Online : true,
      };
    }
  }

  const peers: TailscalePeerInfo[] = [];
  const seenPeerIps = new Set<string>();
  const peerMap = asRecord(root.Peer);
  if (peerMap) {
    for (const rawPeer of Object.values(peerMap)) {
      const peerRec = asRecord(rawPeer);
      if (!peerRec) continue;
      const peerIp = extractFirstTailscaleIpv4(peerRec.TailscaleIPs);
      if (!peerIp) continue;
      if (self && peerIp === self.ip) continue;
      if (seenPeerIps.has(peerIp)) continue;
      seenPeerIps.add(peerIp);

      const dnsName = cleanDnsName(peerRec.DNSName);
      const hostName = cleanOptionalString(peerRec.HostName) ?? dnsName ?? peerIp;
      peers.push({
        ip: peerIp,
        hostName,
        dnsName,
        userId: cleanUserId(peerRec.UserID),
        online: peerRec.Online === true,
        active: peerRec.Active === true,
        os: cleanOptionalString(peerRec.OS),
      });
    }
  }

  return {
    available: self !== null,
    self,
    peers,
    observedAtMs,
  };
}

/**
 * Fast fallback that inspects local OS network interfaces for a non-internal
 * IPv4 address in `100.64.0.0/10` without spawning the Tailscale CLI.
 */
export function findLocalTailscaleIpv4FromInterfaces(
  interfaces?: ReturnType<typeof os.networkInterfaces>,
): string | null {
  let table: ReturnType<typeof os.networkInterfaces>;
  try {
    table = interfaces ?? os.networkInterfaces();
  } catch {
    return null;
  }
  if (!table || typeof table !== 'object') return null;

  let fallbackIp: string | null = null;
  for (const [ifaceName, entries] of Object.entries(table)) {
    if (!Array.isArray(entries)) continue;
    const isPreferredIface = PREFERRED_TAILSCALE_IFACE_RE.test(ifaceName);
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const family = entry.family as string | number;
      if (family !== 'IPv4' && family !== 4) continue;
      if (!isTailscaleIpv4(entry.address)) continue;
      const normalized = normalizeIpAddress(entry.address);
      if (!normalized) continue;
      if (isPreferredIface) return normalized;
      if (!fallbackIp) fallbackIp = normalized;
    }
  }

  return fallbackIp;
}

function resolveTailscaleBinaries(): string[] {
  const candidates: string[] = ['tailscale'];
  for (const candidate of PLATFORM_TAILSCALE_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) {
        candidates.push(candidate);
      }
    } catch {
      // Ignore stat errors on inaccessible platform paths.
    }
  }
  return candidates;
}

async function execTailscaleStatusCli(timeoutMs: number): Promise<string | null> {
  const candidates = resolveTailscaleBinaries();
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ['status', '--json'], {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: CLI_MAX_BUFFER_BYTES,
      });
      if (typeof stdout === 'string' && stdout.trim()) {
        return stdout;
      }
      return null;
    } catch (error) {
      const errObj = error as NodeJS.ErrnoException & { stdout?: unknown };
      // If the binary ran and produced JSON stdout (e.g. Tailscale stopped), parse it directly.
      if (typeof errObj?.stdout === 'string' && errObj.stdout.trim().startsWith('{')) {
        return errObj.stdout;
      }
      // Binary not found in PATH / location -> try the next candidate.
      if (errObj?.code === 'ENOENT') {
        continue;
      }
      // Binary exists but timed out or errored -> don't retry other binaries needlessly.
      return null;
    }
  }
  return null;
}

let cachedTopology: TailscaleTopology | null = null;
let cachedAtMs = 0;

/** Clears the cached Tailscale topology (intended for unit tests and network resets). */
export function clearTailscaleDiscoveryCache(): void {
  cachedTopology = null;
  cachedAtMs = 0;
}

/**
 * Discovers the local Tailscale node and peers via `tailscale status --json`,
 * caching results for 15 seconds unless `force: true`.
 * Never throws; returns `{ available: false, self: null, peers: [], observedAtMs }`
 * when Tailscale is unavailable or stopped.
 */
export async function discoverTailscaleTopology(
  opts?: DiscoverTailscaleTopologyOptions,
): Promise<TailscaleTopology> {
  const now = opts?.nowMs ? opts.nowMs() : Date.now();
  if (
    !opts?.force &&
    cachedTopology !== null &&
    now - cachedAtMs < TAILSCALE_TOPOLOGY_CACHE_TTL_MS &&
    now >= cachedAtMs
  ) {
    return cachedTopology;
  }

  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_CLI_TIMEOUT_MS;

  let rawJson: string | null = null;
  try {
    if (opts?.execStatus) {
      rawJson = await opts.execStatus();
    } else {
      rawJson = await execTailscaleStatusCli(timeoutMs);
    }
  } catch {
    rawJson = null;
  }

  const observedAtMs = opts?.nowMs ? opts.nowMs() : Date.now();
  const topology = rawJson
    ? parseTailscaleStatusJson(rawJson, observedAtMs)
    : unavailableTopology(observedAtMs);

  cachedTopology = topology;
  cachedAtMs = observedAtMs;
  return topology;
}
