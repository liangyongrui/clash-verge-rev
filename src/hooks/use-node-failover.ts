import { useCallback } from 'react'

import {
  type NodeFailoverStatus,
  clearNodeFailoverLogs,
  getNodeFailoverStatus,
  switchFailoverCountry,
  triggerNodeFailoverNow,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { setCacheData, useQuery } from '@/services/query-client'

const NODE_FAILOVER_STATUS_QUERY_KEY = ['getNodeFailoverStatus'] as const

export function useNodeFailover(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true
  const {
    data: status = null,
    isFetching,
    refetch,
  } = useQuery<NodeFailoverStatus>({
    queryKey: NODE_FAILOVER_STATUS_QUERY_KEY,
    queryFn: getNodeFailoverStatus,
    enabled,
    staleTime: 500,
    refetchOnWindowFocus: true,
  })

  const refresh = useCallback(async () => {
    const res = await refetch()
    return res.data ?? null
  }, [refetch])

  const switchCountry = useCallback(
    async (code: string): Promise<NodeFailoverStatus | null> => {
      const res = await mutate(() => switchFailoverCountry(code), {
        id: 'patch-verge-config',
        errorNotice: false,
      })
      if (res.ok) {
        await setCacheData(NODE_FAILOVER_STATUS_QUERY_KEY, res.value)
        return res.value
      }
      return null
    },
    [],
  )

  const triggerScan = useCallback(async (): Promise<NodeFailoverStatus | null> => {
    const res = await mutate(() => triggerNodeFailoverNow(), {
      id: 'node-failover-action',
      errorNotice: false,
    })
    if (res.ok) {
      await setCacheData(NODE_FAILOVER_STATUS_QUERY_KEY, res.value)
      return res.value
    }
    return null
  }, [])

  const clearLogs = useCallback(async () => {
    const res = await mutate(() => clearNodeFailoverLogs(), {
      id: 'node-failover-action',
      errorNotice: false,
    })
    if (res.ok) {
      await refetch()
    }
    return res.ok
  }, [refetch])

  return {
    status,
    loading: isFetching,
    refresh,
    switchCountry,
    triggerScan,
    clearLogs,
  }
}
