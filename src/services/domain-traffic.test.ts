import { describe, expect, test, vi } from 'vitest'

const cmdsMock = vi.hoisted(() => ({
  getDomainTrafficSnapshot: vi.fn(),
  importLegacyDomainTraffic: vi.fn(),
  resetDomainTrafficCmd: vi.fn(),
}))

vi.mock('@/services/cmds', () => cmdsMock)

import {
  type DomainTrafficSnapshot,
  fetchDomainTrafficSnapshot,
  formatLocalDateKey,
  getRecentDailySeries,
  isDomainCoveredByBypass,
  parseDomainTrafficRange,
  parseLegacyDomainTrafficJson,
  resetLegacyMigrationStateForTest,
  selectDomainTrafficByRange,
} from './domain-traffic'

const sampleSnapshot: DomainTrafficSnapshot = {
  startedAt: 1_700_000_000_000,
  todayKey: '2026-12-19',
  totalProxyUpload: 1400,
  totalProxyDownload: 4500,
  totalDirectUpload: 150,
  totalDirectDownload: 350,
  entries: [
    {
      domain: 'api.example.com',
      isIp: false,
      upload: 1400,
      download: 4500,
      proxyUpload: 1400,
      proxyDownload: 4500,
      directUpload: 0,
      directDownload: 0,
      connections: 2,
      lastRoute: 'proxy',
      lastProxy: 'US-01',
      lastSeen: 1_700_000_200_000,
    },
    {
      domain: 'cdn.example.cn',
      isIp: false,
      upload: 150,
      download: 350,
      proxyUpload: 0,
      proxyDownload: 0,
      directUpload: 150,
      directDownload: 350,
      connections: 2,
      lastRoute: 'direct',
      lastProxy: 'DIRECT',
      lastSeen: 1_700_000_150_000,
    },
  ],
  daily: [
    {
      date: '2026-12-19',
      upload: 450,
      download: 1650,
      proxyUpload: 400,
      proxyDownload: 1500,
      directUpload: 50,
      directDownload: 150,
      connections: 2,
      domainCount: 2,
      entries: [
        {
          domain: 'api.example.com',
          isIp: false,
          upload: 400,
          download: 1500,
          proxyUpload: 400,
          proxyDownload: 1500,
          directUpload: 0,
          directDownload: 0,
          connections: 1,
          lastRoute: 'proxy',
          lastProxy: 'US-01',
          lastSeen: 1_700_000_200_000,
        },
        {
          domain: 'cdn.example.cn',
          isIp: false,
          upload: 50,
          download: 150,
          proxyUpload: 0,
          proxyDownload: 0,
          directUpload: 50,
          directDownload: 150,
          connections: 1,
          lastRoute: 'direct',
          lastProxy: 'DIRECT',
          lastSeen: 1_700_000_150_000,
        },
      ],
    },
    {
      date: '2026-12-18',
      upload: 1100,
      download: 3200,
      proxyUpload: 1000,
      proxyDownload: 3000,
      directUpload: 100,
      directDownload: 200,
      connections: 2,
      domainCount: 2,
      entries: [
        {
          domain: 'api.example.com',
          isIp: false,
          upload: 1000,
          download: 3000,
          proxyUpload: 1000,
          proxyDownload: 3000,
          directUpload: 0,
          directDownload: 0,
          connections: 1,
          lastRoute: 'proxy',
          lastProxy: 'US-01',
          lastSeen: 1_700_000_100_000,
        },
        {
          domain: 'cdn.example.cn',
          isIp: false,
          upload: 100,
          download: 200,
          proxyUpload: 0,
          proxyDownload: 0,
          directUpload: 100,
          directDownload: 200,
          connections: 1,
          lastRoute: 'direct',
          lastProxy: 'DIRECT',
          lastSeen: 1_700_000_050_000,
        },
      ],
    },
  ],
}

