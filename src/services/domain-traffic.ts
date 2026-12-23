import { useCallback, useSyncExternalStore } from 'react'

import type { BackgroundDomainTrafficDrain } from '@/services/cmds'
import {
  APP_PROXY_DNS_OUTBOUND,
  ipMatchesCidr,
  parseIpv4ToInt,
  parseIpv6ToBigInt,
} from '@/utils/app-proxy-bypass'

const STORAGE_KEY = 'clash-verge-domain-traffic-v1'
const MAX_STORED_DOMAINS = 500
const PRUNE_THRESHOLD = 600
const MAX_DAILY_RETENTION_DAYS = 90
const MAX_DOMAINS_PER_DAY = 120
const DAILY_DOMAIN_PRUNE_THRESHOLD = 160
const PERSIST_DEBOUNCE_MS = 5_000
const NOTIFY_THROTTLE_MS = 1_000
const MIDNIGHT_CHECK_INTERVAL_MS = 60_000

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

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

export interface DailyTrafficSummary {
  date: string
  upload: number
  download: number
  proxyUpload: number
  proxyDownload: number
  directUpload: number
  directDownload: number
  connections: number
  domainCount: number
  entries: DomainTrafficEntry[]
}

export interface DomainTrafficSnapshot {
  entries: DomainTrafficEntry[]
  startedAt: number
  todayKey: string
  totalProxyUpload: number
  totalProxyDownload: number
  totalDirectUpload: number
  totalDirectDownload: number
  daily: DailyTrafficSummary[]
}

export type DomainTrafficRange = 'today' | '7d' | '30d' | 'all' | `day:${string}`

export interface DomainTrafficRangeView {
  entries: DomainTrafficEntry[]
  totalProxyUpload: number
  totalProxyDownload: number
  totalDirectUpload: number
  totalDirectDownload: number
  totalConnections: number
  activeDays: number
  selectedDate: string | null
}

interface PersistedDailyBucket {
  date: string
  upload: number
  download: number
  proxyUpload: number
  proxyDownload: number
  directUpload: number
  directDownload: number
  connections: number
  entries: DomainTrafficEntry[]
}

interface PersistedDomainTraffic {
  startedAt: number
  entries: DomainTrafficEntry[]
  daily?: PersistedDailyBucket[]
}

interface InternalDailyBucket {
  date: string
  upload: number
  download: number
  proxyUpload: number
  proxyDownload: number
  directUpload: number
  directDownload: number
  connections: number
  domains: Map<string, DomainTrafficEntry>
}

interface TrackedActiveConn {
  domain: string
  isDirect: boolean
  upload: number
  download: number
  countedAllUpload: number
  countedAllDownload: number
  countedAllConn: boolean
  dayKey: string
  dayUpload: number
  dayDownload: number
  countedDayConn: boolean
}

type Listener = () => void

const IPV4_OR_V6_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]+:[0-9a-f:]+)$/i

const domainMap = new Map<string, DomainTrafficEntry>()
const dailyMap = new Map<string, InternalDailyBucket>()
const seenActive = new Map<string, TrackedActiveConn>()
const listeners = new Set<Listener>()

let startedAt = Date.now()
let cachedSnapshot: DomainTrafficSnapshot | null = null
let dirty = false
let persistTimer: ReturnType<typeof setTimeout> | null = null
let notifyTimer: ReturnType<typeof setTimeout> | null = null
let midnightTimer: ReturnType<typeof setInterval> | null = null
let lastNotifyAt = 0

