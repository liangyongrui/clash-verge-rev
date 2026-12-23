import { beforeEach, describe, expect, test } from 'vitest'

import {
  formatLocalDateKey,
  getDomainTrafficSnapshot,
  getRecentDailySeries,
  ingestConnectionsSnapshot,
  isDomainCoveredByBypass,
  mergeBackgroundDomainTraffic,
  resetDomainTraffic,
  selectDomainTrafficByRange,
} from './domain-traffic'

const makeConn = (
  id: string,
  overrides: Partial<Omit<IConnectionsItem, 'metadata'>> & {
    metadata?: Partial<IConnectionsItem['metadata']>
  } = {},
): IConnectionsItem => ({
  id,
  upload: overrides.upload ?? 0,
  download: overrides.download ?? 0,
  start: overrides.start ?? '2026-12-10T00:00:00Z',
  chains: overrides.chains ?? ['US-01', 'ProxyGroup'],
  rule: overrides.rule ?? 'Match',
  rulePayload: overrides.rulePayload ?? '',
  curUpload: 0,
  curDownload: 0,
  metadata: {
    network: 'tcp',
    type: 'Socks5',
    host: '',
    sniffHost: '',
    sourceIP: '127.0.0.1',
    sourcePort: '50000',
    destinationIP: '142.251.156.2',
    destinationPort: '443',
    remoteDestination: '',
    process: '',
    processPath: '',
    ...overrides.metadata,
  },
})

