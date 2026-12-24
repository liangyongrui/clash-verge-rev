import { describe, expect, test } from 'vitest'

import {
  type OutboundNodeOption,
  filterAndSortOutboundNodes,
  pickTopAvailablePoolCandidates,
  removeNodesFromPool,
} from './node-filter-sort'

const sampleNodes: OutboundNodeOption[] = [
  { name: '⚡ 自动优选', delay: -1, isGroup: true },
  { name: '🇺🇸 美国·9929·电信联通', delay: 809 },
  { name: '🇩🇪 德国·CF-联通', delay: 455 },
  { name: '🇭🇰 香港·HKCLOUDEX·移动', delay: 131 },
  { name: '🇭🇰 香港·HKCLOUDEX·联通', delay: 127 },
  { name: '🇭🇰 香港·IPV6·超时', delay: 0 },
  { name: '🇭🇰 香港·IPV6·错误', delay: 1e6 },
  { name: '🇺🇸 美国·洛杉矶·CN2', delay: -1 },
]

describe('filterAndSortOutboundNodes', () => {
  test('preserves original order when sortByDelay is false and keyword is empty', () => {
    const result = filterAndSortOutboundNodes(sampleNodes, '', false)
    expect(result.map((n) => n.name)).toEqual(sampleNodes.map((n) => n.name))
  })

  test('filters by whitespace-separated keywords case-insensitively with AND semantics', () => {
    const result = filterAndSortOutboundNodes(
      sampleNodes,
      '  香港   hkcloudex 联通 ',
      false,
    )
    expect(result.map((n) => n.name)).toEqual(['🇭🇰 香港·HKCLOUDEX·联通'])
  })

  test('sorts measured latencies ascending, followed by timeout, error, and untested', () => {
    const result = filterAndSortOutboundNodes(sampleNodes, '', true)
    expect(result.map((n) => n.name)).toEqual([
      '🇭🇰 香港·HKCLOUDEX·联通', // 127ms
      '🇭🇰 香港·HKCLOUDEX·移动', // 131ms
      '🇩🇪 德国·CF-联通', // 455ms
      '🇺🇸 美国·9929·电信联通', // 809ms
      '🇭🇰 香港·IPV6·超时', // timeout (0)
      '🇭🇰 香港·IPV6·错误', // error (1e6)
      '⚡ 自动优选', // untested (-1)
      '🇺🇸 美国·洛杉矶·CN2', // untested (-1)
    ])
  })

  test('combines keyword filtering with delay sorting cleanly', () => {
    const result = filterAndSortOutboundNodes(sampleNodes, '香港', true)
    expect(result.map((n) => n.name)).toEqual([
      '🇭🇰 香港·HKCLOUDEX·联通',
      '🇭🇰 香港·HKCLOUDEX·移动',
      '🇭🇰 香港·IPV6·超时',
      '🇭🇰 香港·IPV6·错误',
    ])
  })

  test('filters onlyAvailable healthy concrete nodes and poolOnly subsets', () => {
    const healthy = filterAndSortOutboundNodes(sampleNodes, '', true, 3000, {
      onlyAvailable: true,
    })
    expect(healthy.map((n) => n.name)).toEqual([
      '🇭🇰 香港·HKCLOUDEX·联通',
      '🇭🇰 香港·HKCLOUDEX·移动',
      '🇩🇪 德国·CF-联通',
      '🇺🇸 美国·9929·电信联通',
    ])

    const poolSet = new Set(['🇺🇸 美国·9929·电信联通', '🇩🇪 德国·CF-联通'])
    const inPool = filterAndSortOutboundNodes(sampleNodes, '', true, 3000, {
      poolOnly: true,
      poolSet,
    })
    expect(inPool.map((n) => n.name)).toEqual([
      '🇩🇪 德国·CF-联通',
      '🇺🇸 美国·9929·电信联通',
    ])
  })

  test('poolOnly excludes nested groups even if present in poolSet', () => {
    const poolSet = new Set(['⚡ 自动优选', '🇩🇪 德国·CF-联通'])
    const inPool = filterAndSortOutboundNodes(sampleNodes, '', false, 3000, {
      poolOnly: true,
      poolSet,
    })
    expect(inPool.map((n) => n.name)).toEqual(['🇩🇪 德国·CF-联通'])
  })

  test('picks top N fastest healthy concrete nodes excluding nested groups', () => {
    const withFastGroup: OutboundNodeOption[] = [
      { name: '🇯🇵 日本节点', delay: 50, isGroup: true },
      ...sampleNodes,
    ]
    expect(pickTopAvailablePoolCandidates(withFastGroup, 2, 3000)).toEqual([
      '🇭🇰 香港·HKCLOUDEX·联通',
      '🇭🇰 香港·HKCLOUDEX·移动',
    ])
  })

  test('removeNodesFromPool removes only targeted nodes while preserving order', () => {
    const pool = ['JP-1', 'JP-2', 'US-1', 'SG-1']
    expect(removeNodesFromPool(pool, new Set(['JP-1', 'JP-2']))).toEqual([
      'US-1',
      'SG-1',
    ])
    expect(removeNodesFromPool(pool, new Set())).toEqual(pool)
  })
})
