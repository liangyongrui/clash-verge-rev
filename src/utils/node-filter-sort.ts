import { compareByDelay, DEFAULT_DELAY_TIMEOUT } from '@/utils/delay'

export interface OutboundNodeOption {
  name: string
  delay: number
}

/**
 * Filter outbound nodes by whitespace-separated case-insensitive keywords (AND semantics)
 * and optionally sort them by measured latency ascending (measured -> timeout -> error -> untested).
 */
export function filterAndSortOutboundNodes(
  nodes: OutboundNodeOption[],
  keyword: string,
  sortByDelay: boolean,
  timeout: number = DEFAULT_DELAY_TIMEOUT,
): OutboundNodeOption[] {
  const tokens = keyword
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  const filtered =
    tokens.length === 0
      ? nodes.slice()
      : nodes.filter((node) => {
          const haystack = node.name.toLowerCase()
          return tokens.every((token) => haystack.includes(token))
        })

  if (!sortByDelay || filtered.length <= 1) {
    return filtered
  }

  const effectiveTimeout =
    typeof timeout === 'number' && timeout > 0 ? timeout : DEFAULT_DELAY_TIMEOUT

  return filtered.sort((a, b) =>
    compareByDelay(a.delay, b.delay, effectiveTimeout),
  )
}
