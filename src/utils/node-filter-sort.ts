import {
  classifyDelay,
  compareByDelay,
  DEFAULT_DELAY_TIMEOUT,
} from '@/utils/delay'

export interface OutboundNodeOption {
  name: string
  delay: number
  isGroup?: boolean
}

export interface OutboundNodeFilterOptions {
  onlyAvailable?: boolean
  poolOnly?: boolean
  poolSet?: ReadonlySet<string>
}

/**
 * Filter outbound nodes by whitespace-separated case-insensitive keywords (AND semantics),
 * optional availability/pool filters, and optionally sort by measured latency ascending
 * (measured -> timeout -> error -> untested).
 */
export function filterAndSortOutboundNodes(
  nodes: OutboundNodeOption[],
  keyword: string,
  sortByDelay: boolean,
  timeout: number = DEFAULT_DELAY_TIMEOUT,
  options?: OutboundNodeFilterOptions,
): OutboundNodeOption[] {
  const effectiveTimeout =
    typeof timeout === 'number' && timeout > 0 ? timeout : DEFAULT_DELAY_TIMEOUT

  const tokens = keyword
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  const filtered = nodes.filter((node) => {
    if (options?.poolOnly) {
      if (node.isGroup || !options.poolSet || !options.poolSet.has(node.name)) {
        return false
      }
    }
    if (options?.onlyAvailable) {
      if (node.isGroup) return false
      if (classifyDelay(node.delay, effectiveTimeout) !== 'measured') {
        return false
      }
    }
    if (tokens.length === 0) return true
    const haystack = node.name.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })

  if (!sortByDelay || filtered.length <= 1) {
    return filtered
  }

  return filtered.sort((a, b) =>
    compareByDelay(a.delay, b.delay, effectiveTimeout),
  )
}

/**
 * Picks up to `limit` fastest healthy concrete proxy nodes (excluding nested groups).
 */
export function pickTopAvailablePoolCandidates(
  nodes: OutboundNodeOption[],
  limit: number,
  timeout: number = DEFAULT_DELAY_TIMEOUT,
): string[] {
  if (limit <= 0) return []
  const effectiveTimeout =
    typeof timeout === 'number' && timeout > 0 ? timeout : DEFAULT_DELAY_TIMEOUT

  return nodes
    .filter(
      (node) =>
        !node.isGroup &&
        classifyDelay(node.delay, effectiveTimeout) === 'measured',
    )
    .slice()
    .sort((a, b) => compareByDelay(a.delay, b.delay, effectiveTimeout))
    .slice(0, limit)
    .map((node) => node.name)
}

/**
 * Removes all node names contained in `targets` from `currentPool` while preserving order.
 */
export function removeNodesFromPool(
  currentPool: readonly string[],
  targets: ReadonlySet<string>,
): string[] {
  if (targets.size === 0 || currentPool.length === 0) return [...currentPool]
  return currentPool.filter((name) => !targets.has(name))
}
