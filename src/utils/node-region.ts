import { classifyDelay, DEFAULT_DELAY_TIMEOUT } from '@/utils/delay'
import type { OutboundNodeOption } from '@/utils/node-filter-sort'

const COUNTRY_NAMES: Record<string, { zh: string; en: string }> = {
  JP: { zh: '日本', en: 'Japan' },
  US: { zh: '美国', en: 'United States' },
  SG: { zh: '新加坡', en: 'Singapore' },
  HK: { zh: '香港', en: 'Hong Kong' },
  TW: { zh: '台湾', en: 'Taiwan' },
  DE: { zh: '德国', en: 'Germany' },
  GB: { zh: '英国', en: 'United Kingdom' },
  KR: { zh: '韩国', en: 'South Korea' },
  SE: { zh: '瑞典', en: 'Sweden' },
  MO: { zh: '澳门', en: 'Macau' },
  TH: { zh: '泰国', en: 'Thailand' },
  TR: { zh: '土耳其', en: 'Turkey' },
  CA: { zh: '加拿大', en: 'Canada' },
  AU: { zh: '澳大利亚', en: 'Australia' },
  FR: { zh: '法国', en: 'France' },
  NL: { zh: '荷兰', en: 'Netherlands' },
  IN: { zh: '印度', en: 'India' },
  RU: { zh: '俄罗斯', en: 'Russia' },
  MY: { zh: '马来西亚', en: 'Malaysia' },
  VN: { zh: '越南', en: 'Vietnam' },
  CH: { zh: '瑞士', en: 'Switzerland' },
  IT: { zh: '意大利', en: 'Italy' },
  ES: { zh: '西班牙', en: 'Spain' },
  BR: { zh: '巴西', en: 'Brazil' },
  AR: { zh: '阿根廷', en: 'Argentina' },
  PL: { zh: '波兰', en: 'Poland' },
  FI: { zh: '芬兰', en: 'Finland' },
  IE: { zh: '爱尔兰', en: 'Ireland' },
  NO: { zh: '挪威', en: 'Norway' },
  AE: { zh: '阿联酋', en: 'UAE' },
  PH: { zh: '菲律宾', en: 'Philippines' },
  ID: { zh: '印尼', en: 'Indonesia' },
  NZ: { zh: '新西兰', en: 'New Zealand' },
  MX: { zh: '墨西哥', en: 'Mexico' },
  ZA: { zh: '南非', en: 'South Africa' },
  UA: { zh: '乌克兰', en: 'Ukraine' },
  IL: { zh: '以色列', en: 'Israel' },
}