export function formatLocalDateKey(timestampMs: number): string {
  const date = new Date(timestampMs)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function isValidDateKey(value: string | undefined | null): value is string {
  return typeof value === 'string' && DATE_KEY_RE.test(value)
}

export function parseDomainTrafficRange(
  raw: string | null,
): DomainTrafficRange {
  if (raw === 'today' || raw === '7d' || raw === '30d' || raw === 'all') {
    return raw
  }
  if (raw && raw.startsWith('day:') && isValidDateKey(raw.slice(4))) {
    return raw as DomainTrafficRange
  }
  return 'today'
}

function parseDateKeyToLocalMidday(dayKey: string): Date {
  const [y, m, d] = dayKey.split('-').map((n) => Number.parseInt(n, 10))
  return new Date(y, (m || 1) - 1, d || 1, 12, 0, 0, 0)
}

function shiftDateKey(dayKey: string, offsetDays: number): string {
  const dt = parseDateKeyToLocalMidday(dayKey)
  dt.setDate(dt.getDate() + offsetDays)
  return formatLocalDateKey(dt.getTime())
}

function pruneMapEntries(
  target: Map<string, DomainTrafficEntry>,
  threshold: number,
  cap: number,
) {
  if (target.size <= threshold) return
  const ranked = Array.from(target.values()).sort(
    (a, b) =>
      b.upload + b.download - (a.upload + a.download) || b.lastSeen - a.lastSeen,
  )
  const keep = new Set(ranked.slice(0, cap).map((e) => e.domain))
  for (const key of target.keys()) {
    if (!keep.has(key)) {
      target.delete(key)
    }
  }
}

function pruneDailyBucketsIfNeeded(referenceDayKey: string) {
  if (dailyMap.size <= MAX_DAILY_RETENTION_DAYS) return
  const cutoffKey = shiftDateKey(referenceDayKey, -(MAX_DAILY_RETENTION_DAYS - 1))
  for (const dateKey of dailyMap.keys()) {
    if (dateKey < cutoffKey) {
      dailyMap.delete(dateKey)
    }
  }
  if (dailyMap.size > MAX_DAILY_RETENTION_DAYS) {
    const sortedKeys = Array.from(dailyMap.keys()).sort((a, b) =>
      b.localeCompare(a),
    )
    const keep = new Set(sortedKeys.slice(0, MAX_DAILY_RETENTION_DAYS))
    for (const dateKey of dailyMap.keys()) {
      if (!keep.has(dateKey)) {
        dailyMap.delete(dateKey)
      }
    }
  }
}

function getOrCreateDailyBucket(dayKey: string): InternalDailyBucket {
  let bucket = dailyMap.get(dayKey)
  if (!bucket) {
    bucket = {
      date: dayKey,
      upload: 0,
      download: 0,
      proxyUpload: 0,
      proxyDownload: 0,
      directUpload: 0,
      directDownload: 0,
      connections: 0,
      domains: new Map<string, DomainTrafficEntry>(),
    }
    dailyMap.set(dayKey, bucket)
  }
  return bucket
}

function applyEntryDelta(
  target: Map<string, DomainTrafficEntry>,
  params: {
    domain: string
    isIp: boolean
    isDirect: boolean
    route: 'proxy' | 'direct'
    outbound: string
    now: number
    deltaUp: number
    deltaDown: number
    countNewConn: boolean
  },
) {
  if (!params.countNewConn && params.deltaUp === 0 && params.deltaDown === 0) {
    return
  }
  let entry = target.get(params.domain)
  if (!entry) {
    entry = {
      domain: params.domain,
      isIp: params.isIp,
      upload: 0,
      download: 0,
      proxyUpload: 0,
      proxyDownload: 0,
      directUpload: 0,
      directDownload: 0,
      connections: 0,
      lastRoute: params.route,
      lastProxy: params.outbound || (params.isDirect ? 'DIRECT' : ''),
      lastSeen: params.now,
    }
    target.set(params.domain, entry)
  }

  if (params.countNewConn) {
    entry.connections += 1
  }
  entry.upload += params.deltaUp
  entry.download += params.deltaDown
  if (params.isDirect) {
    entry.directUpload += params.deltaUp
    entry.directDownload += params.deltaDown
  } else {
    entry.proxyUpload += params.deltaUp
    entry.proxyDownload += params.deltaDown
  }
  entry.lastRoute = params.route
  if (params.outbound) {
    entry.lastProxy = params.outbound
  }
  if (params.now >= entry.lastSeen) {
    entry.lastSeen = params.now
  }
}

function subtractFromDomainMap(
  target: Map<string, DomainTrafficEntry>,
  domain: string,
  isDirect: boolean,
  upload: number,
  download: number,
  decrementConn: boolean,
) {
  const oldEntry = target.get(domain)
  if (!oldEntry) return
  oldEntry.upload = Math.max(0, oldEntry.upload - upload)
  oldEntry.download = Math.max(0, oldEntry.download - download)
  if (isDirect) {
    oldEntry.directUpload = Math.max(0, oldEntry.directUpload - upload)
    oldEntry.directDownload = Math.max(0, oldEntry.directDownload - download)
  } else {
    oldEntry.proxyUpload = Math.max(0, oldEntry.proxyUpload - upload)
    oldEntry.proxyDownload = Math.max(0, oldEntry.proxyDownload - download)
  }
  if (decrementConn) {
    oldEntry.connections = Math.max(0, oldEntry.connections - 1)
  }
  if (
    oldEntry.connections === 0 &&
    oldEntry.upload === 0 &&
    oldEntry.download === 0
  ) {
    target.delete(domain)
  }
}

function addDailyDelta(
  dayKey: string,
  params: {
    domain: string
    isIp: boolean
    isDirect: boolean
    route: 'proxy' | 'direct'
    outbound: string
    now: number
    deltaUp: number
    deltaDown: number
    countNewConn: boolean
  },
) {
  if (!params.countNewConn && params.deltaUp === 0 && params.deltaDown === 0) {
    return
  }
  const bucket = getOrCreateDailyBucket(dayKey)
  if (params.countNewConn) {
    bucket.connections += 1
  }
  bucket.upload += params.deltaUp
  bucket.download += params.deltaDown
  if (params.isDirect) {
    bucket.directUpload += params.deltaUp
    bucket.directDownload += params.deltaDown
  } else {
    bucket.proxyUpload += params.deltaUp
    bucket.proxyDownload += params.deltaDown
  }
  applyEntryDelta(bucket.domains, params)
  pruneMapEntries(
    bucket.domains,
    DAILY_DOMAIN_PRUNE_THRESHOLD,
    MAX_DOMAINS_PER_DAY,
  )
}

function subtractDailyDelta(
  dayKey: string,
  domain: string,
  isDirect: boolean,
  upload: number,
  download: number,
  decrementConn: boolean,
) {
  const bucket = dailyMap.get(dayKey)
  if (!bucket) return
  bucket.upload = Math.max(0, bucket.upload - upload)
  bucket.download = Math.max(0, bucket.download - download)
  if (isDirect) {
    bucket.directUpload = Math.max(0, bucket.directUpload - upload)
    bucket.directDownload = Math.max(0, bucket.directDownload - download)
  } else {
    bucket.proxyUpload = Math.max(0, bucket.proxyUpload - upload)
    bucket.proxyDownload = Math.max(0, bucket.proxyDownload - download)
  }
  if (decrementConn) {
    bucket.connections = Math.max(0, bucket.connections - 1)
  }
  subtractFromDomainMap(
    bucket.domains,
    domain,
    isDirect,
    upload,
    download,
    decrementConn,
  )
  if (
    bucket.connections === 0 &&
    bucket.upload === 0 &&
    bucket.download === 0 &&
    bucket.domains.size === 0
  ) {
    dailyMap.delete(dayKey)
  }
}

function hydrateDomainEntry(
  raw: Partial<DomainTrafficEntry>,
  fallbackSeen: number,
): DomainTrafficEntry | null {
  if (!raw || typeof raw.domain !== 'string' || !raw.domain) return null
  return {
    domain: raw.domain,
    isIp: Boolean(raw.isIp),
    upload: Math.max(0, Number(raw.upload) || 0),
    download: Math.max(0, Number(raw.download) || 0),
    proxyUpload: Math.max(0, Number(raw.proxyUpload) || 0),
    proxyDownload: Math.max(0, Number(raw.proxyDownload) || 0),
    directUpload: Math.max(0, Number(raw.directUpload) || 0),
    directDownload: Math.max(0, Number(raw.directDownload) || 0),
    connections: Math.max(0, Number(raw.connections) || 0),
    lastRoute: raw.lastRoute === 'direct' ? 'direct' : 'proxy',
    lastProxy: typeof raw.lastProxy === 'string' ? raw.lastProxy : '',
    lastSeen: Number(raw.lastSeen) || fallbackSeen,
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
        const entry = hydrateDomainEntry(item, startedAt)
        if (entry) {
          domainMap.set(entry.domain, entry)
        }
      }
    }
    if (Array.isArray(parsed.daily)) {
      for (const rawDay of parsed.daily) {
        if (!rawDay || !isValidDateKey(rawDay.date)) continue
        const domains = new Map<string, DomainTrafficEntry>()
        if (Array.isArray(rawDay.entries)) {
          for (const item of rawDay.entries) {
            const entry = hydrateDomainEntry(item, startedAt)
            if (entry) {
              domains.set(entry.domain, entry)
            }
          }
        }
        dailyMap.set(rawDay.date, {
          date: rawDay.date,
          upload: Math.max(0, Number(rawDay.upload) || 0),
          download: Math.max(0, Number(rawDay.download) || 0),
          proxyUpload: Math.max(0, Number(rawDay.proxyUpload) || 0),
          proxyDownload: Math.max(0, Number(rawDay.proxyDownload) || 0),
          directUpload: Math.max(0, Number(rawDay.directUpload) || 0),
          directDownload: Math.max(0, Number(rawDay.directDownload) || 0),
          connections: Math.max(0, Number(rawDay.connections) || 0),
          domains,
        })
      }
      pruneDailyBucketsIfNeeded(formatLocalDateKey(Date.now()))
    }
  } catch {
    // Ignore corrupted storage.
  }
}