describe('domain-traffic', () => {
  beforeEach(() => {
    ingestConnectionsSnapshot([])
    resetDomainTraffic()
  })

  test('accumulates per-domain deltas without double-counting and skips internal DNS/DoH and REJECT', () => {
    const connProxy = makeConn('c1', {
      upload: 100,
      download: 500,
      metadata: { host: 'Gemini.Google.Com.' },
    })
    const connDirect = makeConn('c2', {
      upload: 50,
      download: 200,
      chains: ['DIRECT'],
      rule: 'DomainSuffix',
      metadata: { host: '', sniffHost: 'docs.corp.example.com' },
    })
    const connPass = makeConn('c-pass', {
      upload: 10,
      download: 20,
      chains: ['PASS'],
      rule: 'Match',
      metadata: { host: 'pass.example.com' },
    })
    const connReject = makeConn('c-reject', {
      upload: 500,
      download: 900,
      chains: ['REJECT'],
      rule: 'DomainSuffix',
      metadata: { host: 'ads.example.com' },
    })
    const connTunlessDns = makeConn('c3', {
      upload: 30,
      download: 60,
      chains: ['__tunless_dns__'],
      rule: 'DstPort',
      metadata: { destinationIP: '1.1.1.1', destinationPort: '53' },
    })
    const connInternalDoh = makeConn('c4', {
      upload: 400,
      download: 800,
      chains: ['US-01', 'ProxyGroup'],
      rule: '',
      metadata: {
        host: '',
        sniffHost: '',
        destinationIP: '1.1.1.1',
        destinationPort: '443',
      },
    })

    ingestConnectionsSnapshot([
      connProxy,
      connDirect,
      connPass,
      connReject,
      connTunlessDns,
      connInternalDoh,
    ])
    ingestConnectionsSnapshot([
      makeConn('c1', {
        upload: 250,
        download: 1200,
        metadata: { host: 'gemini.google.com' },
      }),
      connDirect,
      connPass,
      connReject,
      connTunlessDns,
      connInternalDoh,
    ])

    const snap = getDomainTrafficSnapshot()
    expect(snap.entries).toHaveLength(3)
    expect(snap.totalProxyUpload).toBe(250)
    expect(snap.totalProxyDownload).toBe(1200)
    expect(snap.totalDirectUpload).toBe(60)
    expect(snap.totalDirectDownload).toBe(220)

    const gemini = snap.entries.find((e) => e.domain === 'gemini.google.com')
    expect(gemini).toMatchObject({
      upload: 250,
      download: 1200,
      connections: 1,
      lastRoute: 'proxy',
      lastProxy: 'US-01',
      isIp: false,
    })

    const ks = snap.entries.find((e) => e.domain === 'docs.corp.example.com')
    expect(ks).toMatchObject({
      upload: 50,
      download: 200,
      directUpload: 50,
      directDownload: 200,
      connections: 1,
      lastRoute: 'direct',
      isIp: false,
    })

    expect(snap.entries.find((e) => e.domain === 'ads.example.com')).toBeUndefined()
  })

  test('migrates bytes and connection count when sniffHost arrives after initial IP frame', () => {
    ingestConnectionsSnapshot([
      makeConn('c-sni', {
        upload: 120,
        download: 300,
        metadata: { host: '', sniffHost: '', destinationIP: '142.251.156.2' },
      }),
    ])
    expect(getDomainTrafficSnapshot().entries).toHaveLength(1)
    expect(getDomainTrafficSnapshot().entries[0].domain).toBe('142.251.156.2')

    ingestConnectionsSnapshot([
      makeConn('c-sni', {
        upload: 500,
        download: 2000,
        metadata: {
          host: '',
          sniffHost: 'api.github.com',
          destinationIP: '142.251.156.2',
        },
      }),
    ])

    const snap = getDomainTrafficSnapshot()
    expect(snap.entries).toHaveLength(1)
    expect(snap.entries[0]).toMatchObject({
      domain: 'api.github.com',
      isIp: false,
      upload: 500,
      download: 2000,
      connections: 1,
    })
  })

  test('reset preserves active baseline so open connections only count new bytes', () => {
    ingestConnectionsSnapshot([
      makeConn('c1', {
        upload: 1000,
        download: 2000,
        metadata: { host: 'daily-cloudcode-pa.googleapis.com' },
      }),
    ])
    resetDomainTraffic()

    expect(getDomainTrafficSnapshot().entries).toHaveLength(0)

    ingestConnectionsSnapshot([
      makeConn('c1', {
        upload: 1300,
        download: 2500,
        metadata: { host: 'daily-cloudcode-pa.googleapis.com' },
      }),
    ])

    const snap = getDomainTrafficSnapshot()
    expect(snap.entries).toHaveLength(1)
    expect(snap.entries[0]).toMatchObject({
      domain: 'daily-cloudcode-pa.googleapis.com',
      upload: 300,
      download: 500,
    })
  })

  test('merges background lightweight-mode deltas and prunes beyond memory cap', () => {
    mergeBackgroundDomainTraffic({
      deltas: [
        {
          date: '2026-12-19',
          domain: 'bg.example.com',
          isIp: false,
          upload: 400,
          download: 900,
          proxyUpload: 400,
          proxyDownload: 900,
          directUpload: 0,
          directDownload: 0,
          connections: 2,
          lastRoute: 'proxy',
          lastProxy: 'HK-01',
          lastSeen: Date.now(),
        },
      ],
      activeBaselines: [],
    })
    const afterBg = getDomainTrafficSnapshot()
    expect(afterBg.entries[0]).toMatchObject({
      domain: 'bg.example.com',
      upload: 400,
      download: 900,
      connections: 2,
    })
    const dayBucket = afterBg.daily.find((d) => d.date === '2026-12-19')
    expect(dayBucket).toMatchObject({
      date: '2026-12-19',
      upload: 400,
      download: 900,
      proxyUpload: 400,
      proxyDownload: 900,
      connections: 2,
    })

    const bulk = Array.from({ length: 650 }, (_, idx) =>
      makeConn(`bulk-${idx}`, {
        upload: idx + 1,
        download: idx + 1,
        metadata: { host: `d${idx}.example.org` },
      }),
    )
    ingestConnectionsSnapshot(bulk)
    expect(getDomainTrafficSnapshot().entries.length).toBeLessThanOrEqual(500)
  })

  test('tracks per-day traffic across midnight rollover, range aggregation, and single-day reset', () => {
    const day1Ts = new Date(2026, 11, 18, 23, 55, 0).getTime()
    const day2IdleTs = new Date(2026, 11, 19, 0, 1, 0).getTime()
    const day2ActiveTs = new Date(2026, 11, 19, 0, 5, 0).getTime()
    const day1Key = formatLocalDateKey(day1Ts)
    const day2Key = formatLocalDateKey(day2ActiveTs)

    // Day 1: long-lived proxy connection + direct connection
    ingestConnectionsSnapshot(
      [
        makeConn('long-1', {
          upload: 1000,
          download: 3000,
          metadata: { host: 'api.example.com' },
        }),
        makeConn('direct-1', {
          upload: 100,
          download: 200,
          chains: ['DIRECT'],
          metadata: { host: 'cdn.example.cn' },
        }),
      ],
      day1Ts,
    )

    // Day 2 idle tick: zero new bytes should not create an empty Day 2 record
    ingestConnectionsSnapshot(
      [
        makeConn('long-1', {
          upload: 1000,
          download: 3000,
          metadata: { host: 'api.example.com' },
        }),
      ],
      day2IdleTs,
    )
    expect(
      getDomainTrafficSnapshot().daily.find((d) => d.date === day2Key),
    ).toBeUndefined()

    // Day 2 active tick: only new bytes accrue to Day 2
    ingestConnectionsSnapshot(
      [
        makeConn('long-1', {
          upload: 1400,
          download: 4500,
          metadata: { host: 'api.example.com' },
        }),
        makeConn('new-2', {
          upload: 50,
          download: 150,
          chains: ['DIRECT'],
          metadata: { host: 'static.example.cn' },
        }),
      ],
      day2ActiveTs,
    )

    const snap = getDomainTrafficSnapshot()
    const day1View = selectDomainTrafficByRange(snap, `day:${day1Key}`, day2Key)
    expect(day1View.totalProxyUpload).toBe(1000)
    expect(day1View.totalProxyDownload).toBe(3000)
    expect(day1View.totalDirectUpload).toBe(100)
    expect(day1View.totalDirectDownload).toBe(200)
    expect(day1View.entries).toHaveLength(2)

    const todayView = selectDomainTrafficByRange(snap, 'today', day2Key)
    expect(todayView.selectedDate).toBe(day2Key)
    expect(todayView.totalProxyUpload).toBe(400)
    expect(todayView.totalProxyDownload).toBe(1500)
    expect(todayView.totalDirectUpload).toBe(50)
    expect(todayView.totalDirectDownload).toBe(150)
    expect(
      todayView.entries.find((e) => e.domain === 'api.example.com'),
    ).toMatchObject({
      upload: 400,
      download: 1500,
      connections: 1,
    })

    const sevenDayView = selectDomainTrafficByRange(snap, '7d', day2Key)
    expect(sevenDayView.activeDays).toBe(2)
    expect(sevenDayView.totalProxyUpload).toBe(1400)
    expect(sevenDayView.totalProxyDownload).toBe(4500)
    expect(sevenDayView.totalDirectUpload).toBe(150)
    expect(sevenDayView.totalDirectDownload).toBe(350)
    expect(
      sevenDayView.entries.find((e) => e.domain === 'api.example.com'),
    ).toMatchObject({
      upload: 1400,
      download: 4500,
    })

    // Continuous 7-day chronological series fills missing days with zero
    const series = getRecentDailySeries(snap, 7, day2Key)
    expect(series).toHaveLength(7)
    expect(series[0].date).toBe('2026-12-13')
    expect(series[5].date).toBe(day1Key)
    expect(series[6].date).toBe(day2Key)
    expect(series[0].upload + series[0].download).toBe(0)
    expect(series[5].upload + series[5].download).toBe(4300)
    expect(series[6].upload + series[6].download).toBe(2100)

    // Single-day reset clears Day 1 and deducts Day 1 bytes from cumulative totals.
    resetDomainTraffic(day1Key)
    const afterDayReset = getDomainTrafficSnapshot()
    expect(
      selectDomainTrafficByRange(afterDayReset, `day:${day1Key}`, day2Key)
        .entries,
    ).toHaveLength(0)
    expect(
      selectDomainTrafficByRange(afterDayReset, 'today', day2Key)
        .totalProxyDownload,
    ).toBe(1500)
    expect(afterDayReset.totalProxyDownload).toBe(1500)
    expect(afterDayReset.totalDirectDownload).toBe(150)
  })

  test('migrates same-day SNI cleanly in both all-time and daily buckets', () => {
    const ts1 = new Date(2026, 11, 19, 10, 0, 0).getTime()
    const ts2 = new Date(2026, 11, 19, 10, 0, 2).getTime()
    const dayKey = formatLocalDateKey(ts1)

    ingestConnectionsSnapshot(
      [
        makeConn('sni-day', {
          upload: 120,
          download: 300,
          metadata: { host: '', sniffHost: '', destinationIP: '142.251.156.2' },
        }),
      ],
      ts1,
    )
    ingestConnectionsSnapshot(
      [
        makeConn('sni-day', {
          upload: 500,
          download: 2000,
          metadata: {
            host: '',
            sniffHost: 'resolved.example.com',
            destinationIP: '142.251.156.2',
          },
        }),
      ],
      ts2,
    )

    const dayView = selectDomainTrafficByRange(
      getDomainTrafficSnapshot(),
      `day:${dayKey}`,
      dayKey,
    )
    expect(dayView.entries).toHaveLength(1)
    expect(dayView.entries[0]).toMatchObject({
      domain: 'resolved.example.com',
      upload: 500,
      download: 2000,
      connections: 1,
    })
    expect(dayView.totalProxyUpload).toBe(500)
    expect(dayView.totalProxyDownload).toBe(2000)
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
    // Malformed IPv6 with >8 groups must safely return false instead of throwing RangeError.
    expect(
      isDomainCoveredByBypass('1:2:3:4:5:6:7:8::9', ['2001:db8::/32']),
    ).toBe(false)
    expect(
      isDomainCoveredByBypass('2001:db8::1', ['1:2:3:4:5:6:7:8::9/64']),
    ).toBe(false)
  })

  test('hands off active baselines from lightweight collector without double counting', () => {
    const ts = new Date(2026, 11, 20, 12, 0, 0).getTime()
    const dayKey = formatLocalDateKey(ts)

    // Backend collected 1000/4000 bytes during lightweight mode while connection c1 reached 1000/4000.
    mergeBackgroundDomainTraffic({
      deltas: [
        {
          date: dayKey,
          domain: 'handoff.example.com',
          isIp: false,
          upload: 1000,
          download: 4000,
          proxyUpload: 1000,
          proxyDownload: 4000,
          directUpload: 0,
          directDownload: 0,
          connections: 1,
          lastRoute: 'proxy',
          lastProxy: 'US-01',
          lastSeen: ts,
        },
      ],
      activeBaselines: [
        {
          id: 'surviving-c1',
          domain: 'handoff.example.com',
          isDirect: false,
          upload: 1000,
          download: 4000,
          dayKey,
          dayUpload: 1000,
          dayDownload: 4000,
        },
      ],
    })

    // First WebView WebSocket frame sees the surviving connection with +200/+500 new bytes.
    ingestConnectionsSnapshot(
      [
        makeConn('surviving-c1', {
          upload: 1200,
          download: 4500,
          metadata: { host: 'handoff.example.com' },
        }),
      ],
      ts + 1000,
    )

    const snap = getDomainTrafficSnapshot()
    const entry = snap.entries.find((e) => e.domain === 'handoff.example.com')
    expect(entry).toMatchObject({
      upload: 1200,
      download: 4500,
      connections: 1,
    })
  })

  test('removes zero-byte IP ghost bucket when SNI resolves later', () => {
    const ts1 = new Date(2026, 11, 20, 13, 0, 0).getTime()
    const ts2 = ts1 + 1000
    const dayKey = formatLocalDateKey(ts1)

    ingestConnectionsSnapshot(
      [
        makeConn('zero-sni', {
          upload: 0,
          download: 0,
          metadata: { host: '', sniffHost: '', destinationIP: '142.251.156.9' },
        }),
      ],
      ts1,
    )
    ingestConnectionsSnapshot(
      [
        makeConn('zero-sni', {
          upload: 300,
          download: 900,
          metadata: {
            host: '',
            sniffHost: 'clean.example.com',
            destinationIP: '142.251.156.9',
          },
        }),
      ],
      ts2,
    )

    const dayView = selectDomainTrafficByRange(
      getDomainTrafficSnapshot(),
      `day:${dayKey}`,
      dayKey,
    )
    expect(dayView.entries.map((e) => e.domain)).toEqual(['clean.example.com'])
    expect(dayView.entries[0]).toMatchObject({
      upload: 300,
      download: 900,
      connections: 1,
    })
  })

  test('does not double count daily bytes when a handed-off IP connection resolves SNI', () => {
    const ts = new Date(2026, 11, 20, 14, 0, 0).getTime()
    const dayKey = formatLocalDateKey(ts)

    mergeBackgroundDomainTraffic({
      deltas: [
        {
          date: dayKey,
          domain: '142.251.156.2',
          isIp: true,
          upload: 1000,
          download: 4000,
          proxyUpload: 1000,
          proxyDownload: 4000,
          directUpload: 0,
          directDownload: 0,
          connections: 1,
          lastRoute: 'proxy',
          lastProxy: 'US-01',
          lastSeen: ts,
        },
      ],
      activeBaselines: [
        {
          id: 'handoff-ip-1',
          domain: '142.251.156.2',
          isDirect: false,
          upload: 1000,
          download: 4000,
          dayKey,
          dayUpload: 1000,
          dayDownload: 4000,
        },
      ],
    })

    // Immediately after handoff, SNI resolves with +200/+500 new bytes.
    ingestConnectionsSnapshot(
      [
        makeConn('handoff-ip-1', {
          upload: 1200,
          download: 4500,
          metadata: {
            host: '',
            sniffHost: 'api.example.org',
            destinationIP: '142.251.156.2',
          },
        }),
      ],
      ts + 1000,
    )

    const snap = getDomainTrafficSnapshot()
    const todayView = selectDomainTrafficByRange(snap, 'today', dayKey)
    expect(todayView.totalProxyUpload).toBe(1200)
    expect(todayView.totalProxyDownload).toBe(4500)
    expect(snap.totalProxyUpload).toBe(1200)
    expect(snap.totalProxyDownload).toBe(4500)
  })

  test('does not resurrect cleared bytes in All when SNI resolves after reset', () => {
    const ts1 = new Date(2026, 11, 20, 15, 0, 0).getTime()
    const ts2 = ts1 + 1000
    const dayKey = formatLocalDateKey(ts1)

    ingestConnectionsSnapshot(
      [
        makeConn('reset-sni-1', {
          upload: 1000,
          download: 4000,
          metadata: { host: '', sniffHost: '', destinationIP: '142.251.156.8' },
        }),
      ],
      ts1,
    )
    resetDomainTraffic()

    // Subsequent SNI resolution must only record the post-reset delta (+200/+500).
    ingestConnectionsSnapshot(
      [
        makeConn('reset-sni-1', {
          upload: 1200,
          download: 4500,
          metadata: {
            host: '',
            sniffHost: 'post-reset.example.org',
            destinationIP: '142.251.156.8',
          },
        }),
      ],
      ts2,
    )

    const snap = getDomainTrafficSnapshot()
    const todayView = selectDomainTrafficByRange(snap, 'today', dayKey)
    expect(snap.totalProxyUpload).toBe(200)
    expect(snap.totalProxyDownload).toBe(500)
    expect(todayView.totalProxyUpload).toBe(200)
    expect(todayView.totalProxyDownload).toBe(500)
  })

  test('does not create a 0-byte ghost entry when SNI resolves with zero new bytes after handoff or reset', () => {
    const ts1 = new Date(2026, 11, 20, 16, 0, 0).getTime()
    const ts2 = ts1 + 1000
    const dayKey = formatLocalDateKey(ts1)

    ingestConnectionsSnapshot(
      [
        makeConn('zero-sni-1', {
          upload: 1000,
          download: 4000,
          metadata: { host: '', sniffHost: '', destinationIP: '142.251.156.9' },
        }),
      ],
      ts1,
    )
    resetDomainTraffic()

    // Zero new bytes while SNI arrives should not manufacture an empty 0 B / 0 conn row.
    ingestConnectionsSnapshot(
      [
        makeConn('zero-sni-1', {
          upload: 1000,
          download: 4000,
          metadata: {
            host: '',
            sniffHost: 'ghost.example.org',
            destinationIP: '142.251.156.9',
          },
        }),
      ],
      ts2,
    )

    const snap = getDomainTrafficSnapshot()
    expect(snap.entries).toHaveLength(0)
    expect(selectDomainTrafficByRange(snap, 'today', dayKey).entries).toHaveLength(0)
  })

  test('rejects malformed CIDR prefix strings when matching bypass entries', () => {
    expect(isDomainCoveredByBypass('10.1.2.3', ['10.0.0.0/8'])).toBe(true)
    expect(isDomainCoveredByBypass('10.1.2.3', ['10.0.0.0/8abc'])).toBe(false)
    expect(isDomainCoveredByBypass('10.1.2.3', ['10.0.0.0/8/16'])).toBe(false)
    expect(isDomainCoveredByBypass('fd00::1', ['fd00::/8'])).toBe(true)
    expect(isDomainCoveredByBypass('fd00::1', ['fd00::/8xyz'])).toBe(false)
  })
})