const COUNTRY_KEYWORDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['JP', ['日本', '东京', '大阪', 'japan', 'tokyo', 'osaka']],
  ['HK', ['香港', 'hong kong', 'hongkong']],
  ['TW', ['台湾', '台灣', '台北', 'taiwan', 'taipei']],
  ['SG', ['新加坡', '狮城', 'singapore']],
  [
    'US',
    [
      '美国',
      '美國',
      '洛杉矶',
      '圣何塞',
      '西雅图',
      '硅谷',
      '纽约',
      '芝加哥',
      '达拉斯',
      '凤凰城',
      'united states',
      'america',
      'los angeles',
      'san jose',
      'seattle',
      'silicon valley',
      'new york',
    ],
  ],
  ['KR', ['韩国', '韓國', '首尔', 'korea', 'seoul']],
  ['GB', ['英国', '英國', '伦敦', 'united kingdom', 'britain', 'london']],
  ['DE', ['德国', '德國', '法兰克福', 'germany', 'frankfurt']],
  ['FR', ['法国', '法國', '巴黎', 'france', 'paris']],
  ['NL', ['荷兰', '荷蘭', '阿姆斯特丹', 'netherlands', 'amsterdam']],
  ['CA', ['加拿大', '多伦多', '温哥华', 'canada', 'toronto', 'vancouver']],
  ['AU', ['澳大利亚', '澳洲', '悉尼', 'australia', 'sydney']],
  ['MO', ['澳门', '澳門', 'macau', 'macao']],
  ['TH', ['泰国', '泰國', '曼谷', 'thailand', 'bangkok']],
  ['TR', ['土耳其', '伊斯坦布尔', 'turkey', 'istanbul']],
  ['SE', ['瑞典', '斯德哥尔摩', 'sweden', 'stockholm']],
  ['IN', ['印度', '孟买', 'india', 'mumbai']],
  ['RU', ['俄罗斯', '俄羅斯', '莫斯科', 'russia', 'moscow']],
  ['MY', ['马来西亚', '馬來西亞', '吉隆坡', 'malaysia']],
  ['VN', ['越南', '胡志明', 'vietnam']],
  ['CH', ['瑞士', '苏黎世', 'switzerland', 'zurich']],
  ['IT', ['意大利', '米兰', 'italy', 'milan']],
  ['ES', ['西班牙', '马德里', 'spain', 'madrid']],
  ['BR', ['巴西', '圣保罗', 'brazil']],
  ['AR', ['阿根廷', 'argentina']],
  ['PL', ['波兰', 'poland']],
  ['FI', ['芬兰', 'finland']],
  ['IE', ['爱尔兰', 'ireland']],
  ['NO', ['挪威', 'norway']],
  ['AE', ['阿联酋', '迪拜', 'dubai', 'emirates']],
  ['PH', ['菲律宾', 'philippines']],
  ['ID', ['印尼', '印度尼西亚', 'indonesia']],
  ['NZ', ['新西兰', 'new zealand']],
]

const TOKEN_ISO_MAP: Record<string, string> = {
  JP: 'JP',
  JPN: 'JP',
  HK: 'HK',
  HKG: 'HK',
  SG: 'SG',
  SGP: 'SG',
  TW: 'TW',
  TWN: 'TW',
  US: 'US',
  USA: 'US',
  UK: 'GB',
  GB: 'GB',
  GBR: 'GB',
  DE: 'DE',
  DEU: 'DE',
  KR: 'KR',
  KOR: 'KR',
  FR: 'FR',
  FRA: 'FR',
  NL: 'NL',
  NLD: 'NL',
  CA: 'CA',
  CAN: 'CA',
  AU: 'AU',
  AUS: 'AU',
  MO: 'MO',
  MAC: 'MO',
  TH: 'TH',
  THA: 'TH',
  TR: 'TR',
  TUR: 'TR',
  SE: 'SE',
  SWE: 'SE',
  RU: 'RU',
  RUS: 'RU',
  MY: 'MY',
  MYS: 'MY',
  VN: 'VN',
  VNM: 'VN',
  CH: 'CH',
  CHE: 'CH',
  IT: 'IT',
  ES: 'ES',
  BR: 'BR',
  AR: 'AR',
  PL: 'PL',
  FI: 'FI',
  IE: 'IE',
  NO: 'NO',
  AE: 'AE',
  UAE: 'AE',
  PH: 'PH',
  NZ: 'NZ',
}

export function normalizeCountryCode(raw: string | null | undefined): string | null {
  if (!raw) return null
  const upper = raw.trim().toUpperCase()
  if (/^[A-Z]{2}$/.test(upper)) {
    return upper === 'UK' ? 'GB' : upper
  }
  return null
}

export function countryFlagEmoji(code: string): string {
  const norm = normalizeCountryCode(code)
  if (!norm) return '🌐'
  const a = 0x1f1e6 + (norm.charCodeAt(0) - 65)
  const b = 0x1f1e6 + (norm.charCodeAt(1) - 65)
  return String.fromCodePoint(a, b)
}

export function getCountryDisplayName(code: string, isZh: boolean): string {
  const norm = normalizeCountryCode(code) ?? code
  const entry = COUNTRY_NAMES[norm]
  if (!entry) return norm
  return isZh ? entry.zh : entry.en
}

