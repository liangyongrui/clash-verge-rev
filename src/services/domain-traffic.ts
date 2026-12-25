import { useCallback, useMemo } from 'react'

import {
  type DailyTrafficSummary,
  type DomainTrafficEntry,
  type DomainTrafficSnapshot,
  type LegacyDomainTrafficImport,
  getDomainTrafficSnapshot as fetchRustDomainTrafficSnapshot,
  importLegacyDomainTraffic,
  resetDomainTrafficCmd,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { setCacheData, useQuery } from '@/services/query-client'
import {
  ipMatchesCidr,
  parseIpv4ToInt,
  parseIpv6ToBigInt,
} from '@/utils/app-proxy-bypass'

export type { DailyTrafficSummary, DomainTrafficEntry, DomainTrafficSnapshot }

const LEGACY_STORAGE_KEY = 'clash-verge-domain-traffic-v1'
const MAX_DAILY_RETENTION_DAYS = 90
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

const DOMAIN_TRAFFIC_QUERY_KEY = ['getDomainTrafficSnapshot'] as const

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

function sanitizeLegacyEntry(
  raw: Partial<DomainTrafficEntry>,
  fallbackSeen: number,
): DomainTrafficEntry | null {
  if (!raw || typeof raw.domain !== 'string' || !raw.domain.trim()) return null
  return {
    domain: raw.domain.trim(),
    isIp: Boolean(raw.isIp),
    upload: Math.max(0, Math.floor(Number(raw.upload) || 0)),
    download: Math.max(0, Math.floor(Number(raw.download) || 0)),
    proxyUpload: Math.max(0, Math.floor(Number(raw.proxyUpload) || 0)),
    proxyDownload: Math.max(0, Math.floor(Number(raw.proxyDownload) || 0)),
    directUpload: Math.max(0, Math.floor(Number(raw.directUpload) || 0)),
    directDownload: Math.max(0, Math.floor(Number(raw.directDownload) || 0)),
    connections: Math.max(0, Math.floor(Number(raw.connections) || 0)),
    lastRoute: raw.lastRoute === 'direct' ? 'direct' : 'proxy',
    lastProxy: typeof raw.lastProxy === 'string' ? raw.lastProxy : '',
    lastSeen: Math.max(0, Math.floor(Number(raw.lastSeen) || fallbackSeen)),
  }
}

/**
 * Parses legacy `localStorage` domain traffic payload for one-time migration into
 * the authoritative Rust ledger. Returns `null` when empty or malformed.
 */
export function parseLegacyDomainTrafficJson(
  rawJson: string | null,
): LegacyDomainTrafficImport | null {
  if (!rawJson) return null
  try {
    const parsed = JSON.parse(rawJson) as {
      startedAt?: unknown
      entries?: Partial<DomainTrafficEntry>[]
      daily?: Array<
        Partial<DailyTrafficSummary> & {
          entries?: Partial<DomainTrafficEntry>[]
        }
      >
    }
    const startedAt =
      typeof parsed.startedAt === 'number' && parsed.startedAt > 0
        ? Math.floor(parsed.startedAt)
        : 0
    const entries: DomainTrafficEntry[] = []
    if (Array.isArray(parsed.entries)) {
      for (const item of parsed.entries) {
        const clean = sanitizeLegacyEntry(item, startedAt)
        if (clean) entries.push(clean)
      }
    }
    const daily: DailyTrafficSummary[] = []
    if (Array.isArray(parsed.daily)) {
      for (const rawDay of parsed.daily) {
        if (!rawDay || !isValidDateKey(rawDay.date)) continue
        const dayEntries: DomainTrafficEntry[] = []
        if (Array.isArray(rawDay.entries)) {
          for (const item of rawDay.entries) {
            const clean = sanitizeLegacyEntry(item, startedAt)
            if (clean) dayEntries.push(clean)
          }
        }
        daily.push({
          date: rawDay.date,
          upload: Math.max(0, Math.floor(Number(rawDay.upload) || 0)),
          download: Math.max(0, Math.floor(Number(rawDay.download) || 0)),
          proxyUpload: Math.max(0, Math.floor(Number(rawDay.proxyUpload) || 0)),
          proxyDownload: Math.max(
            0,
            Math.floor(Number(rawDay.proxyDownload) || 0),
          ),
          directUpload: Math.max(
            0,
            Math.floor(Number(rawDay.directUpload) || 0),
          ),
          directDownload: Math.max(
            0,
            Math.floor(Number(rawDay.directDownload) || 0),
          ),
          connections: Math.max(0, Math.floor(Number(rawDay.connections) || 0)),
          domainCount: dayEntries.length,
          entries: dayEntries,
        })
      }
    }
    if (entries.length === 0 && daily.length === 0) return null
    return { startedAt, entries, daily }
  } catch {
    return null
  }
}

let legacyMigrationPromise: Promise<void> | null = null

async function migrateLegacyStorageOnce(): Promise<void> {
  if (typeof window === 'undefined') return
  if (!legacyMigrationPromise) {
    legacyMigrationPromise = (async () => {
      try {
        const raw = window.localStorage.getItem(LEGACY_STORAGE_KEY)
        if (!raw) return
        const payload = parseLegacyDomainTrafficJson(raw)
        if (!payload) {
          window.localStorage.removeItem(LEGACY_STORAGE_KEY)
          return
        }
        const res = await mutate(() => importLegacyDomainTraffic(payload), {
          id: 'import-legacy-domain-traffic',
          errorNotice: false,
        })
        if (res.ok) {
          window.localStorage.removeItem(LEGACY_STORAGE_KEY)
        }
      } catch {
        // Ignore migration errors so fresh Rust snapshots still load.
      }
    })()
  }
  return legacyMigrationPromise
}

export async function fetchDomainTrafficSnapshot(): Promise<DomainTrafficSnapshot> {
  await migrateLegacyStorageOnce()
  return fetchRustDomainTrafficSnapshot()
}

export function resetLegacyMigrationStateForTest() {
  legacyMigrationPromise = null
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

export function useDomainTraffic() {
  const { data } = useQuery({
    queryKey: DOMAIN_TRAFFIC_QUERY_KEY,
    queryFn: fetchDomainTrafficSnapshot,
    staleTime: 1000,
    refetchOnWindowFocus: true,
  })

  const snapshot = useMemo<DomainTrafficSnapshot>(
    () =>
      data ?? {
        entries: [],
        startedAt: Date.now(),
        todayKey: formatLocalDateKey(Date.now()),
        totalProxyUpload: 0,
        totalProxyDownload: 0,
        totalDirectUpload: 0,
        totalDirectDownload: 0,
        daily: [],
      },
    [data],
  )

  const reset = useCallback((dayKey?: string) => {
    void mutate(() => resetDomainTrafficCmd(dayKey ?? null), {
      id: 'reset-domain-traffic',
      onFulfilled: (next) => {
        void setCacheData(DOMAIN_TRAFFIC_QUERY_KEY, next)
      },
    }).catch(() => {
      // Error notice is already emitted by `mutate`.
    })
  }, [])

  return {
    ...snapshot,
    reset,
  }
}
