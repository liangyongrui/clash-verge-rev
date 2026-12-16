import { useCallback, useSyncExternalStore } from 'react'

import type { BackgroundDomainTrafficDelta } from '@/services/cmds'

const STORAGE_KEY = 'clash-verge-domain-traffic-v1'
const MAX_STORED_DOMAINS = 500
const PRUNE_THRESHOLD = 600
const PERSIST_DEBOUNCE_MS = 5_000
const NOTIFY_THROTTLE_MS = 1_000

export interface DomainTrafficEntry {
  domain: string
  isIp: boolean
  upload: number
  download: number
  proxyUpload: number
  proxyDownload: number
  directUpload: number
  directDownload: number
  connections: number
  lastRoute: 'proxy' | 'direct'
  lastProxy: string
  lastSeen: number
}

export interface DomainTrafficSnapshot {
  entries: DomainTrafficEntry[]
  startedAt: number
  totalProxyUpload: number
  totalProxyDownload: number
  totalDirectUpload: number
  totalDirectDownload: number
}

interface PersistedDomainTraffic {
  startedAt: number
  entries: DomainTrafficEntry[]
}

interface TrackedActiveConn {
  domain: string
  isDirect: boolean
  upload: number
  download: number
}

type Listener = () => void

const IPV4_RE =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const IPV4_OR_V6_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]+:[0-9a-f:]+)$/i

const domainMap = new Map<string, DomainTrafficEntry>()
const seenActive = new Map<string, TrackedActiveConn>()
const listeners = new Set<Listener>()

let startedAt = Date.now()
let cachedSnapshot: DomainTrafficSnapshot | null = null
let dirty = false
let persistTimer: ReturnType<typeof setTimeout> | null = null
let notifyTimer: ReturnType<typeof setTimeout> | null = null
let lastNotifyAt = 0

function parseIpv4(ip: string): number | null {
  if (!IPV4_RE.test(ip)) return null
  const parts = ip.split('.').map((part) => Number.parseInt(part, 10))
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  )
}

function parseIpv6(ip: string): bigint | null {
  if (!ip.includes(':') || /[^0-9a-f:]/i.test(ip)) return null
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const groups =
    halves.length === 1
      ? left
      : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  if (groups.length !== 8) return null
  let value = 0n
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null
    value = (value << 16n) | BigInt(Number.parseInt(group, 16))
  }
  return value
}

function ipMatchesCidr(ip: string, cidr: string): boolean {
  const [netStr, prefixStr, extra] = cidr.split('/')
  if (extra !== undefined || !netStr || !prefixStr || !/^\d+$/.test(prefixStr)) {
    return false
  }
  const prefix = Number.parseInt(prefixStr, 10)

  const ipV4 = parseIpv4(ip)
  if (ipV4 !== null) {
    const netV4 = parseIpv4(netStr)
    if (netV4 === null || prefix < 0 || prefix > 32) return false
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    return ((ipV4 & mask) >>> 0) === ((netV4 & mask) >>> 0)
  }

  const ipV6 = parseIpv6(ip)
  if (ipV6 !== null) {
    const netV6 = parseIpv6(netStr)
    if (netV6 === null || prefix < 0 || prefix > 128) return false
    const allOnes = (1n << 128n) - 1n
    const mask =
      prefix === 0 ? 0n : (allOnes << BigInt(128 - prefix)) & allOnes
    return (ipV6 & mask) === (netV6 & mask)
  }

  return false
}

function pruneDomainMapIfNeeded() {
  if (domainMap.size <= PRUNE_THRESHOLD) return
  const ranked = Array.from(domainMap.values()).sort(
    (a, b) =>
      b.upload + b.download - (a.upload + a.download) || b.lastSeen - a.lastSeen,
  )
  const keep = new Set(ranked.slice(0, MAX_STORED_DOMAINS).map((e) => e.domain))
  for (const key of domainMap.keys()) {
    if (!keep.has(key)) {
      domainMap.delete(key)
    }
  }
}

function loadPersistedState() {
  if (typeof window === 'undefined') return
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Partial<PersistedDomainTraffic>
    if (typeof parsed.startedAt === 'number' && parsed.startedAt > 0) {
      startedAt = parsed.startedAt
    }
    if (Array.isArray(parsed.entries)) {
      for (const item of parsed.entries) {
        if (!item || typeof item.domain !== 'string' || !item.domain) continue
        domainMap.set(item.domain, {
          domain: item.domain,
          isIp: Boolean(item.isIp),
          upload: Number(item.upload) || 0,
          download: Number(item.download) || 0,
          proxyUpload: Number(item.proxyUpload) || 0,
          proxyDownload: Number(item.proxyDownload) || 0,
          directUpload: Number(item.directUpload) || 0,
          directDownload: Number(item.directDownload) || 0,
          connections: Number(item.connections) || 0,
          lastRoute: item.lastRoute === 'direct' ? 'direct' : 'proxy',
          lastProxy: typeof item.lastProxy === 'string' ? item.lastProxy : '',
          lastSeen: Number(item.lastSeen) || startedAt,
        })
      }
    }
  } catch {
    // Ignore corrupted storage.
  }
}