/**
 * Mirrors backend `detect_node_country_code` in `node_failover.rs`:
 * 1. Unicode Regional Indicator flag emoji pair
 * 2. Chinese / English country & city keywords
 * 3. Non-letter bounded ASCII ISO-2/3 tokens
 */
export function detectNodeCountryCode(name: string): string | null {
  let prevLetter: string | null = null
  for (const ch of name) {
    const cp = ch.codePointAt(0)
    if (cp !== undefined && cp >= 0x1f1e6 && cp <= 0x1f1ff) {
      const letter = String.fromCharCode(65 + (cp - 0x1f1e6))
      if (prevLetter) {
        return normalizeCountryCode(prevLetter + letter)
      }
      prevLetter = letter
    } else {
      prevLetter = null
    }
  }

  const lower = name.toLowerCase()
  for (const [code, keywords] of COUNTRY_KEYWORDS) {
    if (keywords.some((kw) => lower.includes(kw))) {
      return code
    }
  }

  const tokens = name.split(/[^A-Za-z]+/)
  for (const token of tokens) {
    if (token.length < 2 || token.length > 3) continue
    // Require exact uppercase for 2-letter ISO codes so English words like "No", "My", "It"
    // do not false-match Norway/Malaysia/Italy.
    const lookupKey = token.length === 2 ? token : token.toUpperCase()
    const mapped = TOKEN_ISO_MAP[lookupKey]
    if (mapped) return mapped
  }

  return null
}

export const MAX_FALLBACK_COUNTRIES = 2

const AI_RESTRICTED_COUNTRIES: ReadonlySet<string> = new Set([
  'HK',
  'MO',
  'RU',
])

export function isAiRestrictedCountry(
  code: string | null | undefined,
): boolean {
  const norm = normalizeCountryCode(code)
  return norm !== null && AI_RESTRICTED_COUNTRIES.has(norm)
}

export function normalizeFallbackCountries(
  primary: string | null | undefined,
  raw: readonly string[] | null | undefined,
): string[] {
  const primaryNorm = normalizeCountryCode(primary)
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw ?? []) {
    const code = normalizeCountryCode(item)
    if (!code || code === primaryNorm || seen.has(code)) continue
    seen.add(code)
    result.push(code)
    if (result.length >= MAX_FALLBACK_COUNTRIES) break
  }
  return result
}

export interface CountryPoolSummary {
  code: string
  flag: string
  label: string
  nodes: OutboundNodeOption[]
  count: number
  bestDelay: number | null
}

/**
 * Groups concrete proxy nodes (excluding nested strategy groups) by canonical country code,
 * sorted by node count descending (tie-broken alphabetically by code).
 */
export function groupNodesByCountry(
  nodes: readonly OutboundNodeOption[],
  isZh: boolean,
  timeout: number = DEFAULT_DELAY_TIMEOUT,
): CountryPoolSummary[] {
  const effectiveTimeout =
    typeof timeout === 'number' && timeout > 0 ? timeout : DEFAULT_DELAY_TIMEOUT
  const map = new Map<string, OutboundNodeOption[]>()

  for (const node of nodes) {
    if (node.isGroup) continue
    const code = detectNodeCountryCode(node.name)
    if (!code) continue
    const bucket = map.get(code)
    if (bucket) {
      bucket.push(node)
    } else {
      map.set(code, [node])
    }
  }

  const summaries: CountryPoolSummary[] = []
  for (const [code, list] of map.entries()) {
    let bestDelay: number | null = null
    for (const node of list) {
      if (classifyDelay(node.delay, effectiveTimeout) === 'measured') {
        bestDelay = bestDelay === null ? node.delay : Math.min(bestDelay, node.delay)
      }
    }
    summaries.push({
      code,
      flag: countryFlagEmoji(code),
      label: getCountryDisplayName(code, isZh),
      nodes: list,
      count: list.length,
      bestDelay,
    })
  }

  summaries.sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
  return summaries
}
