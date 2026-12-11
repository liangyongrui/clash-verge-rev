import { useCallback, useSyncExternalStore } from 'react'

const STORAGE_KEY = 'clash-verge-domain-traffic-v1'
const MAX_STORED_DOMAINS = 500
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
  upload: number
  download: number
}

type Listener = () => void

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
      seenActive.set(conn.id, { upload, download })
      continue
    }

    const rawHost = (conn.metadata.host || conn.metadata.sniffHost || '')
      .trim()
      .toLowerCase()
      .replace(/\.+$/, '')
    const rawIp = (conn.metadata.destinationIP || '').trim().toLowerCase()
    const domain = rawHost || rawIp
    if (!domain) {
      seenActive.set(conn.id, { upload, download })
      continue
    }

    const isIp = !rawHost || IPV4_OR_V6_RE.test(domain)
    const chains = conn.chains || []
    const outbound = chains[0] || ''
    const isDirect = outbound.toUpperCase() === 'DIRECT'
    const route: 'proxy' | 'direct' = isDirect ? 'direct' : 'proxy'

    const deltaUp = prev ? Math.max(0, upload - prev.upload) : upload
    const deltaDown = prev ? Math.max(0, download - prev.download) : download
    const isNewConn = !prev

    seenActive.set(conn.id, { upload, download })

    if (!isNewConn && deltaUp === 0 && deltaDown === 0) {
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

    if (isNewConn) {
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
    dirty = true
    scheduleNotify()
    schedulePersist()
  }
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
  for (const raw of bypassDomains) {
    const rule = raw.trim().toLowerCase().replace(/^\*\.|^\+\.|^\.+|\.+$/g, '')
    if (!rule || rule.includes('/')) continue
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