loadPersistedState()

function buildSnapshot(): DomainTrafficSnapshot {
  if (cachedSnapshot && !dirty) return cachedSnapshot

  const entries = Array.from(domainMap.values()).sort(
    (a, b) => b.upload + b.download - (a.upload + a.download),
  )

  let totalProxyUpload = 0
  let totalProxyDownload = 0
  let totalDirectUpload = 0
  let totalDirectDownload = 0

  for (const item of entries) {
    totalProxyUpload += item.proxyUpload
    totalProxyDownload += item.proxyDownload
    totalDirectUpload += item.directUpload
    totalDirectDownload += item.directDownload
  }

  cachedSnapshot = {
    entries,
    startedAt,
    totalProxyUpload,
    totalProxyDownload,
    totalDirectUpload,
    totalDirectDownload,
  }
  dirty = false
  return cachedSnapshot
}

function persistNow() {
  persistTimer = null
  if (typeof window === 'undefined') return
  try {
    const snap = buildSnapshot()
    const payload: PersistedDomainTraffic = {
      startedAt: snap.startedAt,
      entries: snap.entries.slice(0, MAX_STORED_DOMAINS),
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Ignore storage quota errors.
  }
}

function schedulePersist() {
  if (persistTimer || typeof window === 'undefined') return
  persistTimer = window.setTimeout(persistNow, PERSIST_DEBOUNCE_MS)
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (persistTimer) {
      window.clearTimeout(persistTimer)
      persistNow()
    }
  })
}

function emitListeners() {
  notifyTimer = null
  lastNotifyAt = Date.now()
  if (listeners.size === 0) return
  buildSnapshot()
  listeners.forEach((listener) => listener())
}

function scheduleNotify() {
  if (listeners.size === 0) return
  if (notifyTimer) return
  const elapsed = Date.now() - lastNotifyAt
  if (elapsed >= NOTIFY_THROTTLE_MS) {
    emitListeners()
    return
  }
  notifyTimer = window.setTimeout(emitListeners, NOTIFY_THROTTLE_MS - elapsed)
}

function shouldSkipConnection(conn: IConnectionsItem): boolean {
  const chains = conn.chains || []
  if (chains.includes('__tunless_dns__')) return true

  const outbound = (chains[0] || '').toUpperCase()
  if (outbound === 'REJECT' || outbound === 'REJECT-DROP') return true

  const host = (conn.metadata.host || conn.metadata.sniffHost || '').trim()
  const destIp = (conn.metadata.destinationIP || '').trim()
  const destPort = String(conn.metadata.destinationPort || '')
  if (
    !host &&
    !conn.rule &&
    destPort === '443' &&
    (destIp === '1.1.1.1' || destIp === '8.8.8.8')
  ) {
    return true
  }

  return false
}

export function ingestConnectionsSnapshot(connections: IConnectionsItem[]) {
  const activeIds = new Set<string>()
  const now = Date.now()
  let changed = false

  for (const conn of connections) {
    activeIds.add(conn.id)

    const upload = Math.max(0, conn.upload || 0)
    const download = Math.max(0, conn.download || 0)
    const prev = seenActive.get(conn.id)

    if (shouldSkipConnection(conn)) {
      seenActive.set(conn.id, { domain: '', isDirect: false, upload, download })
      continue
    }

    const rawHost = (conn.metadata.host || conn.metadata.sniffHost || '')
      .trim()
      .toLowerCase()
      .replace(/\.+$/, '')
    const rawIp = (conn.metadata.destinationIP || '').trim().toLowerCase()
    const domain = rawHost || rawIp
    if (!domain) {
      seenActive.set(conn.id, { domain: '', isDirect: false, upload, download })
      continue
    }

    const isIp = !rawHost || IPV4_OR_V6_RE.test(domain)
    const chains = conn.chains || []
    const outbound = chains[0] || ''
    const outboundUpper = outbound.toUpperCase()
    const isDirect = outboundUpper === 'DIRECT' || outboundUpper === 'PASS'
    const route: 'proxy' | 'direct' = isDirect ? 'direct' : 'proxy'

    let deltaUp = prev ? Math.max(0, upload - prev.upload) : upload
    let deltaDown = prev ? Math.max(0, download - prev.download) : download
    let countNewConn = !prev

    // When TLS/HTTP SNI resolves after an initial IP-only frame, migrate the prior bytes
    // and connection count from the IP bucket into the resolved domain bucket.
    if (prev && prev.domain && prev.domain !== domain) {
      const oldEntry = domainMap.get(prev.domain)
      if (oldEntry) {
        oldEntry.upload = Math.max(0, oldEntry.upload - prev.upload)
        oldEntry.download = Math.max(0, oldEntry.download - prev.download)
        if (prev.isDirect) {
          oldEntry.directUpload = Math.max(
            0,
            oldEntry.directUpload - prev.upload,
          )
          oldEntry.directDownload = Math.max(
            0,
            oldEntry.directDownload - prev.download,
          )
        } else {
          oldEntry.proxyUpload = Math.max(0, oldEntry.proxyUpload - prev.upload)
          oldEntry.proxyDownload = Math.max(
            0,
            oldEntry.proxyDownload - prev.download,
          )
        }
        oldEntry.connections = Math.max(0, oldEntry.connections - 1)
        if (
          oldEntry.connections === 0 &&
          oldEntry.upload === 0 &&
          oldEntry.download === 0
        ) {
          domainMap.delete(prev.domain)
        }
      }
      deltaUp = upload
      deltaDown = download
      countNewConn = true
    }

    seenActive.set(conn.id, { domain, isDirect, upload, download })

    if (!countNewConn && deltaUp === 0 && deltaDown === 0) {
      continue
    }

    let entry = domainMap.get(domain)
    if (!entry) {
      entry = {
        domain,
        isIp,
        upload: 0,
        download: 0,
        proxyUpload: 0,
        proxyDownload: 0,
        directUpload: 0,
        directDownload: 0,
        connections: 0,
        lastRoute: route,
        lastProxy: outbound || (isDirect ? 'DIRECT' : ''),
        lastSeen: now,
      }
      domainMap.set(domain, entry)
    }

    if (countNewConn) {
      entry.connections += 1
    }
    entry.upload += deltaUp
    entry.download += deltaDown
    if (isDirect) {
      entry.directUpload += deltaUp
      entry.directDownload += deltaDown
    } else {
      entry.proxyUpload += deltaUp
      entry.proxyDownload += deltaDown
    }
    entry.lastRoute = route
    if (outbound) {
      entry.lastProxy = outbound
    }
    entry.lastSeen = now
    changed = true
  }

  for (const id of seenActive.keys()) {
    if (!activeIds.has(id)) {
      seenActive.delete(id)
    }
  }

  if (changed) {
    pruneDomainMapIfNeeded()
    dirty = true
    scheduleNotify()
    schedulePersist()
  }
}