loadPersistedState()

function buildSnapshot(): DomainTrafficSnapshot {
  const todayKey = formatLocalDateKey(Date.now())
  if (cachedSnapshot && !dirty && cachedSnapshot.todayKey === todayKey) {
    return cachedSnapshot
  }

  const entries = Array.from(domainMap.values())
    .map((item) => ({ ...item }))
    .sort((a, b) => b.upload + b.download - (a.upload + a.download))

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

  const daily: DailyTrafficSummary[] = Array.from(dailyMap.values())
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((bucket) => {
      const dayEntries = Array.from(bucket.domains.values())
        .map((item) => ({ ...item }))
        .sort((a, b) => b.upload + b.download - (a.upload + a.download))
      return {
        date: bucket.date,
        upload: bucket.upload,
        download: bucket.download,
        proxyUpload: bucket.proxyUpload,
        proxyDownload: bucket.proxyDownload,
        directUpload: bucket.directUpload,
        directDownload: bucket.directDownload,
        connections: bucket.connections,
        domainCount: dayEntries.length,
        entries: dayEntries,
      }
    })

  cachedSnapshot = {
    entries,
    startedAt,
    todayKey,
    totalProxyUpload,
    totalProxyDownload,
    totalDirectUpload,
    totalDirectDownload,
    daily,
  }
  dirty = false
  return cachedSnapshot
}

