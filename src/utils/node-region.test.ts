import { describe, expect, test } from 'vitest'

import type { OutboundNodeOption } from './node-filter-sort'
import {
  countryFlagEmoji,
  detectNodeCountryCode,
  getCountryDisplayName,
  groupNodesByCountry,
  isAiRestrictedCountry,
  normalizeCountryCode,
  normalizeFallbackCountries,
} from './node-region'

describe('node-region country detection and grouping', () => {
  test('detects countries from flag emojis, CN/EN keywords, and bounded ISO tokens without false positives', () => {
    expect(detectNodeCountryCode('🇯🇵日本⑯·WS直连')).toBe('JP')
    expect(detectNodeCountryCode('⚡1.5x｜🇺🇸美国⑱·PPF4837')).toBe('US')
    expect(detectNodeCountryCode('🇸🇪瑞典①·联通优选')).toBe('SE')
    expect(detectNodeCountryCode('🇲🇴澳门①·电信优化')).toBe('MO')
    expect(detectNodeCountryCode('新加坡-01 狮城')).toBe('SG')
    expect(detectNodeCountryCode('Frankfurt Premium 02')).toBe('DE')
    expect(detectNodeCountryCode('UK-London-03')).toBe('GB')
    expect(detectNodeCountryCode('JP-01')).toBe('JP')
    expect(detectNodeCountryCode('HK_Node_2')).toBe('HK')
    // Must not false-match substrings inside unrelated words (`us` in `rabisu`, `de` in `node`)
    // or Title-case/lowercase English words (`No`, `My`, `It`).
    expect(detectNodeCountryCode('node-rabisu-direct-01')).toBeNull()
    expect(detectNodeCountryCode('No-Limit-US-01')).toBe('US')
    expect(detectNodeCountryCode('My-Fast-JP-02')).toBe('JP')
    expect(detectNodeCountryCode('Try-It-SG-01')).toBe('SG')
    expect(countryFlagEmoji('JP')).toBe('🇯🇵')
    expect(normalizeCountryCode('uk')).toBe('GB')
    expect(getCountryDisplayName('JP', true)).toBe('日本')
    expect(getCountryDisplayName('JP', false)).toBe('Japan')
  })

  test('groups concrete nodes by country, excludes nested groups, and computes best measured latency', () => {
    const nodes: OutboundNodeOption[] = [
      { name: '🇯🇵 日本节点', delay: 50, isGroup: true },
      { name: '🇯🇵日本①', delay: 180 },
      { name: '🇯🇵日本②', delay: 135 },
      { name: '🇯🇵日本③', delay: 0 },
      { name: '🇺🇸美国①', delay: 240 },
      { name: '🇸🇬新加坡①', delay: -1 },
    ]
    const grouped = groupNodesByCountry(nodes, true, 4500)
    expect(grouped.map((g) => [g.code, g.count, g.bestDelay])).toEqual([
      ['JP', 3, 135],
      ['SG', 1, null],
      ['US', 1, 240],
    ])
  })

  test('normalizes fallback countries and flags AI-restricted regions', () => {
    expect(
      normalizeFallbackCountries('JP', ['jp', 'uk', 'us', 'GB', 'sg']),
    ).toEqual(['GB', 'US'])
    expect(normalizeFallbackCountries('US', ['us', '', 'sg'])).toEqual(['SG'])
    expect(isAiRestrictedCountry('HK')).toBe(true)
    expect(isAiRestrictedCountry('mo')).toBe(true)
    expect(isAiRestrictedCountry('RU')).toBe(true)
    expect(isAiRestrictedCountry('JP')).toBe(false)
    expect(isAiRestrictedCountry('US')).toBe(false)
  })
})
