import type { InstalledAppInfo } from '@/services/bindings'

const APP_PROXY_DNS_OUTBOUND = '__tunless_dns__'
const APP_PROXY_OUTBOUND_ALIAS = '__tunless_outbound__'

export function isInternalAppProxyGroup(name?: string | null): boolean {
  return name === APP_PROXY_DNS_OUTBOUND || name === APP_PROXY_OUTBOUND_ALIAS
}

export function formatAppDisplayName(entry: string): string {
  const trimmed = entry.replace(/\/+$/, '')
  const base = trimmed.split('/').pop() || trimmed
  return base.endsWith('.app') ? base.slice(0, -4) : base
}

const IPV4_SEGMENT = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const IPV4_RE = new RegExp(
  `^${IPV4_SEGMENT}\\.${IPV4_SEGMENT}\\.${IPV4_SEGMENT}\\.${IPV4_SEGMENT}$`,
)
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function isValidIpv6(value: string): boolean {
  if (!value.includes(':') || /[^0-9a-f:.]/i.test(value)) return false
  const parts = value.split('::')
  if (parts.length > 2) return false
  const left = parts[0] ? parts[0].split(':') : []
  const right = parts[1] ? parts[1].split(':') : []
  const groups = [...left, ...right]
  if (parts.length === 1 && groups.length !== 8) return false
  if (parts.length === 2 && groups.length >= 8) return false
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))
}

export function parseIpv4ToInt(ip: string): number | null {
  if (!IPV4_RE.test(ip)) return null
  const parts = ip.split('.')
  let result = 0
  for (const part of parts) {
    result = ((result << 8) | Number.parseInt(part, 10)) >>> 0
  }
  return result
}

export function parseIpv6ToBigInt(ip: string): bigint | null {
  const lower = ip.toLowerCase()
  if (!isValidIpv6(lower)) return null
  const halves = lower.split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const fillCount = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (fillCount < 0) return null
  const groups = [...left, ...Array<string>(fillCount).fill('0'), ...right]
  if (groups.length !== 8) return null
  let value = 0n
  for (const group of groups) {
    value = (value << 16n) | BigInt(Number.parseInt(group || '0', 16))
  }
  return value
}

export function ipMatchesCidr(ip: string, cidr: string): boolean {
  const slashIdx = cidr.indexOf('/')
  const net = slashIdx === -1 ? cidr : cidr.slice(0, slashIdx)
  const prefixStr = slashIdx === -1 ? null : cidr.slice(slashIdx + 1)
  if (prefixStr !== null && !/^\d+$/.test(prefixStr)) return false

  const ipV4 = parseIpv4ToInt(ip)
  const netV4 = parseIpv4ToInt(net)
  if (ipV4 !== null && netV4 !== null) {
    const prefix = prefixStr === null ? 32 : Number.parseInt(prefixStr, 10)
    if (!Number.isFinite(prefix) || prefix < 0 || prefix > 32) return false
    if (prefix === 0) return true
    const mask = (0xffffffff << (32 - prefix)) >>> 0
    return (ipV4 & mask) === (netV4 & mask)
  }

  const ipV6 = parseIpv6ToBigInt(ip)
  const netV6 = parseIpv6ToBigInt(net)
  if (ipV6 !== null && netV6 !== null) {
    const prefix = prefixStr === null ? 128 : Number.parseInt(prefixStr, 10)
    if (!Number.isFinite(prefix) || prefix < 0 || prefix > 128) return false
    if (prefix === 0) return true
    const shift = BigInt(128 - prefix)
    return ipV6 >> shift === netV6 >> shift
  }

  return false
}

export function normalizeBypassEntry(raw: string): string | null {
  let value = raw.trim()
  if (!value) return null

  value = value.replace(/^https?:\/\//i, '')

  const atIdx = value.indexOf('@')
  const slashIdx = value.indexOf('/')
  if (atIdx !== -1 && (slashIdx === -1 || atIdx < slashIdx)) {
    value = value.slice(atIdx + 1)
  }

  let isCidrCandidate = false
  if (slashIdx !== -1) {
    const firstSlash = value.indexOf('/')
    const addr = value.slice(0, firstSlash)
    const prefix = value.slice(firstSlash + 1)
    if (
      /^\d+$/.test(prefix) &&
      (IPV4_RE.test(addr) || isValidIpv6(addr))
    ) {
      isCidrCandidate = true
    }
  }

  if (!isCidrCandidate) {
    const cutIdx = value.search(/[/?#]/)
    if (cutIdx !== -1) {
      value = value.slice(0, cutIdx)
    }
  }

  if (value.startsWith('[')) {
    const endBracket = value.indexOf(']')
    if (endBracket !== -1) {
      value = value.slice(1, endBracket)
    }
  } else if (!isCidrCandidate) {
    const colons = value.split(':')
    if (colons.length === 2 && /^\d+$/.test(colons[1])) {
      value = colons[0]
    }
  }

  value = value
    .trim()
    .replace(/^(?:\*\.|\+\.|\.)+/, '')
    .replace(/\.+$/, '')
    .toLowerCase()

  if (!value) return null

  if (value.includes('/')) {
    const [addr, prefixStr, extra] = value.split('/')
    if (extra !== undefined || !/^\d+$/.test(prefixStr)) return null
    const prefix = Number.parseInt(prefixStr, 10)
    if (IPV4_RE.test(addr) && prefix >= 0 && prefix <= 32) {
      return `${addr}/${prefix}`
    }
    if (isValidIpv6(addr) && prefix >= 0 && prefix <= 128) {
      return `${addr}/${prefix}`
    }
    return null
  }

  if (IPV4_RE.test(value)) {
    return `${value}/32`
  }
  if (isValidIpv6(value)) {
    return `${value}/128`
  }

  if (value.length > 253) return null
  const labels = value.split('.')
  if (labels.every((label) => DOMAIN_LABEL_RE.test(label))) {
    return value
  }
  return null
}

export function parseBypassEntries(raw: string): {
  valid: string[]
  invalid: string[]
} {
  const tokens = raw
    .split(/[\s,;，；]+/)
    .map((t) => t.trim())
    .filter(Boolean)

  const valid: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()

  for (const token of tokens) {
    const normalized = normalizeBypassEntry(token)
    if (normalized) {
      if (!seen.has(normalized)) {
        seen.add(normalized)
        valid.push(normalized)
      }
    } else {
      invalid.push(token)
    }
  }

  return { valid, invalid }
}

export function resolveAppPathInput(
  rawInput: string,
  installedApps: readonly InstalledAppInfo[],
): string {
  const raw = rawInput.trim()
  if (!raw) return ''
  const matched = installedApps.find(
    (app) => app.path === raw || app.name.toLowerCase() === raw.toLowerCase(),
  )
  return (matched ? matched.path : raw).replace(/\/+$/, '')
}

export function mergeUniqueEntries(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const seen = new Set(existing)
  const next = [...existing]
  for (const item of incoming) {
    if (item && !seen.has(item)) {
      seen.add(item)
      next.push(item)
    }
  }
  return next
}