function buildPersistedPayload(
  snap: DomainTrafficSnapshot,
  maxDays: number,
  maxDomainsPerDay: number,
): PersistedDomainTraffic {
  return {
    startedAt: snap.startedAt,
    entries: snap.entries.slice(0, MAX_STORED_DOMAINS),
    daily: snap.daily.slice(0, maxDays).map((day) => ({
      date: day.date,
      upload: day.upload,
      download: day.download,
      proxyUpload: day.proxyUpload,
      proxyDownload: day.proxyDownload,
      directUpload: day.directUpload,
      directDownload: day.directDownload,
      connections: day.connections,
      entries: day.entries.slice(0, maxDomainsPerDay),
    })),
  }
}

function persistNow() {
  persistTimer = null
  if (typeof window === 'undefined') return
  const snap = buildSnapshot()
  try {
    const payload = buildPersistedPayload(
      snap,
      MAX_DAILY_RETENTION_DAYS,
      MAX_DOMAINS_PER_DAY,
    )
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Retry once with compact retention if storage quota is tight.
    try {
      const compactPayload = buildPersistedPayload(snap, 30, 60)
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(compactPayload))
    } catch {
      // Ignore storage quota errors.
    }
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

function ensureMidnightWatcher() {
  if (midnightTimer || typeof window === 'undefined') return
  midnightTimer = window.setInterval(() => {
    if (listeners.size === 0) return
    const currentDay = formatLocalDateKey(Date.now())
    if (cachedSnapshot && cachedSnapshot.todayKey !== currentDay) {
      dirty = true
      emitListeners()
    }
  }, MIDNIGHT_CHECK_INTERVAL_MS)
}

function shouldSkipConnection(conn: IConnectionsItem): boolean {
  const chains = conn.chains || []
  if (chains.includes(APP_PROXY_DNS_OUTBOUND)) return true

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

export function ingestConnectionsSnapshot(
  connections: IConnectionsItem[],
  now: number = Date.now(),
) {
  const activeIds = new Set<string>()
  const dayKey = formatLocalDateKey(now)
  let changed = false

  for (const conn of connections) {
    activeIds.add(conn.id)

    const upload = Math.max(0, conn.upload || 0)
    const download = Math.max(0, conn.download || 0)
    const prev = seenActive.get(conn.id)

    if (shouldSkipConnection(conn)) {
      seenActive.set(conn.id, {
        domain: '',
        isDirect: false,
        upload,
        download,
        countedAllUpload: 0,
        countedAllDownload: 0,
        countedAllConn: false,
        dayKey,
        dayUpload: 0,
        dayDownload: 0,
        countedDayConn: false,
      })
      continue
    }

    const rawHost = (conn.metadata.host || conn.metadata.sniffHost || '')
      .trim()
      .toLowerCase()
      .replace(/\.+$/, '')
    const rawIp = (conn.metadata.destinationIP || '').trim().toLowerCase()
    const domain = rawHost || rawIp
    if (!domain) {
      seenActive.set(conn.id, {
        domain: '',
        isDirect: false,
        upload,
        download,
        countedAllUpload: 0,
        countedAllDownload: 0,
        countedAllConn: false,
        dayKey,
        dayUpload: 0,
        dayDownload: 0,
        countedDayConn: false,
      })
      continue
    }

    const isIp = !rawHost || IPV4_OR_V6_RE.test(domain)
    const chains = conn.chains || []
    const outbound = chains[0] || ''
    const outboundUpper = outbound.toUpperCase()
    const isDirect = outboundUpper === 'DIRECT' || outboundUpper === 'PASS'
    const route: 'proxy' | 'direct' = isDirect ? 'direct' : 'proxy'

    const newDeltaUp = prev ? Math.max(0, upload - prev.upload) : upload
    const newDeltaDown = prev ? Math.max(0, download - prev.download) : download

    // When TLS/HTTP SNI resolves after an initial IP-only frame, migrate only the bytes and
    // connection count that were actually attributed to the old IP bucket in this session.
    if (prev && prev.domain && prev.domain !== domain) {
      const migratedAllUp = prev.countedAllUpload
      const migratedAllDown = prev.countedAllDownload
      const hasAllContribution =
        migratedAllUp > 0 || migratedAllDown > 0 || prev.countedAllConn
      if (hasAllContribution) {
        subtractFromDomainMap(
          domainMap,
          prev.domain,
          prev.isDirect,
          migratedAllUp,
          migratedAllDown,
          prev.countedAllConn,
        )
      }
      const totalAllUp = migratedAllUp + newDeltaUp
      const totalAllDown = migratedAllDown + newDeltaDown
      applyEntryDelta(domainMap, {
        domain,
        isIp,
        isDirect,
        route,
        outbound,
        now,
        deltaUp: totalAllUp,
        deltaDown: totalAllDown,
        countNewConn: prev.countedAllConn,
      })

      const migratedDayUp = prev.dayUpload
      const migratedDayDown = prev.dayDownload
      const hasDayContribution =
        migratedDayUp > 0 || migratedDayDown > 0 || prev.countedDayConn
      if (hasDayContribution) {
        subtractDailyDelta(
          prev.dayKey,
          prev.domain,
          prev.isDirect,
          migratedDayUp,
          migratedDayDown,
          prev.countedDayConn,
        )
      }

      if (prev.dayKey === dayKey) {
        const totalDayUp = migratedDayUp + newDeltaUp
        const totalDayDown = migratedDayDown + newDeltaDown
        addDailyDelta(dayKey, {
          domain,
          isIp,
          isDirect,
          route,
          outbound,
          now,
          deltaUp: totalDayUp,
          deltaDown: totalDayDown,
          countNewConn: prev.countedDayConn,
        })
        seenActive.set(conn.id, {
          domain,
          isDirect,
          upload,
          download,
          countedAllUpload: totalAllUp,
          countedAllDownload: totalAllDown,
          countedAllConn: prev.countedAllConn,
          dayKey,
          dayUpload: totalDayUp,
          dayDownload: totalDayDown,
          countedDayConn: prev.countedDayConn,
        })
      } else {
        if (hasDayContribution) {
          addDailyDelta(prev.dayKey, {
            domain,
            isIp,
            isDirect: prev.isDirect,
            route: prev.isDirect ? 'direct' : 'proxy',
            outbound,
            now,
            deltaUp: migratedDayUp,
            deltaDown: migratedDayDown,
            countNewConn: prev.countedDayConn,
          })
        }
        if (newDeltaUp > 0 || newDeltaDown > 0) {
          addDailyDelta(dayKey, {
            domain,
            isIp,
            isDirect,
            route,
            outbound,
            now,
            deltaUp: newDeltaUp,
            deltaDown: newDeltaDown,
            countNewConn: true,
          })
          seenActive.set(conn.id, {
            domain,
            isDirect,
            upload,
            download,
            countedAllUpload: totalAllUp,
            countedAllDownload: totalAllDown,
            countedAllConn: prev.countedAllConn,
            dayKey,
            dayUpload: newDeltaUp,
            dayDownload: newDeltaDown,
            countedDayConn: true,
          })
        } else {
          seenActive.set(conn.id, {
            domain,
            isDirect,
            upload,
            download,
            countedAllUpload: totalAllUp,
            countedAllDownload: totalAllDown,
            countedAllConn: prev.countedAllConn,
            dayKey: prev.dayKey,
            dayUpload: migratedDayUp,
            dayDownload: migratedDayDown,
            countedDayConn: prev.countedDayConn,
          })
        }
      }
      changed = true
      continue
    }

    const isNewConn = !prev
    const rolledDay = Boolean(prev && prev.dayKey !== dayKey)

    if (!isNewConn && newDeltaUp === 0 && newDeltaDown === 0) {
      continue
    }

    applyEntryDelta(domainMap, {
      domain,
      isIp,
      isDirect,
      route,
      outbound,
      now,
      deltaUp: newDeltaUp,
      deltaDown: newDeltaDown,
      countNewConn: isNewConn,
    })

    const countNewConnForDay = isNewConn || rolledDay
    const nextDayUp = countNewConnForDay
      ? newDeltaUp
      : (prev?.dayUpload ?? 0) + newDeltaUp
    const nextDayDown = countNewConnForDay
      ? newDeltaDown
      : (prev?.dayDownload ?? 0) + newDeltaDown
    const nextAllUp = (prev?.countedAllUpload ?? 0) + newDeltaUp
    const nextAllDown = (prev?.countedAllDownload ?? 0) + newDeltaDown
    const nextAllConn = Boolean(prev?.countedAllConn || isNewConn)
    const nextDayConn = Boolean(
      (prev && !rolledDay && prev.countedDayConn) || countNewConnForDay,
    )

    addDailyDelta(dayKey, {
      domain,
      isIp,
      isDirect,
      route,
      outbound,
      now,
      deltaUp: newDeltaUp,
      deltaDown: newDeltaDown,
      countNewConn: countNewConnForDay,
    })

    seenActive.set(conn.id, {
      domain,
      isDirect,
      upload,
      download,
      countedAllUpload: nextAllUp,
      countedAllDownload: nextAllDown,
      countedAllConn: nextAllConn,
      dayKey,
      dayUpload: nextDayUp,
      dayDownload: nextDayDown,
      countedDayConn: nextDayConn,
    })
    changed = true
  }

  for (const id of seenActive.keys()) {
    if (!activeIds.has(id)) {
      seenActive.delete(id)
    }
  }

  if (changed) {
    pruneMapEntries(domainMap, PRUNE_THRESHOLD, MAX_STORED_DOMAINS)
    pruneDailyBucketsIfNeeded(dayKey)
    dirty = true
    scheduleNotify()
    schedulePersist()
  }
}

export function mergeBackgroundDomainTraffic(
  payload: BackgroundDomainTrafficDrain,
) {
  const { deltas, activeBaselines = [] } = payload

  // Seed active connection baselines from the Rust lightweight collector with zero
  // frontend-session attribution so surviving connections only accrue post-handoff bytes
  // (even if SNI resolves immediately after reopening the WebView).
  for (const baseline of activeBaselines) {
    if (!baseline.id) continue
    const existing = seenActive.get(baseline.id)
    if (
      !existing ||
      baseline.upload >= existing.upload ||
      baseline.download >= existing.download
    ) {
      seenActive.set(baseline.id, {
        domain: baseline.domain.trim().toLowerCase().replace(/\.+$/, ''),
        isDirect: Boolean(baseline.isDirect),
        upload: Math.max(0, baseline.upload || 0),
        download: Math.max(0, baseline.download || 0),
        countedAllUpload: 0,
        countedAllDownload: 0,
        countedAllConn: false,
        dayKey: isValidDateKey(baseline.dayKey)
          ? baseline.dayKey
          : formatLocalDateKey(Date.now()),
        dayUpload: 0,
        dayDownload: 0,
        countedDayConn: false,
      })
    }
  }

  if (deltas.length === 0) return

  let latestDayKey = formatLocalDateKey(Date.now())

  for (const delta of deltas) {
    const domain = delta.domain.trim().toLowerCase().replace(/\.+$/, '')
    if (!domain) continue

    const upload = Math.max(0, delta.upload || 0)
    const download = Math.max(0, delta.download || 0)
    const proxyUpload = Math.max(0, delta.proxyUpload || 0)
    const proxyDownload = Math.max(0, delta.proxyDownload || 0)
    const directUpload = Math.max(0, delta.directUpload || 0)
    const directDownload = Math.max(0, delta.directDownload || 0)
    const connections = Math.max(0, delta.connections || 0)
    const lastRoute: 'proxy' | 'direct' =
      delta.lastRoute === 'direct' ? 'direct' : 'proxy'
    const lastProxy = delta.lastProxy || ''
    const lastSeen = delta.lastSeen || Date.now()
    const dayKey = isValidDateKey(delta.date)
      ? delta.date
      : formatLocalDateKey(lastSeen)
    if (dayKey > latestDayKey) {
      latestDayKey = dayKey
    }

    const mergeInto = (target: Map<string, DomainTrafficEntry>) => {
      let entry = target.get(domain)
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
          lastRoute,
          lastProxy,
          lastSeen,
        }
        target.set(domain, entry)
      }
      entry.upload += upload
      entry.download += download
      entry.proxyUpload += proxyUpload
      entry.proxyDownload += proxyDownload
      entry.directUpload += directUpload
      entry.directDownload += directDownload
      entry.connections += connections
      if (lastSeen >= entry.lastSeen) {
        entry.lastSeen = lastSeen
        entry.lastRoute = lastRoute
        if (lastProxy) entry.lastProxy = lastProxy
      }
    }

    mergeInto(domainMap)

    const bucket = getOrCreateDailyBucket(dayKey)
    bucket.upload += upload
    bucket.download += download
    bucket.proxyUpload += proxyUpload
    bucket.proxyDownload += proxyDownload
    bucket.directUpload += directUpload
    bucket.directDownload += directDownload
    bucket.connections += connections
    mergeInto(bucket.domains)
    pruneMapEntries(
      bucket.domains,
      DAILY_DOMAIN_PRUNE_THRESHOLD,
      MAX_DOMAINS_PER_DAY,
    )
  }

  pruneMapEntries(domainMap, PRUNE_THRESHOLD, MAX_STORED_DOMAINS)
  pruneDailyBucketsIfNeeded(latestDayKey)
  dirty = true
  persistNow()
  emitListeners()
}

