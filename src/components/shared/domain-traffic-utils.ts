import { getConnectionRootDomain } from '@/components/connection/connection-rule'
import type { DomainTrafficEntry } from '@/services/domain-traffic'
import parseTraffic from '@/utils/parse-traffic'

export const formatTraffic = (bytes: number) => parseTraffic(bytes).join(' ')

export function getRouteKind(
  entry: DomainTrafficEntry,
): 'proxy' | 'direct' | 'mixed' {
  const hasProxy = entry.proxyUpload + entry.proxyDownload > 0
  const hasDirect = entry.directUpload + entry.directDownload > 0
  if (hasProxy && hasDirect) return 'mixed'
  if (hasDirect) return 'direct'
  if (hasProxy) return 'proxy'
  return entry.lastRoute
}

export interface BypassMenuState {
  anchorEl: HTMLElement
  exact: string
  root: string
}

/**
 * Resolves whether a domain has a distinct parent root domain for choosing
 * between exact-host bypass and root-domain bypass.
 */
export async function resolveBypassMenu(
  anchorEl: HTMLElement,
  item: DomainTrafficEntry,
): Promise<BypassMenuState | null> {
  if (item.isIp) return null
  const root = await getConnectionRootDomain(item.domain).catch(() => undefined)
  if (root && root !== item.domain && anchorEl.isConnected) {
    return { anchorEl, exact: item.domain, root }
  }
  return null
}
