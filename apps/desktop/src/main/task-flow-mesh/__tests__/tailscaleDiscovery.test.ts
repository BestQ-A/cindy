import type os from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  TAILSCALE_TOPOLOGY_CACHE_TTL_MS,
  clearTailscaleDiscoveryCache,
  discoverTailscaleTopology,
  findLocalTailscaleIpv4FromInterfaces,
  isTailscaleIpv4,
  normalizeIpAddress,
  parseTailscaleStatusJson,
} from '../tailscaleDiscovery.js';

describe('tailscaleDiscovery', () => {
  beforeEach(() => {
    clearTailscaleDiscoveryCache();
  });

  describe('normalizeIpAddress', () => {
    it('strips whitespace, brackets, IPv6 zone ids, and ::ffff: prefixes', () => {
      expect(normalizeIpAddress('  100.64.1.2  ')).toBe('100.64.1.2');
      expect(normalizeIpAddress('::ffff:100.64.1.2')).toBe('100.64.1.2');
      expect(normalizeIpAddress('::FFFF:100.127.255.254')).toBe('100.127.255.254');
      expect(normalizeIpAddress('[::ffff:100.100.5.6]')).toBe('100.100.5.6');
      expect(normalizeIpAddress('[FD7A:115C:A1E0::1]')).toBe('fd7a:115c:a1e0::1');
      expect(normalizeIpAddress('fe80::1%eth0')).toBe('fe80::1');
      expect(normalizeIpAddress('::1')).toBe('::1');
    });

    it('returns null for nullish, empty, or malformed literals', () => {
      expect(normalizeIpAddress(null)).toBeNull();
      expect(normalizeIpAddress(undefined)).toBeNull();
      expect(normalizeIpAddress('')).toBeNull();
      expect(normalizeIpAddress('   ')).toBeNull();
      expect(normalizeIpAddress('not-an-ip')).toBeNull();
      expect(normalizeIpAddress('100.64.1.2:8080')).toBeNull();
      expect(normalizeIpAddress('100.64.1.2/10')).toBeNull();
      expect(normalizeIpAddress('100.64.256.1')).toBeNull();
      expect(normalizeIpAddress('100.064.1.2')).toBeNull();
    });
  });

  describe('isTailscaleIpv4', () => {
    it('accepts strictly 100.64.0.0/10 including ::ffff:-mapped IPv6', () => {
      expect(isTailscaleIpv4('100.64.0.0')).toBe(true);
      expect(isTailscaleIpv4('100.64.0.1')).toBe(true);
      expect(isTailscaleIpv4('100.100.100.100')).toBe(true);
      expect(isTailscaleIpv4('100.127.255.255')).toBe(true);
      expect(isTailscaleIpv4('::ffff:100.64.12.34')).toBe(true);
      expect(isTailscaleIpv4('::FFFF:100.127.0.1')).toBe(true);
      expect(isTailscaleIpv4('  ::ffff:100.88.1.9  ')).toBe(true);
    });

    it('rejects out-of-range, non-IPv4, and malformed addresses', () => {
      expect(isTailscaleIpv4('100.63.255.255')).toBe(false);
      expect(isTailscaleIpv4('100.128.0.0')).toBe(false);
      expect(isTailscaleIpv4('::ffff:100.128.0.1')).toBe(false);
      expect(isTailscaleIpv4('127.0.0.1')).toBe(false);
      expect(isTailscaleIpv4('192.168.1.10')).toBe(false);
      expect(isTailscaleIpv4('10.0.0.5')).toBe(false);
      expect(isTailscaleIpv4('fd7a:115c:a1e0::1')).toBe(false);
      expect(isTailscaleIpv4('100.64.256.1')).toBe(false);
      expect(isTailscaleIpv4('100.64.-1.1')).toBe(false);
      expect(isTailscaleIpv4('100.64.1')).toBe(false);
      expect(isTailscaleIpv4('100.64.1.2.3')).toBe(false);
      expect(isTailscaleIpv4('100.064.1.2')).toBe(false);
      expect(isTailscaleIpv4('')).toBe(false);
    });
  });

  describe('parseTailscaleStatusJson', () => {
    it('parses Running topology, strips trailing DNS dot, and filters peers to 100.64.0.0/10', () => {
      const sample = JSON.stringify({
        BackendState: 'Running',
        Self: {
          HostName: 'win-workstation',
          DNSName: 'win-workstation.tailnet-abc.ts.net.',
          UserID: 42001,
          TailscaleIPs: ['fd7a:115c:a1e0::1', '100.64.10.20'],
          Online: true,
        },
        Peer: {
          'nodekey:mac': {
            HostName: 'mac-studio',
            DNSName: 'mac-studio.tailnet-abc.ts.net.',
            UserID: 42001,
            TailscaleIPs: ['fd7a:115c:a1e0::2', '100.100.20.30'],
            Online: true,
            Active: true,
            OS: 'macOS',
          },
          'nodekey:linux-offline': {
            HostName: 'build-box',
            DNSName: 'build-box.tailnet-abc.ts.net.',
            UserID: 99999,
            TailscaleIPs: ['::ffff:100.127.0.5'],
            Online: false,
            Active: false,
            OS: 'linux',
          },
          'nodekey:ipv6-only': {
            HostName: 'v6-peer',
            DNSName: 'v6-peer.tailnet-abc.ts.net.',
            TailscaleIPs: ['fd7a:115c:a1e0::99'],
            Online: true,
          },
          'nodekey:non-tailscale': {
            HostName: 'lan-peer',
            TailscaleIPs: ['192.168.1.50'],
            Online: true,
          },
          'nodekey:self-dup': {
            HostName: 'win-workstation',
            TailscaleIPs: ['100.64.10.20'],
            Online: true,
          },
        },
      });

      const topology = parseTailscaleStatusJson(sample, 1_700_000_000_000);
      expect(topology).toEqual({
        available: true,
        observedAtMs: 1_700_000_000_000,
        self: {
          ip: '100.64.10.20',
          hostName: 'win-workstation',
          dnsName: 'win-workstation.tailnet-abc.ts.net',
          userId: 42001,
          online: true,
        },
        peers: [
          {
            ip: '100.100.20.30',
            hostName: 'mac-studio',
            dnsName: 'mac-studio.tailnet-abc.ts.net',
            userId: 42001,
            online: true,
            active: true,
            os: 'macOS',
          },
          {
            ip: '100.127.0.5',
            hostName: 'build-box',
            dnsName: 'build-box.tailnet-abc.ts.net',
            userId: 99999,
            online: false,
            active: false,
            os: 'linux',
          },
        ],
      });
    });

    it('returns available: false when BackendState is not Running or JSON is invalid', () => {
      const stopped = parseTailscaleStatusJson(
        JSON.stringify({
          BackendState: 'Stopped',
          Self: { TailscaleIPs: ['100.64.1.1'], HostName: 'box' },
        }),
        5000,
      );
      expect(stopped).toEqual({
        available: false,
        self: null,
        peers: [],
        observedAtMs: 5000,
      });

      expect(parseTailscaleStatusJson('{invalid json', 6000)).toEqual({
        available: false,
        self: null,
        peers: [],
        observedAtMs: 6000,
      });

      expect(parseTailscaleStatusJson('', 7000)).toEqual({
        available: false,
        self: null,
        peers: [],
        observedAtMs: 7000,
      });
    });
  });

  describe('findLocalTailscaleIpv4FromInterfaces', () => {
    it('prefers Tailscale-named interfaces and ignores internal/LAN/IPv6 addresses', () => {
      const mockIfaces = {
        lo: [
          {
            address: '127.0.0.1',
            netmask: '255.0.0.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:00',
            internal: true,
            cidr: '127.0.0.1/8',
          },
        ],
        eth0: [
          {
            address: '192.168.1.20',
            netmask: '255.255.255.0',
            family: 'IPv4',
            mac: 'aa:bb:cc:dd:ee:ff',
            internal: false,
            cidr: '192.168.1.20/24',
          },
          {
            address: '100.64.99.99',
            netmask: '255.192.0.0',
            family: 'IPv4',
            mac: 'aa:bb:cc:dd:ee:ff',
            internal: false,
            cidr: '100.64.99.99/10',
          },
        ],
        Tailscale: [
          {
            address: 'fd7a:115c:a1e0::1',
            netmask: 'ffff:ffff:ffff::',
            family: 'IPv6',
            mac: '00:00:00:00:00:00',
            internal: false,
            cidr: 'fd7a:115c:a1e0::1/48',
            scopeid: 0,
          },
          {
            address: '100.101.2.3',
            netmask: '255.255.255.255',
            family: 'IPv4',
            mac: '00:00:00:00:00:00',
            internal: false,
            cidr: '100.101.2.3/32',
          },
        ],
      } as unknown as ReturnType<typeof os.networkInterfaces>;

      expect(findLocalTailscaleIpv4FromInterfaces(mockIfaces)).toBe('100.101.2.3');
    });

    it('falls back to any non-internal 100.64.0.0/10 IPv4 and returns null when none match', () => {
      const genericOnly = {
        en0: [
          {
            address: '100.70.1.5',
            netmask: '255.192.0.0',
            family: 'IPv4',
            mac: '11:22:33:44:55:66',
            internal: false,
            cidr: '100.70.1.5/10',
          },
        ],
      } as unknown as ReturnType<typeof os.networkInterfaces>;
      expect(findLocalTailscaleIpv4FromInterfaces(genericOnly)).toBe('100.70.1.5');

      const lanOnly = {
        en0: [
          {
            address: '192.168.0.5',
            netmask: '255.255.255.0',
            family: 'IPv4',
            mac: '11:22:33:44:55:66',
            internal: false,
            cidr: '192.168.0.5/24',
          },
        ],
      } as unknown as ReturnType<typeof os.networkInterfaces>;
      expect(findLocalTailscaleIpv4FromInterfaces(lanOnly)).toBeNull();
    });
  });

  describe('discoverTailscaleTopology', () => {
    it('caches results for 15_000 ms, refreshes after expiry, and respects force: true', async () => {
      let now = 1_000_000;
      const execStatus = vi.fn(async () =>
        JSON.stringify({
          BackendState: 'Running',
          Self: {
            HostName: 'dev-a',
            DNSName: 'dev-a.ts.net.',
            UserID: 7,
            TailscaleIPs: ['100.64.0.1'],
            Online: true,
          },
          Peer: {},
        }),
      );

      const first = await discoverTailscaleTopology({ execStatus, nowMs: () => now });
      expect(first.available).toBe(true);
      expect(first.self?.ip).toBe('100.64.0.1');
      expect(execStatus).toHaveBeenCalledTimes(1);

      // Within 15_000 ms -> served from cache.
      now += TAILSCALE_TOPOLOGY_CACHE_TTL_MS - 1;
      const second = await discoverTailscaleTopology({ execStatus, nowMs: () => now });
      expect(second).toBe(first);
      expect(execStatus).toHaveBeenCalledTimes(1);

      // Forced refresh bypasses cache.
      const forced = await discoverTailscaleTopology({
        force: true,
        execStatus,
        nowMs: () => now,
      });
      expect(forced.available).toBe(true);
      expect(execStatus).toHaveBeenCalledTimes(2);

      // After 15_000 ms TTL elapses -> re-executes.
      now += TAILSCALE_TOPOLOGY_CACHE_TTL_MS;
      const third = await discoverTailscaleTopology({ execStatus, nowMs: () => now });
      expect(third.available).toBe(true);
      expect(execStatus).toHaveBeenCalledTimes(3);
    });

    it('never throws when Tailscale CLI fails or is unavailable', async () => {
      const execStatus = vi.fn(async () => {
        throw Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' });
      });

      const result = await discoverTailscaleTopology({
        force: true,
        execStatus,
        nowMs: () => 123_456,
      });

      expect(result).toEqual({
        available: false,
        self: null,
        peers: [],
        observedAtMs: 123_456,
      });
    });
  });
});