export function mergeBackgroundDomainTraffic(
  deltas: BackgroundDomainTrafficDelta[],
) {
  if (deltas.length === 0) return

  for (const delta of deltas) {
    const domain = delta.domain.trim().toLowerCase().replace(/\.+$/, '')
    if (!domain) continue
    let entry = domainMap.get(domain)
    if (!entry) {
      entry = {
        domain,
        isIp: Boolean(delta.isIp),
        upload: 0,
        download: 0,
        proxyUpload: 0,
        proxyDownload: 0,
        directUpload: 0,
        directDownload: 0,
        connections: 0,
        lastRoute: delta.lastRoute === 'direct' ? 'direct' : 'proxy',
        lastProxy: delta.lastProxy || '',
        lastSeen: delta.lastSeen || Date.now(),
      }
      domainMap.set(domain, entry)
    }
    entry.upload += Math.max(0, delta.upload || 0)
    entry.download += Math.max(0, delta.download || 0)
    entry.proxyUpload += Math.max(0, delta.proxyUpload || 0)
    entry.proxyDownload += Math.max(0, delta.proxyDownload || 0)
    entry.directUpload += Math.max(0, delta.directUpload || 0)
    entry.directDownload += Math.max(0, delta.directDownload || 0)
    entry.connections += Math.max(0, delta.connections || 0)
    if (delta.lastSeen >= entry.lastSeen) {
      entry.lastSeen = delta.lastSeen
      entry.lastRoute = delta.lastRoute === 'direct' ? 'direct' : 'proxy'
      if (delta.lastProxy) entry.lastProxy = delta.lastProxy
    }
  }

  pruneDomainMapIfNeeded()
  dirty = true
  persistNow()
  emitListeners()
}

export function resetDomainTraffic() {
  domainMap.clear()
  startedAt = Date.now()
  dirty = true
  cachedSnapshot = null
  if (persistTimer && typeof window !== 'undefined') {
    window.clearTimeout(persistTimer)
    persistTimer = null
  }
  persistNow()
  emitListeners()
}

export function isDomainCoveredByBypass(
  domain: string,
  bypassDomains: string[],
): boolean {
  const normalized = domain.trim().toLowerCase().replace(/\.+$/, '')
  if (!normalized) return false
  const isIpTarget =
    parseIpv4(normalized) !== null || parseIpv6(normalized) !== null

  for (const raw of bypassDomains) {
    const rule = raw
      .trim()
      .toLowerCase()
      .replace(/^(?:\*\.|\+\.|\.)+/, '')
      .replace(/\.+$/, '')
    if (!rule) continue

    if (isIpTarget) {
      if (rule.includes('/')) {
        if (ipMatchesCidr(normalized, rule)) return true
      } else if (rule === normalized) {
        return true
      }
      continue
    }

    if (rule.includes('/')) continue
    if (normalized === rule || normalized.endsWith(`.${rule}`)) {
      return true
    }
  }
  return false
}

const subscribe = (listener: Listener) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const getDomainTrafficSnapshot = () => buildSnapshot()

export function useDomainTraffic() {
  const snapshot = useSyncExternalStore(
    subscribe,
    getDomainTrafficSnapshot,
    getDomainTrafficSnapshot,
  )
  const reset = useCallback(() => {
    resetDomainTraffic()
  }, [])

  return {
    ...snapshot,
    reset,
  }
}