describe('domain-traffic view helpers', () => {
  test('parses traffic ranges and formats local date keys', () => {
    expect(parseDomainTrafficRange('today')).toBe('today')
    expect(parseDomainTrafficRange('7d')).toBe('7d')
    expect(parseDomainTrafficRange('30d')).toBe('30d')
    expect(parseDomainTrafficRange('all')).toBe('all')
    expect(parseDomainTrafficRange('day:2026-12-18')).toBe('day:2026-12-18')
    expect(parseDomainTrafficRange('day:invalid')).toBe('today')
    expect(parseDomainTrafficRange(null)).toBe('today')

    const ts = new Date(2026, 11, 19, 10, 0, 0).getTime()
    expect(formatLocalDateKey(ts)).toBe('2026-12-19')
  })

  test('selects today, specific day, 7d window, all-time, and continuous daily series', () => {
    const day1View = selectDomainTrafficByRange(
      sampleSnapshot,
      'day:2026-12-18',
      '2026-12-19',
    )
    expect(day1View.totalProxyUpload).toBe(1000)
    expect(day1View.totalProxyDownload).toBe(3000)
    expect(day1View.totalDirectUpload).toBe(100)
    expect(day1View.totalDirectDownload).toBe(200)
    expect(day1View.entries).toHaveLength(2)

    const todayView = selectDomainTrafficByRange(
      sampleSnapshot,
      'today',
      '2026-12-19',
    )
    expect(todayView.selectedDate).toBe('2026-12-19')
    expect(todayView.totalProxyUpload).toBe(400)
    expect(todayView.totalProxyDownload).toBe(1500)

    const sevenDayView = selectDomainTrafficByRange(
      sampleSnapshot,
      '7d',
      '2026-12-19',
    )
    expect(sevenDayView.activeDays).toBe(2)
    expect(sevenDayView.totalProxyUpload).toBe(1400)
    expect(sevenDayView.totalProxyDownload).toBe(4500)
    expect(
      sevenDayView.entries.find((e) => e.domain === 'api.example.com'),
    ).toMatchObject({
      upload: 1400,
      download: 4500,
      connections: 2,
    })

    const allView = selectDomainTrafficByRange(sampleSnapshot, 'all')
    expect(allView.totalConnections).toBe(4)
    expect(allView.selectedDate).toBeNull()

    const series = getRecentDailySeries(sampleSnapshot, 7, '2026-12-19')
    expect(series).toHaveLength(7)
    expect(series[0].date).toBe('2026-12-13')
    expect(series[0].upload + series[0].download).toBe(0)
    expect(series[5].date).toBe('2026-12-18')
    expect(series[5].upload + series[5].download).toBe(4300)
    expect(series[6].date).toBe('2026-12-19')
    expect(series[6].upload + series[6].download).toBe(2100)
  })

  test('matches bypass domains cleanly across wildcards, subdomains, and IP/CIDRs', () => {
    expect(
      isDomainCoveredByBypass('docs.corp.example.com', ['example.com']),
    ).toBe(true)
    expect(isDomainCoveredByBypass('example.com.', ['*.example.com'])).toBe(
      true,
    )
    expect(isDomainCoveredByBypass('notexample.com', ['example.com'])).toBe(
      false,
    )
    expect(isDomainCoveredByBypass('10.0.0.1', ['10.0.0.0/8'])).toBe(true)
    expect(isDomainCoveredByBypass('10.20.30.40', ['10.20.30.40/32'])).toBe(
      true,
    )
    expect(isDomainCoveredByBypass('11.0.0.1', ['10.0.0.0/8'])).toBe(false)
    expect(isDomainCoveredByBypass('2001:db8:abcd::1', ['2001:db8::/32'])).toBe(
      true,
    )
    expect(isDomainCoveredByBypass('2001:db9::1', ['2001:db8::/32'])).toBe(
      false,
    )
    // Malformed IPv6 and malformed CIDR prefixes safely return false.
    expect(
      isDomainCoveredByBypass('1:2:3:4:5:6:7:8::9', ['2001:db8::/32']),
    ).toBe(false)
    expect(
      isDomainCoveredByBypass('2001:db8::1', ['1:2:3:4:5:6:7:8::9/64']),
    ).toBe(false)
    expect(isDomainCoveredByBypass('10.1.2.3', ['10.0.0.0/8abc'])).toBe(false)
    expect(isDomainCoveredByBypass('10.1.2.3', ['10.0.0.0/8/16'])).toBe(false)
    expect(isDomainCoveredByBypass('fd00::1', ['fd00::/8'])).toBe(true)
    expect(isDomainCoveredByBypass('fd00::1', ['fd00::/8xyz'])).toBe(false)
  })

  test('parses legacy localStorage payloads safely for one-time Rust migration', () => {
    expect(parseLegacyDomainTrafficJson(null)).toBeNull()
    expect(parseLegacyDomainTrafficJson('not-json')).toBeNull()
    expect(parseLegacyDomainTrafficJson('{"entries":[],"daily":[]}')).toBeNull()

    const parsed = parseLegacyDomainTrafficJson(
      JSON.stringify({
        startedAt: 123456,
        entries: [
          {
            domain: 'legacy.example.com',
            upload: 100.7,
            download: 200,
            proxyUpload: 100,
            proxyDownload: 200,
            connections: 2,
            lastRoute: 'proxy',
            lastProxy: 'JP-01',
            lastSeen: 999,
          },
          { domain: '' },
        ],
        daily: [
          { date: 'bad-date', upload: 10 },
          {
            date: '2026-12-20',
            upload: 100,
            download: 200,
            proxyUpload: 100,
            proxyDownload: 200,
            connections: 2,
            entries: [
              {
                domain: 'legacy.example.com',
                upload: 100,
                download: 200,
                proxyUpload: 100,
                proxyDownload: 200,
                connections: 2,
              },
            ],
          },
        ],
      }),
    )

    expect(parsed).not.toBeNull()
    expect(parsed?.startedAt).toBe(123456)
    expect(parsed?.entries).toHaveLength(1)
    expect(parsed?.entries?.[0].upload).toBe(100)
    expect(parsed?.daily).toHaveLength(1)
    expect(parsed?.daily?.[0].date).toBe('2026-12-20')
    expect(parsed?.daily?.[0].domainCount).toBe(1)
  })

  test('migrates legacy localStorage once and always fetches fresh Rust snapshots on subsequent refetches', async () => {
    const store = new Map<string, string>()
    store.set(
      'clash-verge-domain-traffic-v1',
      JSON.stringify({
        startedAt: 1000,
        entries: [
          {
            domain: 'legacy.example.com',
            upload: 50,
            download: 150,
            proxyUpload: 50,
            proxyDownload: 150,
            connections: 1,
          },
        ],
        daily: [],
      }),
    )
    const mockWindow = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        removeItem: (key: string) => {
          store.delete(key)
        },
      },
    }
    vi.stubGlobal('window', mockWindow)
    resetLegacyMigrationStateForTest()
    cmdsMock.importLegacyDomainTraffic.mockReset().mockResolvedValueOnce(sampleSnapshot)
    const freshSnap: DomainTrafficSnapshot = {
      ...sampleSnapshot,
      totalProxyDownload: 9999,
    }
    cmdsMock.getDomainTrafficSnapshot
      .mockReset()
      .mockResolvedValueOnce(sampleSnapshot)
      .mockResolvedValueOnce(freshSnap)

    try {
      const first = await fetchDomainTrafficSnapshot()
      expect(cmdsMock.importLegacyDomainTraffic).toHaveBeenCalledTimes(1)
      expect(store.has('clash-verge-domain-traffic-v1')).toBe(false)
      expect(first.totalProxyDownload).toBe(4500)

      // Regression Bug #1: subsequent refetch MUST query Rust again and never return a frozen migration snapshot.
      const second = await fetchDomainTrafficSnapshot()
      expect(cmdsMock.importLegacyDomainTraffic).toHaveBeenCalledTimes(1)
      expect(cmdsMock.getDomainTrafficSnapshot).toHaveBeenCalledTimes(2)
      expect(second.totalProxyDownload).toBe(9999)
    } finally {
      vi.unstubAllGlobals()
      resetLegacyMigrationStateForTest()
    }
  })
})