export function resetDomainTraffic(dayKey?: string) {
  if (dayKey && isValidDateKey(dayKey)) {
    const bucket = dailyMap.get(dayKey)
    if (bucket) {
      // Deduct the cleared day's traffic from cumulative totals so "All" remains consistent.
      for (const dayEntry of bucket.domains.values()) {
        const totalEntry = domainMap.get(dayEntry.domain)
        if (!totalEntry) continue
        totalEntry.upload = Math.max(0, totalEntry.upload - dayEntry.upload)
        totalEntry.download = Math.max(
          0,
          totalEntry.download - dayEntry.download,
        )
        totalEntry.proxyUpload = Math.max(
          0,
          totalEntry.proxyUpload - dayEntry.proxyUpload,
        )
        totalEntry.proxyDownload = Math.max(
          0,
          totalEntry.proxyDownload - dayEntry.proxyDownload,
        )
        totalEntry.directUpload = Math.max(
          0,
          totalEntry.directUpload - dayEntry.directUpload,
        )
        totalEntry.directDownload = Math.max(
          0,
          totalEntry.directDownload - dayEntry.directDownload,
        )
        totalEntry.connections = Math.max(
          0,
          totalEntry.connections - dayEntry.connections,
        )
        if (
          totalEntry.upload === 0 &&
          totalEntry.download === 0 &&
          totalEntry.connections === 0
        ) {
          domainMap.delete(dayEntry.domain)
        }
      }
      dailyMap.delete(dayKey)
    }
    for (const active of seenActive.values()) {
      if (active.dayKey === dayKey) {
        active.countedAllUpload = Math.max(
          0,
          active.countedAllUpload - active.dayUpload,
        )
        active.countedAllDownload = Math.max(
          0,
          active.countedAllDownload - active.dayDownload,
        )
        if (active.countedAllUpload === 0 && active.countedAllDownload === 0) {
          active.countedAllConn = false
        }
        active.dayUpload = 0
        active.dayDownload = 0
        active.countedDayConn = false
      }
    }
  } else {
    domainMap.clear()
    dailyMap.clear()
    for (const active of seenActive.values()) {
      active.countedAllUpload = 0
      active.countedAllDownload = 0
      active.countedAllConn = false
      active.dayUpload = 0
      active.dayDownload = 0
      active.countedDayConn = false
    }
    startedAt = Date.now()
  }

  dirty = true
  cachedSnapshot = null
  if (persistTimer && typeof window !== 'undefined') {
    window.clearTimeout(persistTimer)
    persistTimer = null
  }
  persistNow()
  emitListeners()
}

