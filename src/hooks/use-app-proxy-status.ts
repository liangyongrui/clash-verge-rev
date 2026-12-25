import { useCallback } from 'react'

import {
  type AppProxyStatus,
  getAppProxyStatus,
  syncAppProxy,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { setCacheData, useQuery } from '@/services/query-client'

const APP_PROXY_STATUS_QUERY_KEY = ['getAppProxyStatus'] as const

export function useAppProxyStatus(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true
  const {
    data: status = null,
    isFetching,
    refetch,
  } = useQuery<AppProxyStatus>({
    queryKey: APP_PROXY_STATUS_QUERY_KEY,
    queryFn: getAppProxyStatus,
    enabled,
    staleTime: 500,
    refetchOnWindowFocus: true,
  })

  const refresh = useCallback(async () => {
    const res = await refetch()
    return res.data ?? null
  }, [refetch])

  const resync = useCallback(async (): Promise<AppProxyStatus | null> => {
    const res = await mutate(() => syncAppProxy(), {
      id: 'patch-verge-config',
      errorNotice: false,
    })
    if (res.ok) {
      await setCacheData(APP_PROXY_STATUS_QUERY_KEY, res.value)
      return res.value
    }
    return null
  }, [])

  return {
    status,
    loading: isFetching,
    refresh,
    resync,
  }
}
