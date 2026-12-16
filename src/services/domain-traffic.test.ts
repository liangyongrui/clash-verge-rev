import { beforeEach, describe, expect, test } from 'vitest'

import {
  getDomainTrafficSnapshot,
  ingestConnectionsSnapshot,
  isDomainCoveredByBypass,
  mergeBackgroundDomainTraffic,
  resetDomainTraffic,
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
      metadata: { host: '', sniffHost: 'docs.corp.kuaishou.com' },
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

    const ks = snap.entries.find((e) => e.domain === 'docs.corp.kuaishou.com')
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
    mergeBackgroundDomainTraffic([
      {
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
    ])
    expect(getDomainTrafficSnapshot().entries[0]).toMatchObject({
      domain: 'bg.example.com',
      upload: 400,
      download: 900,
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

  test('matches bypass domains cleanly across wildcards, subdomains, and IP/CIDRs', () => {
    expect(
      isDomainCoveredByBypass('docs.corp.kuaishou.com', ['kuaishou.com']),
    ).toBe(true)
    expect(isDomainCoveredByBypass('kuaishou.com.', ['*.kuaishou.com'])).toBe(
      true,
    )
    expect(isDomainCoveredByBypass('notkuaishou.com', ['kuaishou.com'])).toBe(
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
  })
})