export function getRecentDailySeries(
  snapshot: DomainTrafficSnapshot,
  days: number,
  anchorDateKey: string = snapshot.todayKey,
): DailyTrafficSummary[] {
  const clampedDays = Math.max(1, Math.min(MAX_DAILY_RETENTION_DAYS, days))
  const byDate = new Map<string, DailyTrafficSummary>()
  for (const item of snapshot.daily) {
    byDate.set(item.date, item)
  }

  const series: DailyTrafficSummary[] = []
  for (let offset = clampedDays - 1; offset >= 0; offset -= 1) {
    const dateKey = shiftDateKey(anchorDateKey, -offset)
    const existing = byDate.get(dateKey)
    if (existing) {
      series.push(existing)
    } else {
      series.push({
        date: dateKey,
        upload: 0,
        download: 0,
        proxyUpload: 0,
        proxyDownload: 0,
        directUpload: 0,
        directDownload: 0,
        connections: 0,
        domainCount: 0,
        entries: [],
      })
    }
  }
  return series
}

export function selectDomainTrafficByRange(
  snapshot: DomainTrafficSnapshot,
  range: DomainTrafficRange,
  anchorDateKey: string = snapshot.todayKey,
): DomainTrafficRangeView {
  if (range === 'all') {
    let totalConnections = 0
    for (const item of snapshot.entries) {
      totalConnections += item.connections
    }
    return {
      entries: snapshot.entries,
      totalProxyUpload: snapshot.totalProxyUpload,
      totalProxyDownload: snapshot.totalProxyDownload,
      totalDirectUpload: snapshot.totalDirectUpload,
      totalDirectDownload: snapshot.totalDirectDownload,
      totalConnections,
      activeDays: snapshot.daily.length,
      selectedDate: null,
    }
  }

  if (range === 'today' || range.startsWith('day:')) {
    const targetDate =
      range === 'today' ? anchorDateKey : range.slice('day:'.length)
    const found = snapshot.daily.find((d) => d.date === targetDate)
    if (!found) {
      return {
        entries: [],
        totalProxyUpload: 0,
        totalProxyDownload: 0,
        totalDirectUpload: 0,
        totalDirectDownload: 0,
        totalConnections: 0,
        activeDays: 0,
        selectedDate: targetDate,
      }
    }
    return {
      entries: found.entries,
      totalProxyUpload: found.proxyUpload,
      totalProxyDownload: found.proxyDownload,
      totalDirectUpload: found.directUpload,
      totalDirectDownload: found.directDownload,
      totalConnections: found.connections,
      activeDays: 1,
      selectedDate: targetDate,
    }
  }

  const windowDays = range === '7d' ? 7 : 30
  const cutoffKey = shiftDateKey(anchorDateKey, -(windowDays - 1))
  const aggregated = new Map<string, DomainTrafficEntry>()

  let totalProxyUpload = 0
  let totalProxyDownload = 0
  let totalDirectUpload = 0
  let totalDirectDownload = 0
  let totalConnections = 0
  let activeDays = 0

  for (const day of snapshot.daily) {
    if (day.date < cutoffKey || day.date > anchorDateKey) continue
    if (day.upload + day.download > 0 || day.connections > 0) {
      activeDays += 1
    }
    totalProxyUpload += day.proxyUpload
    totalProxyDownload += day.proxyDownload
    totalDirectUpload += day.directUpload
    totalDirectDownload += day.directDownload
    totalConnections += day.connections

    for (const item of day.entries) {
      const existing = aggregated.get(item.domain)
      if (!existing) {
        aggregated.set(item.domain, { ...item })
      } else {
        existing.upload += item.upload
        existing.download += item.download
        existing.proxyUpload += item.proxyUpload
        existing.proxyDownload += item.proxyDownload
        existing.directUpload += item.directUpload
        existing.directDownload += item.directDownload
        existing.connections += item.connections
        if (item.lastSeen >= existing.lastSeen) {
          existing.lastSeen = item.lastSeen
          existing.lastRoute = item.lastRoute
          if (item.lastProxy) existing.lastProxy = item.lastProxy
        }
      }
    }
  }

  const entries = Array.from(aggregated.values()).sort(
    (a, b) => b.upload + b.download - (a.upload + a.download),
  )

  return {
    entries,
    totalProxyUpload,
    totalProxyDownload,
    totalDirectUpload,
    totalDirectDownload,
    totalConnections,
    activeDays,
    selectedDate: null,
  }
}

export function isDomainCoveredByBypass(
  domain: string,
  bypassDomains: string[],
): boolean {
  const normalized = domain.trim().toLowerCase().replace(/\.+$/, '')
  if (!normalized) return false
  const isIpTarget =
    parseIpv4ToInt(normalized) !== null ||
    parseIpv6ToBigInt(normalized) !== null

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
  ensureMidnightWatcher()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && typeof window !== 'undefined') {
      if (midnightTimer) {
        window.clearInterval(midnightTimer)
        midnightTimer = null
      }
      if (notifyTimer) {
        window.clearTimeout(notifyTimer)
        notifyTimer = null
      }
    }
  }
}

export const getDomainTrafficSnapshot = () => buildSnapshot()

export function useDomainTraffic() {
  const snapshot = useSyncExternalStore(
    subscribe,
    getDomainTrafficSnapshot,
    getDomainTrafficSnapshot,
  )
  const reset = useCallback((dayKey?: string) => {
    resetDomainTraffic(dayKey)
  }, [])

  return {
    ...snapshot,
    reset,
  }
}
