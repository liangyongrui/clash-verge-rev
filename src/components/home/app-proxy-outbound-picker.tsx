import {
  BoltRounded,
  CheckBoxRounded,
  CheckRounded,
  CloseRounded,
  HistoryRounded,
  IndeterminateCheckBoxRounded,
  KeyboardArrowDownRounded,
  NetworkCheckRounded,
  SearchRounded,
  SwapVertRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  IconButton,
  InputAdornment,
  Menu,
  MenuItem,
  MenuList,
  Popover,
  Select,
  Stack,
  TextField,
  Tooltip,
  Typography,
  alpha,
  lighten,
  useTheme,
} from '@mui/material'
import { useLockFn } from 'ahooks'
import dayjs from 'dayjs'
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'

import { Switch } from '@/components/base'
import { useGroupDelays } from '@/hooks/use-group-delays'
import {
  type NodeFailoverStatus,
  clearNodeFailoverLogs,
  getNodeFailoverStatus,
  switchFailoverCountry,
  triggerNodeFailoverNow,
} from '@/services/cmds'
import delayManager from '@/services/delay'
import { showNotice } from '@/services/notice-service'
import {
  type InteractableProxyMember,
  type ProxyGroupView,
  type ProxyViewV1,
  findCurrentGroupMember,
  isInteractableMember,
  memberDetails,
  resolveMember,
} from '@/types/proxy-view'
import { isInternalAppProxyGroup } from '@/utils/app-proxy-bypass'
import { classifyDelay } from '@/utils/delay'
import {
  type OutboundNodeOption,
  filterAndSortOutboundNodes,
  pickTopAvailablePoolCandidates,
  removeNodesFromPool,
} from '@/utils/node-filter-sort'
import {
  MAX_FALLBACK_COUNTRIES,
  countryFlagEmoji,
  detectNodeCountryCode,
  getCountryDisplayName,
  groupNodesByCountry,
  isAiRestrictedCountry,
  normalizeCountryCode,
  normalizeFallbackCountries,
} from '@/utils/node-region'

import { NodeFailoverLogDialog } from './node-failover-log-dialog'

const BUILTIN_NON_PROXY_NAMES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'COMPATIBLE',
  'GLOBAL',
])

const QUICK_REGION_KEYWORDS = [
  '日本',
  '美国',
  '新加坡',
  '香港',
  '台湾',
  '德国',
  '英国',
] as const

const FAILOVER_THRESHOLD_OPTIONS = [300, 400, 600, 800] as const
const DEFAULT_VISIBLE_COUNTRIES = 6

interface AppProxyOutboundPickerProps {
  proxyView: ProxyViewV1 | undefined
  activeGroup: ProxyGroupView | undefined
  groupOptions: ProxyGroupView[]
  proxyActive: boolean
  pageVisible: boolean
  tunEnabled: boolean
  clashMode: string
  syncing: boolean
  latencyTimeout: number
  defaultLatencyTest: string | undefined
  failoverEnabled: boolean
  failoverMode: 'country' | 'manual'
  failoverCountry: string
  failoverFallbackCountries: string[]
  failoverNodes: string[]
  failoverThresholdMs: number
  onGroupChange: (nextGroup: string) => Promise<void>
  onNodeSelect: (groupName: string, nextNode: string, fixed?: string) => void
  onPatchFailover: (patch: Partial<IVergeConfig>) => Promise<void>
}

export const AppProxyOutboundPicker = ({
  proxyView,
  activeGroup,
  groupOptions,
  proxyActive,
  pageVisible,
  tunEnabled,
  clashMode,
  syncing,
  latencyTimeout,
  defaultLatencyTest,
  failoverEnabled,
  failoverMode,
  failoverCountry,
  failoverFallbackCountries,
  failoverNodes,
  failoverThresholdMs,
  onGroupChange,
  onNodeSelect,
  onPatchFailover,
}: AppProxyOutboundPickerProps) => {
  const { t, i18n } = useTranslation()
  const isZh = i18n.language.toLowerCase().startsWith('zh')
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'

  const [testingDelay, setTestingDelay] = useState(false)
  const [nodePickerAnchor, setNodePickerAnchor] = useState<HTMLElement | null>(
    null,
  )
  const [thresholdMenuOpen, setThresholdMenuOpen] = useState(false)
  const [fallbackMenuAnchor, setFallbackMenuAnchor] =
    useState<HTMLElement | null>(null)
  const fallbackMenuOpen = Boolean(fallbackMenuAnchor)
  const [nodeKeyword, setNodeKeyword] = useState('')
  const [sortNodesByDelay, setSortNodesByDelay] = useState(false)
  const [onlyAvailable, setOnlyAvailable] = useState(false)
  const [poolOnly, setPoolOnly] = useState(false)
  const [failoverStatus, setFailoverStatus] =
    useState<NodeFailoverStatus | null>(null)
  const [loadingFailover, setLoadingFailover] = useState(false)
  const [scanningPool, setScanningPool] = useState(false)
  const [switchingCountry, setSwitchingCountry] = useState<string | null>(null)
  const [showAllCountries, setShowAllCountries] = useState(false)
  const [logDialogOpen, setLogDialogOpen] = useState(false)
  const nodeTriggerRef = useRef<HTMLDivElement | null>(null)
  const nodeSearchInputRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)
  const failoverReqIdRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const isGlobalTun = Boolean(tunEnabled && clashMode === 'global')
  const effectiveGroup =
    isGlobalTun && proxyView?.global ? proxyView.global : activeGroup
  const isSelectableGroup = effectiveGroup?.type === 'Selector'
  const isOpen = Boolean(nodePickerAnchor)

  const currentResolvedMember = useMemo(() => {
    if (!proxyView || !effectiveGroup) return undefined
    try {
      return findCurrentGroupMember(proxyView, effectiveGroup)?.member
    } catch {
      return undefined
    }
  }, [proxyView, effectiveGroup])

  const groupDelaySignal = useGroupDelays(
    effectiveGroup?.name ?? null,
    currentResolvedMember,
    isOpen,
  )

  const { groupNodes, groupMembers } = useMemo(() => {
    void groupDelaySignal
    if (!proxyView || !effectiveGroup) {
      return {
        groupNodes: [] as OutboundNodeOption[],
        groupMembers: [] as InteractableProxyMember[],
      }
    }
    const items: OutboundNodeOption[] = []
    const members: InteractableProxyMember[] = []
    const seen = new Set<string>()
    for (const memberRef of effectiveGroup.members) {
      try {
        const resolved = resolveMember(proxyView, memberRef)
        if (!isInteractableMember(resolved)) continue
        const detail = memberDetails(resolved)
        if (!detail?.name || isInternalAppProxyGroup(detail.name)) continue
        if (seen.has(detail.name)) continue
        seen.add(detail.name)
        const delay = delayManager.getDelayFix(resolved, effectiveGroup.name)
        const isGroup =
          resolved.kind === 'group' ||
          BUILTIN_NON_PROXY_NAMES.has(detail.name.toUpperCase())
        items.push({ name: detail.name, delay, isGroup })
        members.push(resolved)
      } catch {
        // Ignore unresolved members.
      }
    }
    return { groupNodes: items, groupMembers: members }
  }, [proxyView, effectiveGroup, groupDelaySignal])

  const isCountryMode = failoverMode === 'country'
  const normalizedCountry = useMemo(
    () => normalizeCountryCode(failoverCountry) ?? '',
    [failoverCountry],
  )

  const poolSet = useMemo(() => new Set(failoverNodes), [failoverNodes])

  const validPoolInGroup = useMemo(
    () =>
      groupNodes.filter((node) => !node.isGroup && poolSet.has(node.name)),
    [groupNodes, poolSet],
  )

  const countryGroups = useMemo(
    () => groupNodesByCountry(groupNodes, isZh, latencyTimeout),
    [groupNodes, isZh, latencyTimeout],
  )

  const selectedCountryGroup = useMemo(
    () =>
      normalizedCountry
        ? countryGroups.find((item) => item.code === normalizedCountry)
        : undefined,
    [countryGroups, normalizedCountry],
  )

  const visibleCountries = useMemo(() => {
    if (showAllCountries || countryGroups.length <= DEFAULT_VISIBLE_COUNTRIES) {
      return countryGroups
    }
    const top = countryGroups.slice(0, DEFAULT_VISIBLE_COUNTRIES)
    if (
      normalizedCountry &&
      !top.some((item) => item.code === normalizedCountry)
    ) {
      const active = countryGroups.find(
        (item) => item.code === normalizedCountry,
      )
      if (active) {
        return [...top.slice(0, DEFAULT_VISIBLE_COUNTRIES - 1), active]
      }
    }
    return top
  }, [countryGroups, normalizedCountry, showAllCountries])

  const hiddenCountryCount = Math.max(
    0,
    countryGroups.length - visibleCountries.length,
  )

  const hotStandbySet = useMemo(
    () => new Set(failoverStatus?.hotStandbyNodes ?? []),
    [failoverStatus?.hotStandbyNodes],
  )

  const normalizedFallbacks = useMemo(
    () =>
      normalizeFallbackCountries(normalizedCountry, failoverFallbackCountries),
    [normalizedCountry, failoverFallbackCountries],
  )

  const fallbackSet = useMemo(
    () => new Set(normalizedFallbacks),
    [normalizedFallbacks],
  )

  const availableFallbackOptions = useMemo(
    () =>
      countryGroups.filter(
        (item) =>
          item.code !== normalizedCountry && !fallbackSet.has(item.code),
      ),
    [countryGroups, normalizedCountry, fallbackSet],
  )

  const hasAiRestrictedFallback = useMemo(
    () => normalizedFallbacks.some((code) => isAiRestrictedCountry(code)),
    [normalizedFallbacks],
  )

  const degradedFromCountry = useMemo(() => {
    if (!isCountryMode) return ''
    const raw = normalizeCountryCode(failoverStatus?.degradedFromCountry) ?? ''
    return raw && raw !== normalizedCountry ? raw : ''
  }, [isCountryMode, failoverStatus?.degradedFromCountry, normalizedCountry])

  const fallbackKey = normalizedFallbacks.join(',')

  const activePoolSet = useMemo(() => {
    if (!isCountryMode) return poolSet
    return new Set(selectedCountryGroup?.nodes.map((node) => node.name) ?? [])
  }, [isCountryMode, poolSet, selectedCountryGroup])

  const validActivePoolCount = isCountryMode
    ? (selectedCountryGroup?.count ?? 0)
    : validPoolInGroup.length

  const quickRegions = useMemo(() => {
    const matched: string[] = []
    for (const region of QUICK_REGION_KEYWORDS) {
      if (
        groupNodes.some((node) => !node.isGroup && node.name.includes(region))
      ) {
        matched.push(region)
        if (matched.length >= 4) break
      }
    }
    return matched
  }, [groupNodes])

  const filteredGroupNodes = useMemo(
    () =>
      filterAndSortOutboundNodes(
        groupNodes,
        nodeKeyword,
        sortNodesByDelay,
        latencyTimeout,
        {
          onlyAvailable,
          poolOnly,
          poolSet: activePoolSet,
        },
      ),
    [
      groupNodes,
      nodeKeyword,
      sortNodesByDelay,
      latencyTimeout,
      onlyAvailable,
      poolOnly,
      activePoolSet,
    ],
  )

  const topAvailableCandidates = useMemo(
    () =>
      pickTopAvailablePoolCandidates(filteredGroupNodes, 10, latencyTimeout),
    [filteredGroupNodes, latencyTimeout],
  )

  const missingTopAvailable = useMemo(
    () => topAvailableCandidates.filter((name) => !poolSet.has(name)),
    [topAvailableCandidates, poolSet],
  )

  const filteredCheckedNodes = useMemo(
    () =>
      filteredGroupNodes.filter(
        (node) => !node.isGroup && poolSet.has(node.name),
      ),
    [filteredGroupNodes, poolSet],
  )

  const syncBackendDelaysToCache = useCallback(
    (status: NodeFailoverStatus, forceOverwrite: boolean) => {
      const groupName = status.targetGroup
      if (!groupName) return
      const checkedAt = status.lastCheckAt ?? Date.now()
      let updated = false

      const applySample = (nodeName: string, delay: number) => {
        const existing = delayManager.getDelayUpdate(nodeName, groupName)
        if (!forceOverwrite && existing && existing.updatedAt >= checkedAt) {
          return
        }
        delayManager.setDelay(nodeName, groupName, delay)
        updated = true
      }

      if (forceOverwrite && status.lastScanDelays) {
        for (const [nodeName, delay] of Object.entries(status.lastScanDelays)) {
          if (typeof delay === 'number') {
            applySample(nodeName, delay)
          }
        }
      }
      if (
        status.currentNode &&
        typeof status.currentDelay === 'number' &&
        status.currentDelay > 0
      ) {
        applySample(status.currentNode, status.currentDelay)
      }
      if (updated) {
        delayManager.notifyGroup(groupName)
      }
    },
    [],
  )

  const refreshFailoverStatus = useCallback(async () => {
    const reqId = ++failoverReqIdRef.current
    setLoadingFailover(true)
    try {
      const next = await getNodeFailoverStatus()
      if (mountedRef.current && reqId === failoverReqIdRef.current) {
        setFailoverStatus(next)
        syncBackendDelaysToCache(next, false)
      }
    } catch {
      // Ignore transient status fetch failures.
    } finally {
      if (mountedRef.current && reqId === failoverReqIdRef.current) {
        setLoadingFailover(false)
      }
    }
  }, [syncBackendDelaysToCache])

  useEffect(() => {
    void refreshFailoverStatus()
  }, [
    refreshFailoverStatus,
    effectiveGroup?.name,
    effectiveGroup?.now,
    failoverEnabled,
    failoverMode,
    failoverCountry,
    fallbackKey,
    failoverNodes.length,
    failoverThresholdMs,
    proxyActive,
  ])

  useEffect(() => {
    if (!pageVisible || !failoverEnabled || !proxyActive) return
    const timer = window.setInterval(() => {
      void refreshFailoverStatus()
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [pageVisible, failoverEnabled, proxyActive, refreshFailoverStatus])

  const handleOpenNodePicker = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (!effectiveGroup || groupNodes.length === 0 || !isSelectableGroup) {
        return
      }
      setNodePickerAnchor(event.currentTarget)
    },
    [effectiveGroup, groupNodes.length, isSelectableGroup],
  )

  const handleOpenCheckedPoolView = useCallback(() => {
    if (
      !effectiveGroup ||
      groupNodes.length === 0 ||
      !isSelectableGroup ||
      !nodeTriggerRef.current
    ) {
      return
    }
    setNodeKeyword('')
    setOnlyAvailable(false)
    setPoolOnly(true)
    setNodePickerAnchor(nodeTriggerRef.current)
  }, [effectiveGroup, groupNodes.length, isSelectableGroup])

  const handleTogglePoolOnly = useCallback(() => {
    setPoolOnly((prev) => {
      const next = !prev
      if (next) {
        setNodeKeyword('')
        setOnlyAvailable(false)
      }
      return next
    })
  }, [])

  const handleCloseNodePicker = useCallback(() => {
    setNodePickerAnchor(null)
  }, [])

  const handleTestDelay = useLockFn(async () => {
    if (!effectiveGroup || groupMembers.length === 0) return
    setTestingDelay(true)
    try {
      const testUrl =
        effectiveGroup.testUrl?.trim() || defaultLatencyTest?.trim() || ''
      delayManager.setUrl(effectiveGroup.name, testUrl)
      await delayManager.checkListDelay(
        groupMembers,
        effectiveGroup.name,
        latencyTimeout,
      )
      setSortNodesByDelay(true)
    } catch (err) {
      showNotice.error(err)
    } finally {
      setTestingDelay(false)
    }
  })

  const probeSingleMember = useCallback(
    async (member: InteractableProxyMember, groupName: string) => {
      const testUrl =
        effectiveGroup?.testUrl?.trim() || defaultLatencyTest?.trim() || ''
      delayManager.setUrl(groupName, testUrl)
      try {
        await delayManager.checkDelay(member, groupName, latencyTimeout)
      } catch {
        // Ignore transient probe failures on background recheck.
      }
    },
    [defaultLatencyTest, effectiveGroup?.testUrl, latencyTimeout],
  )

  const handleTestCurrentNode = useLockFn(async () => {
    if (!effectiveGroup || !currentResolvedMember) return
    if (!isInteractableMember(currentResolvedMember)) return
    await probeSingleMember(currentResolvedMember, effectiveGroup.name)
  })

  const handleSelectNode = useCallback(
    (nextNode: string) => {
      if (!effectiveGroup || !nextNode || !isSelectableGroup) return
      onNodeSelect(
        effectiveGroup.name,
        nextNode,
        effectiveGroup.fixed ?? undefined,
      )
      // Re-probe the newly selected concrete node so stale timeout badges clear immediately.
      const idx = groupNodes.findIndex(
        (item) => item.name === nextNode && !item.isGroup,
      )
      if (idx >= 0) {
        const member = groupMembers[idx]
        if (member) {
          void probeSingleMember(member, effectiveGroup.name)
        }
      }
    },
    [
      effectiveGroup,
      groupMembers,
      groupNodes,
      isSelectableGroup,
      onNodeSelect,
      probeSingleMember,
    ],
  )

  const handleTogglePoolNode = useCallback(
    async (nodeName: string) => {
      const next = poolSet.has(nodeName)
        ? failoverNodes.filter((item) => item !== nodeName)
        : [...failoverNodes, nodeName]
      await onPatchFailover({ app_proxy_failover_nodes: next })
    },
    [failoverNodes, onPatchFailover, poolSet],
  )

  const handleAddTopToPool = useCallback(async () => {
    if (missingTopAvailable.length === 0) return
    const merged = [...failoverNodes, ...missingTopAvailable]
    await onPatchFailover({ app_proxy_failover_nodes: merged })
    showNotice.success(
      t('home.components.appProxyHome.failoverPoolAddedNotice', {
        count: missingTopAvailable.length,
      }),
    )
  }, [failoverNodes, missingTopAvailable, onPatchFailover, t])

  const handleUncheckFiltered = useCallback(async () => {
    if (filteredCheckedNodes.length === 0) return
    const targetSet = new Set(filteredCheckedNodes.map((node) => node.name))
    const next = removeNodesFromPool(failoverNodes, targetSet)
    const clearedAll = next.length === 0
    if (clearedAll) {
      setPoolOnly(false)
    }
    await onPatchFailover({
      app_proxy_failover_nodes: next,
      ...(clearedAll && failoverEnabled
        ? { app_proxy_failover_enabled: false }
        : {}),
    })
    showNotice.info(
      t('home.components.appProxyHome.failoverPoolFilteredClearedNotice', {
        count: filteredCheckedNodes.length,
      }),
    )
  }, [failoverEnabled, failoverNodes, filteredCheckedNodes, onPatchFailover, t])

  const handleClearPool = useCallback(async () => {
    if (failoverNodes.length === 0) return
    const clearedCount = failoverNodes.length
    setPoolOnly(false)
    await onPatchFailover({
      app_proxy_failover_nodes: [],
      ...(failoverEnabled ? { app_proxy_failover_enabled: false } : {}),
    })
    showNotice.info(
      t('home.components.appProxyHome.failoverPoolClearedCountNotice', {
        count: clearedCount,
      }),
    )
  }, [failoverEnabled, failoverNodes.length, onPatchFailover, t])

  const handleModeChange = useLockFn(
    async (nextMode: 'country' | 'manual') => {
      if (nextMode === failoverMode) return
      setPoolOnly(false)
      if (nextMode === 'country') {
        let nextCountry = normalizedCountry
        if (
          !nextCountry ||
          !countryGroups.some((item) => item.code === nextCountry)
        ) {
          const currentDetected = effectiveGroup?.now
            ? detectNodeCountryCode(effectiveGroup.now)
            : null
          if (
            currentDetected &&
            countryGroups.some((item) => item.code === currentDetected)
          ) {
            nextCountry = currentDetected
          } else {
            nextCountry = countryGroups[0]?.code ?? ''
          }
        }
        await onPatchFailover({
          app_proxy_failover_mode: 'country',
          ...(nextCountry ? { app_proxy_failover_country: nextCountry } : {}),
        })
      } else {
        await onPatchFailover({ app_proxy_failover_mode: 'manual' })
      }
    },
  )

  const handleSelectCountry = useLockFn(async (code: string) => {
    if (!code) return
    const prevNode = effectiveGroup?.now ?? ''
    setSwitchingCountry(code)
    try {
      const nextStatus = await switchFailoverCountry(code)
      if (mountedRef.current) {
        failoverReqIdRef.current += 1
        setFailoverStatus(nextStatus)
      }
      syncBackendDelaysToCache(nextStatus, true)
      const flag = countryFlagEmoji(code)
      const country = getCountryDisplayName(code, isZh)
      const landedCountry = nextStatus.currentNode
        ? detectNodeCountryCode(nextStatus.currentNode)
        : null
      if (
        nextStatus.currentNode &&
        nextStatus.currentNode !== prevNode &&
        typeof nextStatus.currentDelay === 'number' &&
        nextStatus.currentDelay > 0 &&
        landedCountry === code
      ) {
        showNotice.success(
          t('home.components.appProxyHome.failoverCountrySwitched', {
            flag,
            country,
            node: nextStatus.currentNode,
            delay: nextStatus.currentDelay,
          }),
        )
      } else if (landedCountry !== code) {
        showNotice.info(
          t('home.components.appProxyHome.failoverCountryAllUnavailable', {
            flag,
            country,
          }),
        )
      } else {
        showNotice.info(
          t('home.components.appProxyHome.failoverCountryAlreadyOptimal', {
            flag,
            country,
          }),
        )
      }
    } catch (err) {
      showNotice.error(err)
    } finally {
      if (mountedRef.current) {
        setSwitchingCountry(null)
      }
    }
  })

  const handleAddFallbackCountry = useCallback(
    async (code: string) => {
      setFallbackMenuAnchor(null)
      const next = normalizeFallbackCountries(normalizedCountry, [
        ...normalizedFallbacks,
        code,
      ])
      await onPatchFailover({ app_proxy_failover_fallback_countries: next })
    },
    [normalizedCountry, normalizedFallbacks, onPatchFailover],
  )

  const handleRemoveFallbackCountry = useCallback(
    async (code: string) => {
      const next = normalizedFallbacks.filter((item) => item !== code)
      await onPatchFailover({ app_proxy_failover_fallback_countries: next })
    },
    [normalizedFallbacks, onPatchFailover],
  )

  const handleToggleFailover = useLockFn(async (nextEnabled: boolean) => {
    if (nextEnabled) {
      if (isCountryMode) {
        if (!selectedCountryGroup) {
          const currentDetected = effectiveGroup?.now
            ? detectNodeCountryCode(effectiveGroup.now)
            : null
          const fallbackCode =
            currentDetected &&
            countryGroups.some((item) => item.code === currentDetected)
              ? currentDetected
              : (countryGroups[0]?.code ?? '')
          if (!fallbackCode) {
            showNotice.info(
              'home.components.appProxyHome.failoverNeedCountryNotice',
            )
            return
          }
          await onPatchFailover({
            app_proxy_failover_mode: 'country',
            app_proxy_failover_country: fallbackCode,
            app_proxy_failover_enabled: true,
          })
          return
        }
      } else if (validPoolInGroup.length === 0) {
        showNotice.info('home.components.appProxyHome.failoverNeedPoolNotice')
        return
      }
    }
    await onPatchFailover({ app_proxy_failover_enabled: nextEnabled })
  })

  const handleThresholdChange = useCallback(
    async (nextThreshold: number) => {
      await onPatchFailover({ app_proxy_failover_threshold_ms: nextThreshold })
    },
    [onPatchFailover],
  )

  const handleScanFailoverNow = useLockFn(async () => {
    if (validActivePoolCount === 0) {
      showNotice.info(
        isCountryMode
          ? 'home.components.appProxyHome.failoverNeedCountryNotice'
          : 'home.components.appProxyHome.failoverNeedPoolNotice',
      )
      return
    }
    const prevNode = effectiveGroup?.now ?? ''
    setScanningPool(true)
    try {
      const nextStatus = await triggerNodeFailoverNow()
      if (mountedRef.current) {
        failoverReqIdRef.current += 1
        setFailoverStatus(nextStatus)
      }
      syncBackendDelaysToCache(nextStatus, true)
      if (
        nextStatus.currentNode &&
        nextStatus.currentNode !== prevNode &&
        typeof nextStatus.currentDelay === 'number' &&
        nextStatus.currentDelay > 0
      ) {
        showNotice.success(
          t('home.components.appProxyHome.failoverScanSwitched', {
            node: nextStatus.currentNode,
            delay: nextStatus.currentDelay,
          }),
        )
      } else {
        showNotice.info('home.components.appProxyHome.failoverScanKept')
      }
    } catch (err) {
      showNotice.error(err)
    } finally {
      if (mountedRef.current) {
        setScanningPool(false)
      }
    }
  })

  const handleClearLogs = useLockFn(async () => {
    try {
      await clearNodeFailoverLogs()
      await refreshFailoverStatus()
      showNotice.info('home.components.appProxyHome.failoverLogCleared')
    } catch (err) {
      showNotice.error(err)
    }
  })

  const selectedName = effectiveGroup?.now ?? ''
  const currentNode = selectedName
    ? groupNodes.find((n) => n.name === selectedName)
    : undefined
  const currentDelayState = currentNode
    ? classifyDelay(currentNode.delay, latencyTimeout)
    : 'untested'
  const currentDelayColor = currentNode
    ? delayManager.formatDelayColor(currentNode.delay, latencyTimeout)
    : ''
  const readablePrimary = isDark
    ? lighten(theme.palette.primary.main, 0.35)
    : theme.palette.primary.main
  const currentDelayChipColor =
    currentDelayColor === 'warning.main'
      ? theme.palette.warning.main
      : currentDelayColor === 'primary.main'
        ? readablePrimary
        : currentDelayColor === 'error.main'
          ? theme.palette.error.main
          : theme.palette.success.main
  const currentDelayChipBg =
    currentDelayColor === 'primary.main'
      ? alpha(theme.palette.primary.main, isDark ? 0.2 : 0.12)
      : alpha(currentDelayChipColor, isDark ? 0.18 : 0.12)
  const isDisabled =
    !effectiveGroup || groupNodes.length === 0 || !isSelectableGroup

  const failoverLogs = failoverStatus?.logs ?? []
  const latestLog = failoverLogs[0]
  const isScanningNow =
    scanningPool || Boolean(switchingCountry) || Boolean(failoverStatus?.scanning)
  const thresholdOptions = useMemo(() => {
    if (
      FAILOVER_THRESHOLD_OPTIONS.includes(
        failoverThresholdMs as (typeof FAILOVER_THRESHOLD_OPTIONS)[number],
      )
    ) {
      return [...FAILOVER_THRESHOLD_OPTIONS]
    }
    return [...FAILOVER_THRESHOLD_OPTIONS, failoverThresholdMs].sort(
      (a, b) => a - b,
    )
  }, [failoverThresholdMs])

  const selectedCountryFlag = normalizedCountry
    ? countryFlagEmoji(normalizedCountry)
    : ''
  const selectedCountryName = normalizedCountry
    ? getCountryDisplayName(normalizedCountry, isZh)
    : ''

  const failoverSubLabel = isScanningNow
    ? t('home.components.appProxyHome.failoverStatusScanning')
    : isCountryMode
      ? failoverEnabled
        ? !normalizedCountry
          ? t('home.components.appProxyHome.failoverStatusCountryEmpty')
          : validActivePoolCount === 0
            ? t('home.components.appProxyHome.failoverStatusNeedNodes')
            : proxyActive
              ? t(
                  'home.components.appProxyHome.failoverStatusCountryMonitoring',
                  {
                    flag: selectedCountryFlag,
                    country: selectedCountryName,
                    valid: validActivePoolCount,
                  },
                )
              : t(
                  'home.components.appProxyHome.failoverStatusCountryStandby',
                  {
                    flag: selectedCountryFlag,
                    country: selectedCountryName,
                    valid: validActivePoolCount,
                  },
                )
        : selectedCountryGroup
          ? t('home.components.appProxyHome.failoverStatusCountryOff', {
              flag: selectedCountryFlag,
              country: selectedCountryName,
              count: selectedCountryGroup.count,
            })
          : t('home.components.appProxyHome.failoverStatusCountryEmpty')
      : failoverEnabled
        ? validPoolInGroup.length === 0
          ? t('home.components.appProxyHome.failoverStatusNeedNodes')
          : proxyActive
            ? t('home.components.appProxyHome.failoverStatusMonitoring', {
                valid: validPoolInGroup.length,
              })
            : t('home.components.appProxyHome.failoverStatusStandby', {
                valid: validPoolInGroup.length,
              })
        : validPoolInGroup.length > 0
          ? t('home.components.appProxyHome.failoverStatusOff', {
              count: validPoolInGroup.length,
            })
          : t('home.components.appProxyHome.failoverStatusEmpty')

  const failoverStatusColor = isScanningNow
    ? 'info.main'
    : failoverEnabled
      ? validActivePoolCount === 0
        ? 'warning.main'
        : proxyActive
          ? 'success.main'
          : 'text.secondary'
      : 'text.secondary'

  return (
    <Box>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          mb: 0.75,
        }}
      >
        <Typography variant="caption" color="text.secondary">
          {t('home.components.appProxyHome.outboundNode')}
        </Typography>

        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
          {isGlobalTun ? (
            <Typography
              variant="caption"
              sx={{ color: 'warning.main', fontWeight: 500 }}
            >
              {t('home.components.appProxyHome.outboundGlobalLabel')}
            </Typography>
          ) : groupOptions.length > 1 ? (
            <Select
              variant="standard"
              disableUnderline
              size="small"
              disabled={syncing}
              value={activeGroup?.name ?? ''}
              onChange={(e) => {
                setNodeKeyword('')
                setPoolOnly(false)
                setShowAllCountries(false)
                void onGroupChange(e.target.value)
              }}
              MenuProps={{
                anchorOrigin: { vertical: 'bottom', horizontal: 'right' },
                transformOrigin: { vertical: 'top', horizontal: 'right' },
                slotProps: {
                  paper: {
                    sx: { mt: 0.5, maxHeight: 320, maxWidth: 280 },
                  },
                },
              }}
              sx={{
                fontSize: 12,
                color: 'text.secondary',
                maxWidth: 185,
                borderRadius: 1,
                px: 0.5,
                '&:hover': {
                  bgcolor: 'action.hover',
                  color: 'text.primary',
                },
                '& .MuiSelect-select': {
                  py: 0.15,
                  pr: '20px !important',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                },
              }}
            >
              {groupOptions.map((group) => (
                <MenuItem key={group.name} value={group.name}>
                  <Typography variant="caption" noWrap>
                    {group.name}
                  </Typography>
                </MenuItem>
              ))}
            </Select>
          ) : activeGroup ? (
            <Typography variant="caption" color="text.secondary" noWrap>
              {activeGroup.name}
            </Typography>
          ) : null}

          <Tooltip
            title={t('home.components.appProxyHome.testDelay')}
            placement="top"
            disableInteractive
          >
            <span>
              <IconButton
                size="small"
                disabled={
                  testingDelay || !effectiveGroup || groupMembers.length === 0
                }
                onClick={() => void handleTestDelay()}
                sx={{ p: 0.35 }}
              >
                {testingDelay ? (
                  <CircularProgress size={14} />
                ) : (
                  <NetworkCheckRounded sx={{ fontSize: 15 }} />
                )}
              </IconButton>
            </span>
          </Tooltip>
        </Stack>
      </Box>

      <Tooltip
        open={isOpen ? false : undefined}
        placement="top"
        disableInteractive
        title={
          effectiveGroup && !isSelectableGroup
            ? t('home.components.appProxyHome.outboundAutoGroupHint')
            : ''
        }
      >
        <Box
          ref={nodeTriggerRef}
          role="button"
          tabIndex={isDisabled ? -1 : 0}
          aria-disabled={isDisabled}
          aria-expanded={isOpen}
          aria-haspopup="listbox"
          onClick={handleOpenNodePicker}
          onKeyDown={(e) => {
            if (isDisabled) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              setNodePickerAnchor(e.currentTarget)
            }
          }}
          sx={{
            boxSizing: 'border-box',
            width: '100%',
            minHeight: 40,
            px: 1.5,
            py: 0.75,
            borderRadius: 1,
            border: 1,
            borderColor: isOpen
              ? 'primary.main'
              : isDark
                ? 'rgba(255, 255, 255, 0.23)'
                : 'rgba(0, 0, 0, 0.23)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 1,
            cursor: isDisabled ? 'not-allowed' : 'pointer',
            opacity: isDisabled ? 0.6 : 1,
            transition: 'border-color 120ms ease',
            '&:hover': isDisabled
              ? undefined
              : {
                  borderColor: isOpen ? 'primary.main' : 'text.primary',
                },
          }}
        >
          {!selectedName ? (
            <Typography variant="body2" color="text.secondary" noWrap>
              {t('home.components.appProxyHome.noNodes')}
            </Typography>
          ) : (
            <Typography
              variant="body2"
              noWrap
              title={selectedName}
              sx={{ fontWeight: 500, minWidth: 0, flex: 1 }}
            >
              {selectedName}
            </Typography>
          )}

          <Stack
            direction="row"
            spacing={0.5}
            sx={{ alignItems: 'center', flexShrink: 0 }}
          >
            {currentNode &&
              (currentDelayState === 'measured' ||
                currentDelayState === 'timeout' ||
                currentDelayState === 'error' ||
                currentDelayState === 'testing') && (
                <Tooltip
                  open={isOpen ? false : undefined}
                  placement="top"
                  disableInteractive
                  title={t(
                    'home.components.appProxyHome.retestCurrentNodeTooltip',
                  )}
                >
                  <Chip
                    size="small"
                    clickable={currentDelayState !== 'testing'}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (currentDelayState !== 'testing') {
                        void handleTestCurrentNode()
                      }
                    }}
                    label={
                      currentDelayState === 'measured'
                        ? `${currentNode.delay} ms`
                        : currentDelayState === 'testing'
                          ? '...'
                          : currentDelayState === 'timeout'
                            ? t('home.components.appProxyHome.nodeDelayTimeout')
                            : t('home.components.appProxyHome.nodeDelayError')
                    }
                    sx={{
                      height: 20,
                      fontSize: 11,
                      fontFamily: 'monospace',
                      bgcolor: currentDelayChipBg,
                      color: currentDelayChipColor,
                      fontWeight: 500,
                      cursor:
                        currentDelayState === 'testing' ? 'default' : 'pointer',
                    }}
                  />
                </Tooltip>
              )}
            {isSelectableGroup && (
              <KeyboardArrowDownRounded
                sx={{
                  fontSize: 18,
                  color: 'text.secondary',
                  transform: isOpen ? 'rotate(180deg)' : 'none',
                  transition: 'transform 150ms ease',
                }}
              />
            )}
          </Stack>
        </Box>
      </Tooltip>

      {/* Auto Failover Strip */}
      {isSelectableGroup && (
        <Box
          sx={{
            mt: 1,
            px: 1.15,
            py: 0.8,
            borderRadius: 1.25,
            border: 1,
            borderColor: failoverEnabled
              ? alpha(
                  validActivePoolCount === 0
                    ? theme.palette.warning.main
                    : proxyActive
                      ? theme.palette.success.main
                      : theme.palette.text.primary,
                  validActivePoolCount > 0 && !proxyActive ? 0.16 : 0.35,
                )
              : 'divider',
            bgcolor: failoverEnabled
              ? alpha(
                  validActivePoolCount === 0
                    ? theme.palette.warning.main
                    : proxyActive
                      ? theme.palette.success.main
                      : theme.palette.text.primary,
                  isDark ? 0.08 : 0.045,
                )
              : isDark
                ? alpha('#ffffff', 0.02)
                : alpha('#000000', 0.015),
            display: 'flex',
            flexDirection: 'column',
            gap: 0.65,
          }}
        >
          {/* Row 1: Toggle + Title + Mode Segmented Pill on left, status on right */}
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              rowGap: 0.5,
              gap: 0.75,
            }}
          >
            <Stack
              direction="row"
              spacing={0.75}
              sx={{ alignItems: 'center', flexShrink: 0 }}
            >
              <Switch
                size="small"
                disabled={syncing}
                checked={failoverEnabled}
                onChange={(_, val) => void handleToggleFailover(val)}
              />
              <Tooltip
                title={t('home.components.appProxyHome.failoverTooltip')}
                placement="top"
                disableInteractive
              >
                <Typography
                  variant="caption"
                  noWrap
                  sx={{ fontWeight: 600, cursor: 'help' }}
                >
                  {t('home.components.appProxyHome.failoverLabel')}
                </Typography>
              </Tooltip>

              {/* Segmented Mode Toggle: Country vs Manual Pool */}
              <Box
                role="group"
                sx={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  p: '2px',
                  borderRadius: 1,
                  border: 1,
                  borderColor: 'divider',
                  bgcolor: isDark
                    ? alpha('#ffffff', 0.04)
                    : alpha('#000000', 0.04),
                }}
              >
                {(['country', 'manual'] as const).map((modeKey) => {
                  const active = failoverMode === modeKey
                  return (
                    <Box
                      key={modeKey}
                      component="button"
                      type="button"
                      disabled={syncing || Boolean(switchingCountry)}
                      aria-pressed={active}
                      onClick={() => void handleModeChange(modeKey)}
                      sx={{
                        all: 'unset',
                        px: 0.75,
                        py: 0.1,
                        borderRadius: 0.75,
                        fontSize: 11,
                        lineHeight: 1.5,
                        fontWeight: active ? 600 : 400,
                        cursor:
                          syncing || Boolean(switchingCountry)
                            ? 'default'
                            : 'pointer',
                        color: active ? readablePrimary : 'text.secondary',
                        bgcolor: active
                          ? alpha(
                              theme.palette.primary.main,
                              isDark ? 0.22 : 0.14,
                            )
                          : 'transparent',
                        transition: 'background-color 120ms ease, color 120ms ease',
                        '&:hover': active
                          ? undefined
                          : {
                              color: 'text.primary',
                            },
                      }}
                    >
                      {modeKey === 'country'
                        ? t('home.components.appProxyHome.failoverModeCountry')
                        : t('home.components.appProxyHome.failoverModeManual')}
                    </Box>
                  )
                })}
              </Box>
            </Stack>

            {validActivePoolCount > 0 && !isDisabled ? (
              <Tooltip
                title={t('home.components.appProxyHome.failoverViewCheckedHint')}
                placement="top"
                disableInteractive
              >
                <Typography
                  component="button"
                  type="button"
                  variant="caption"
                  noWrap
                  onClick={handleOpenCheckedPoolView}
                  sx={{
                    all: 'unset',
                    fontSize: '0.75rem',
                    lineHeight: 1.66,
                    color: failoverStatusColor,
                    fontWeight:
                      isScanningNow || (failoverEnabled && proxyActive)
                        ? 500
                        : 400,
                    minWidth: 0,
                    maxWidth: '100%',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    textAlign: 'right',
                    cursor: 'pointer',
                    textDecoration: 'underline',
                    textDecorationStyle: 'dotted',
                    textUnderlineOffset: '3px',
                    '&:hover': {
                      color: readablePrimary,
                    },
                  }}
                >
                  {failoverSubLabel}
                </Typography>
              </Tooltip>
            ) : (
              <Typography
                variant="caption"
                noWrap
                title={failoverSubLabel}
                sx={{
                  color: failoverStatusColor,
                  fontWeight:
                    isScanningNow || (failoverEnabled && proxyActive)
                      ? 500
                      : 400,
                  minWidth: 0,
                  textAlign: 'right',
                }}
              >
                {failoverSubLabel}
              </Typography>
            )}
          </Box>

          {/* Row 1.5: 1-Click Country Pill Strip (Country Mode) */}
          {isCountryMode && countryGroups.length > 0 && (
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 0.5,
              }}
            >
              {visibleCountries.map((country) => {
                const isActive = country.code === normalizedCountry
                const isFallback = !isActive && fallbackSet.has(country.code)
                const isBusy = switchingCountry === country.code
                const tooltipText =
                  country.bestDelay !== null
                    ? `${country.flag} ${country.label} · ${country.bestDelay} ms · ${t('home.components.appProxyHome.failoverCountrySelectHint')}`
                    : `${country.flag} ${country.label} · ${t('home.components.appProxyHome.failoverCountrySelectHint')}`
                return (
                  <Tooltip
                    key={country.code}
                    title={tooltipText}
                    placement="top"
                    disableInteractive
                  >
                    <span>
                      <Chip
                        size="small"
                        disabled={syncing || Boolean(switchingCountry)}
                        onClick={() => void handleSelectCountry(country.code)}
                        icon={
                          isBusy ? (
                            <CircularProgress size={10} />
                          ) : undefined
                        }
                        label={
                          <Box
                            component="span"
                            sx={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 0.4,
                            }}
                          >
                            <span>{country.flag}</span>
                            <span>{country.label}</span>
                            <Box
                              component="span"
                              sx={{
                                fontFamily: 'monospace',
                                fontSize: 10.5,
                                opacity: isActive ? 0.9 : 0.65,
                              }}
                            >
                              {country.count}
                            </Box>
                            {isFallback && (
                              <Box
                                component="span"
                                sx={{
                                  fontSize: 9.5,
                                  fontWeight: 600,
                                  px: 0.35,
                                  borderRadius: 0.5,
                                  bgcolor: alpha(
                                    theme.palette.warning.main,
                                    isDark ? 0.22 : 0.16,
                                  ),
                                  color: isDark
                                    ? lighten(theme.palette.warning.main, 0.2)
                                    : theme.palette.warning.dark,
                                  lineHeight: 1.35,
                                }}
                              >
                                {t(
                                  'home.components.appProxyHome.failoverFallbackTag',
                                )}
                              </Box>
                            )}
                          </Box>
                        }
                        color={isActive ? 'primary' : 'default'}
                        variant={isActive ? 'filled' : 'outlined'}
                        sx={{
                          height: 23,
                          fontSize: 11.5,
                          fontWeight: isActive ? 600 : 400,
                          borderStyle: isFallback ? 'dashed' : 'solid',
                          borderColor: isFallback
                            ? alpha(theme.palette.warning.main, 0.55)
                            : undefined,
                          '& .MuiChip-label': { px: 0.8 },
                          '& .MuiChip-icon': { ml: 0.6, mr: -0.25 },
                        }}
                      />
                    </span>
                  </Tooltip>
                )
              })}

              {(hiddenCountryCount > 0 ||
                (showAllCountries &&
                  countryGroups.length > DEFAULT_VISIBLE_COUNTRIES)) && (
                <Chip
                  size="small"
                  variant="outlined"
                  label={
                    showAllCountries
                      ? t('home.components.appProxyHome.failoverCountryLess')
                      : t('home.components.appProxyHome.failoverCountryMore', {
                          count: hiddenCountryCount,
                        })
                  }
                  onClick={() => setShowAllCountries((prev) => !prev)}
                  sx={{
                    height: 23,
                    fontSize: 11,
                    color: 'text.secondary',
                    borderStyle: 'dashed',
                    '& .MuiChip-label': { px: 0.75 },
                  }}
                />
              )}
            </Box>
          )}

          {/* Row 1.75: Ordered Fallback Countries (Sticky One-Way Degradation on Full Outage) */}
          {isCountryMode && countryGroups.length > 1 && (
            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: 0.45,
                pt: 0.45,
                borderTop: 1,
                borderColor: isDark
                  ? alpha('#ffffff', 0.05)
                  : alpha('#000000', 0.05),
              }}
            >
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 0.5,
                }}
              >
                <Tooltip
                  title={t(
                    'home.components.appProxyHome.failoverFallbackTooltip',
                  )}
                  placement="top"
                  disableInteractive
                >
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{
                      fontSize: 11,
                      cursor: 'help',
                      userSelect: 'none',
                      flexShrink: 0,
                    }}
                  >
                    {t('home.components.appProxyHome.failoverFallbackLabel')}
                  </Typography>
                </Tooltip>

                {normalizedFallbacks.map((code, idx) => {
                  const restricted = isAiRestrictedCountry(code)
                  const flag = countryFlagEmoji(code)
                  const label = getCountryDisplayName(code, isZh)
                  return (
                    <Box
                      key={code}
                      sx={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 0.4,
                      }}
                    >
                      {idx > 0 && (
                        <Typography
                          variant="caption"
                          color="text.disabled"
                          sx={{ fontSize: 10.5 }}
                        >
                          →
                        </Typography>
                      )}
                      <Chip
                        size="small"
                        variant="outlined"
                        disabled={syncing}
                        onDelete={() => void handleRemoveFallbackCountry(code)}
                        label={
                          normalizedFallbacks.length > 1
                            ? `${idx + 1}. ${flag} ${label}`
                            : `${flag} ${label}`
                        }
                        sx={{
                          height: 21,
                          fontSize: 11,
                          borderColor: restricted
                            ? alpha(theme.palette.warning.main, 0.65)
                            : alpha(theme.palette.primary.main, 0.35),
                          bgcolor: restricted
                            ? alpha(
                                theme.palette.warning.main,
                                isDark ? 0.14 : 0.09,
                              )
                            : alpha(
                                theme.palette.primary.main,
                                isDark ? 0.1 : 0.06,
                              ),
                          '& .MuiChip-label': { px: 0.7 },
                          '& .MuiChip-deleteIcon': { fontSize: 13, mr: 0.35 },
                        }}
                      />
                    </Box>
                  )
                })}

                {normalizedFallbacks.length < MAX_FALLBACK_COUNTRIES &&
                  availableFallbackOptions.length > 0 && (
                    <Tooltip
                      open={fallbackMenuOpen ? false : undefined}
                      title={t(
                        'home.components.appProxyHome.failoverFallbackTooltip',
                      )}
                      placement="top"
                      disableInteractive
                    >
                      <span>
                        <Button
                          size="small"
                          variant="text"
                          disabled={syncing || Boolean(switchingCountry)}
                          onClick={(e) =>
                            setFallbackMenuAnchor(e.currentTarget)
                          }
                          sx={{
                            minWidth: 'fit-content',
                            px: 0.65,
                            py: 0.05,
                            fontSize: 11,
                            lineHeight: 1.5,
                            textTransform: 'none',
                            color: readablePrimary,
                            borderRadius: 1,
                            border: '1px dashed',
                            borderColor: alpha(
                              theme.palette.primary.main,
                              isDark ? 0.35 : 0.3,
                            ),
                          }}
                        >
                          {normalizedFallbacks.length === 0
                            ? t(
                                'home.components.appProxyHome.failoverFallbackAdd',
                              )
                            : t(
                                'home.components.appProxyHome.failoverFallbackAddMore',
                              )}
                        </Button>
                      </span>
                    </Tooltip>
                  )}

                <Menu
                  anchorEl={fallbackMenuAnchor}
                  open={fallbackMenuOpen}
                  onClose={() => setFallbackMenuAnchor(null)}
                  anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
                  transformOrigin={{ vertical: 'top', horizontal: 'left' }}
                  slotProps={{
                    paper: {
                      sx: { mt: 0.5, maxHeight: 280, minWidth: 180 },
                    },
                  }}
                >
                  {availableFallbackOptions.map((option) => {
                    const restricted = isAiRestrictedCountry(option.code)
                    return (
                      <MenuItem
                        key={option.code}
                        dense
                        onClick={() =>
                          void handleAddFallbackCountry(option.code)
                        }
                      >
                        <Box
                          sx={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            width: '100%',
                            gap: 1,
                          }}
                        >
                          <Typography variant="caption" noWrap>
                            {`${option.flag} ${option.label} (${option.count})`}
                          </Typography>
                          {restricted && (
                            <Typography
                              variant="caption"
                              sx={{
                                fontSize: 10,
                                color: 'warning.main',
                                flexShrink: 0,
                              }}
                            >
                              {t(
                                'home.components.appProxyHome.failoverFallbackAiMenuHint',
                              )}
                            </Typography>
                          )}
                        </Box>
                      </MenuItem>
                    )
                  })}
                </Menu>
              </Box>

              {hasAiRestrictedFallback && (
                <Typography
                  variant="caption"
                  sx={{
                    fontSize: 10.5,
                    lineHeight: 1.4,
                    color: isDark
                      ? lighten(theme.palette.warning.main, 0.15)
                      : theme.palette.warning.dark,
                  }}
                >
                  {t('home.components.appProxyHome.failoverFallbackAiWarning')}
                </Typography>
              )}

              {degradedFromCountry && (
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 0.75,
                    px: 0.85,
                    py: 0.45,
                    borderRadius: 1,
                    border: 1,
                    borderColor: alpha(theme.palette.warning.main, 0.45),
                    bgcolor: alpha(
                      theme.palette.warning.main,
                      isDark ? 0.14 : 0.1,
                    ),
                  }}
                >
                  <Typography
                    variant="caption"
                    sx={{
                      fontSize: 11,
                      lineHeight: 1.4,
                      color: isDark
                        ? lighten(theme.palette.warning.main, 0.2)
                        : theme.palette.warning.dark,
                      fontWeight: 500,
                      minWidth: 0,
                    }}
                  >
                    {t('home.components.appProxyHome.failoverDegradedBanner', {
                      fromFlag: countryFlagEmoji(degradedFromCountry),
                      fromCountry: getCountryDisplayName(
                        degradedFromCountry,
                        isZh,
                      ),
                      toFlag: selectedCountryFlag,
                      toCountry: selectedCountryName,
                    })}
                  </Typography>
                  <Button
                    size="small"
                    variant="outlined"
                    color="warning"
                    disabled={syncing || Boolean(switchingCountry)}
                    onClick={() =>
                      void handleSelectCountry(degradedFromCountry)
                    }
                    sx={{
                      minWidth: 'fit-content',
                      flexShrink: 0,
                      px: 0.75,
                      py: 0.1,
                      fontSize: 11,
                      lineHeight: 1.4,
                      textTransform: 'none',
                    }}
                  >
                    {t('home.components.appProxyHome.failoverReturnPrimaryBtn', {
                      flag: countryFlagEmoji(degradedFromCountry),
                      country: getCountryDisplayName(
                        degradedFromCountry,
                        isZh,
                      ),
                    })}
                  </Button>
                </Box>
              )}
            </Box>
          )}

          {/* Row 2: Threshold selector on left, manual scan & switch logs on right */}
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 0.75,
              flexWrap: 'wrap',
              pt: 0.5,
              borderTop: 1,
              borderColor: isDark
                ? alpha('#ffffff', 0.06)
                : alpha('#000000', 0.06),
            }}
          >
            <Stack
              direction="row"
              spacing={0.6}
              sx={{ alignItems: 'center', flexShrink: 0 }}
            >
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ fontSize: 11, userSelect: 'none' }}
              >
                {t('home.components.appProxyHome.failoverThresholdLabel')}
              </Typography>
              <Tooltip
                open={thresholdMenuOpen ? false : undefined}
                placement="top"
                disableInteractive
                title={t(
                  'home.components.appProxyHome.failoverThresholdTooltip',
                )}
              >
                <Select
                  variant="standard"
                  disableUnderline
                  size="small"
                  disabled={syncing}
                  open={thresholdMenuOpen}
                  onOpen={() => setThresholdMenuOpen(true)}
                  onClose={() => setThresholdMenuOpen(false)}
                  value={failoverThresholdMs}
                  onChange={(e) =>
                    void handleThresholdChange(Number(e.target.value))
                  }
                  MenuProps={{
                    anchorOrigin: { vertical: 'bottom', horizontal: 'left' },
                    transformOrigin: { vertical: 'top', horizontal: 'left' },
                    slotProps: {
                      paper: {
                        sx: { mt: 0.5, minWidth: 96 },
                      },
                    },
                  }}
                  sx={{
                    fontSize: 11.5,
                    fontFamily: 'monospace',
                    color: 'text.primary',
                    borderRadius: 1,
                    border: 1,
                    borderColor: thresholdMenuOpen ? 'primary.main' : 'divider',
                    bgcolor: isDark
                      ? alpha('#ffffff', 0.04)
                      : alpha('#000000', 0.03),
                    px: 0.75,
                    '&:hover': {
                      borderColor: thresholdMenuOpen
                        ? 'primary.main'
                        : 'text.secondary',
                    },
                    '& .MuiSelect-select': {
                      py: 0.15,
                      pr: '20px !important',
                    },
                    '& .MuiSelect-icon': {
                      fontSize: 16,
                      right: 2,
                    },
                  }}
                >
                  {thresholdOptions.map((ms) => (
                    <MenuItem key={ms} value={ms} dense>
                      <Typography
                        variant="caption"
                        sx={{ fontFamily: 'monospace' }}
                      >
                        {`>${ms}ms`}
                      </Typography>
                    </MenuItem>
                  ))}
                </Select>
              </Tooltip>
            </Stack>

            <Stack
              direction="row"
              spacing={0.5}
              sx={{ alignItems: 'center', flexShrink: 0 }}
            >
              <Tooltip
                title={t('home.components.appProxyHome.failoverScanNow')}
                placement="top"
                disableInteractive
              >
                <span>
                  <Button
                    size="small"
                    variant="text"
                    disabled={isScanningNow || validActivePoolCount === 0}
                    startIcon={
                      isScanningNow ? (
                        <CircularProgress size={12} />
                      ) : (
                        <BoltRounded sx={{ fontSize: 14 }} />
                      )
                    }
                    onClick={() => void handleScanFailoverNow()}
                    sx={{
                      minWidth: 'fit-content',
                      px: 0.6,
                      py: 0.1,
                      fontSize: 11.5,
                      lineHeight: 1.5,
                      textTransform: 'none',
                      color:
                        validActivePoolCount > 0
                          ? readablePrimary
                          : 'text.disabled',
                      '& .MuiButton-startIcon': { mr: 0.35 },
                    }}
                  >
                    {t('home.components.appProxyHome.failoverScanShort')}
                  </Button>
                </span>
              </Tooltip>

              <Button
                size="small"
                variant="text"
                startIcon={<HistoryRounded sx={{ fontSize: 14 }} />}
                onClick={() => {
                  setLogDialogOpen(true)
                  void refreshFailoverStatus()
                }}
                sx={{
                  minWidth: 'fit-content',
                  px: 0.6,
                  py: 0.1,
                  fontSize: 11.5,
                  lineHeight: 1.5,
                  textTransform: 'none',
                  color:
                    failoverLogs.length > 0
                      ? readablePrimary
                      : 'text.secondary',
                  '& .MuiButton-startIcon': { mr: 0.35 },
                }}
              >
                {failoverLogs.length > 0
                  ? `${t('home.components.appProxyHome.failoverLogsButton')} (${failoverLogs.length})`
                  : t('home.components.appProxyHome.failoverLogsButton')}
              </Button>
            </Stack>
          </Box>

          {latestLog && (
            <Typography
              variant="caption"
              noWrap
              title={t('home.components.appProxyHome.failoverRecentSwitch', {
                time: dayjs(latestLog.timestamp).format('MM-DD HH:mm'),
                from: latestLog.fromNode || '—',
                to: latestLog.toNode,
                delay: latestLog.toDelay,
              })}
              onClick={() => {
                setLogDialogOpen(true)
                void refreshFailoverStatus()
              }}
              sx={{
                color: 'text.secondary',
                fontSize: 11,
                cursor: 'pointer',
                pt: 0.35,
                borderTop: 1,
                borderColor: isDark
                  ? alpha('#ffffff', 0.06)
                  : alpha('#000000', 0.06),
                '&:hover': { color: 'text.primary' },
              }}
            >
              {t('home.components.appProxyHome.failoverRecentSwitch', {
                time: dayjs(latestLog.timestamp).format('MM-DD HH:mm'),
                from: latestLog.fromNode || '—',
                to: latestLog.toNode,
                delay: latestLog.toDelay,
              })}
            </Typography>
          )}
        </Box>
      )}

      <Popover
        open={isOpen}
        anchorEl={nodePickerAnchor}
        onClose={handleCloseNodePicker}
        anchorOrigin={{
          vertical: 'bottom',
          horizontal: 'right',
        }}
        transformOrigin={{
          vertical: 'top',
          horizontal: 'right',
        }}
        slotProps={{
          paper: {
            sx: {
              mt: 0.5,
              width: Math.max(nodePickerAnchor?.offsetWidth ?? 0, 380),
              maxWidth: 'calc(100vw - 32px)',
              maxHeight: 'calc(100vh - 32px)',
              border: 1,
              borderColor: isDark
                ? alpha('#ffffff', 0.16)
                : alpha('#000000', 0.14),
              boxShadow: isDark
                ? '0 10px 28px rgba(0, 0, 0, 0.55)'
                : '0 8px 24px rgba(15, 23, 42, 0.14)',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
            },
          },
          transition: {
            onEntered: () => {
              const input = nodeSearchInputRef.current
              if (input) {
                input.focus()
                if (input.value) {
                  input.select()
                }
              }
            },
          },
        }}
      >
        {/* Sticky Filter, Quick Chips & Delay Sort Toolbar */}
        <Box
          sx={{
            p: 1,
            borderBottom: 1,
            borderColor: 'divider',
            display: 'flex',
            flexDirection: 'column',
            gap: 0.75,
          }}
        >
          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
            <TextField
              inputRef={nodeSearchInputRef}
              size="small"
              fullWidth
              value={nodeKeyword}
              onChange={(e) => setNodeKeyword(e.target.value)}
              placeholder={t(
                'home.components.appProxyHome.nodeFilterPlaceholder',
              )}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.nativeEvent.isComposing &&
                  filteredGroupNodes.length === 1
                ) {
                  e.preventDefault()
                  handleSelectNode(filteredGroupNodes[0].name)
                  handleCloseNodePicker()
                }
              }}
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <SearchRounded
                        sx={{ fontSize: 16, color: 'text.secondary' }}
                      />
                    </InputAdornment>
                  ),
                  endAdornment: nodeKeyword ? (
                    <InputAdornment position="end">
                      <IconButton
                        size="small"
                        edge="end"
                        onClick={() => {
                          setNodeKeyword('')
                          nodeSearchInputRef.current?.focus()
                        }}
                        sx={{ p: 0.25 }}
                      >
                        <CloseRounded sx={{ fontSize: 14 }} />
                      </IconButton>
                    </InputAdornment>
                  ) : undefined,
                  sx: { fontSize: 13 },
                },
              }}
            />

            <Tooltip
              placement="top"
              disableInteractive
              title={
                sortNodesByDelay
                  ? t('home.components.appProxyHome.nodeSortDefaultTooltip')
                  : t('home.components.appProxyHome.nodeSortDelayTooltip')
              }
            >
              <Button
                size="small"
                variant={sortNodesByDelay ? 'contained' : 'outlined'}
                startIcon={<SwapVertRounded sx={{ fontSize: 15 }} />}
                onClick={() => setSortNodesByDelay((prev) => !prev)}
                sx={{
                  minWidth: 'fit-content',
                  px: 1,
                  py: 0.5,
                  fontSize: 12,
                  textTransform: 'none',
                  whiteSpace: 'nowrap',
                }}
              >
                {t('home.components.appProxyHome.nodeSortDelay')}
              </Button>
            </Tooltip>

            <Tooltip
              title={t('home.components.appProxyHome.testDelay')}
              placement="top"
              disableInteractive
            >
              <span>
                <IconButton
                  size="small"
                  disabled={
                    testingDelay || !effectiveGroup || groupMembers.length === 0
                  }
                  onClick={() => void handleTestDelay()}
                  sx={{
                    border: 1,
                    borderColor: 'divider',
                    borderRadius: 1,
                    p: 0.65,
                  }}
                >
                  {testingDelay ? (
                    <CircularProgress size={14} />
                  ) : (
                    <NetworkCheckRounded sx={{ fontSize: 15 }} />
                  )}
                </IconButton>
              </span>
            </Tooltip>
          </Stack>

          {/* Quick Filter Chips */}
          <Stack
            direction="row"
            spacing={0.5}
            sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5 }}
          >
            <Chip
              size="small"
              label={t('home.components.appProxyHome.nodeOnlyAvailable')}
              color={onlyAvailable ? 'success' : 'default'}
              variant={onlyAvailable ? 'filled' : 'outlined'}
              onClick={() => setOnlyAvailable((prev) => !prev)}
              sx={{ height: 22, fontSize: 11 }}
            />
            {isCountryMode ? (
              selectedCountryGroup && (
                <Tooltip
                  title={t(
                    'home.components.appProxyHome.nodeCountryPoolChipTooltip',
                  )}
                  placement="top"
                  disableInteractive
                >
                  <Chip
                    size="small"
                    label={t(
                      'home.components.appProxyHome.nodeCountryPoolFilter',
                      {
                        flag: selectedCountryGroup.flag,
                        country: selectedCountryGroup.label,
                        count: selectedCountryGroup.count,
                      },
                    )}
                    color={poolOnly ? 'primary' : 'default'}
                    variant={poolOnly ? 'filled' : 'outlined'}
                    onClick={handleTogglePoolOnly}
                    sx={{ height: 22, fontSize: 11 }}
                  />
                </Tooltip>
              )
            ) : (
              <Tooltip
                title={t('home.components.appProxyHome.nodePoolChipTooltip')}
                placement="top"
                disableInteractive
              >
                <Chip
                  size="small"
                  icon={<CheckBoxRounded sx={{ fontSize: 13 }} />}
                  label={t('home.components.appProxyHome.nodePoolFilter', {
                    count: validPoolInGroup.length,
                  })}
                  color={poolOnly ? 'primary' : 'default'}
                  variant={poolOnly ? 'filled' : 'outlined'}
                  onClick={handleTogglePoolOnly}
                  sx={{
                    height: 22,
                    fontSize: 11,
                    '& .MuiChip-icon': { ml: 0.5, mr: -0.25 },
                  }}
                />
              </Tooltip>
            )}
            {quickRegions.map((region) => {
              const activeRegion = nodeKeyword.trim() === region
              return (
                <Chip
                  key={region}
                  size="small"
                  label={region}
                  color={activeRegion ? 'primary' : 'default'}
                  variant={activeRegion ? 'filled' : 'outlined'}
                  onClick={() =>
                    setNodeKeyword(activeRegion ? '' : region)
                  }
                  sx={{ height: 22, fontSize: 11 }}
                />
              )
            })}
          </Stack>

          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              rowGap: 0.25,
              gap: 1,
              px: 0.25,
            }}
          >
            <Typography variant="caption" color="text.secondary">
              {nodeKeyword.trim() || onlyAvailable || poolOnly
                ? t('home.components.appProxyHome.nodeFilterMatchedCount', {
                    matched: filteredGroupNodes.length,
                    total: groupNodes.length,
                  })
                : t('home.components.appProxyHome.nodeFilterTotalCount', {
                    total: groupNodes.length,
                  })}
            </Typography>

            <Typography
              variant="caption"
              sx={{
                color: testingDelay
                  ? 'info.main'
                  : sortNodesByDelay
                    ? readablePrimary
                    : 'text.secondary',
                fontWeight: sortNodesByDelay ? 500 : 400,
              }}
            >
              {testingDelay
                ? t('home.components.appProxyHome.nodeTestingDelay')
                : sortNodesByDelay
                  ? t('home.components.appProxyHome.nodeSortDelayActive')
                  : t('home.components.appProxyHome.nodeSortDefaultActive')}
            </Typography>
          </Box>

          {!isCountryMode &&
            (failoverNodes.length > 0 ||
              (!poolOnly && missingTopAvailable.length > 0)) && (
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                rowGap: 0.4,
                gap: 0.5,
                pt: 0.5,
                px: 0.25,
                borderTop: 1,
                borderColor: isDark
                  ? alpha('#ffffff', 0.08)
                  : alpha('#000000', 0.08),
              }}
            >
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                {!poolOnly && missingTopAvailable.length > 0 ? (
                  <Button
                    size="small"
                    variant="text"
                    disabled={syncing}
                    onClick={() => void handleAddTopToPool()}
                    sx={{
                      minWidth: 'fit-content',
                      px: 0.5,
                      py: 0.1,
                      fontSize: 11.5,
                      lineHeight: 1.4,
                      textTransform: 'none',
                      color: readablePrimary,
                    }}
                  >
                    {t('home.components.appProxyHome.nodeAddTopToPool', {
                      count: missingTopAvailable.length,
                    })}
                  </Button>
                ) : (
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ fontSize: 11 }}
                  >
                    {t('home.components.appProxyHome.nodeCheckedSummary', {
                      count: validPoolInGroup.length,
                    })}
                  </Typography>
                )}
              </Box>

              <Stack
                direction="row"
                spacing={0.5}
                sx={{ alignItems: 'center', flexShrink: 0 }}
              >
                {filteredCheckedNodes.length > 0 &&
                  filteredCheckedNodes.length < failoverNodes.length && (
                    <Tooltip
                      title={t(
                        'home.components.appProxyHome.nodeUncheckFilteredTooltip',
                      )}
                      placement="top"
                      disableInteractive
                    >
                      <span>
                        <Button
                          size="small"
                          variant="text"
                          color="warning"
                          disabled={syncing}
                          onClick={() => void handleUncheckFiltered()}
                          sx={{
                            minWidth: 'fit-content',
                            px: 0.6,
                            py: 0.1,
                            fontSize: 11.5,
                            lineHeight: 1.4,
                            textTransform: 'none',
                          }}
                        >
                          {t(
                            'home.components.appProxyHome.nodeUncheckFiltered',
                            {
                              count: filteredCheckedNodes.length,
                            },
                          )}
                        </Button>
                      </span>
                    </Tooltip>
                  )}

                {failoverNodes.length > 0 && (
                  <Tooltip
                    title={t(
                      'home.components.appProxyHome.nodeClearPoolTooltip',
                    )}
                    placement="top"
                    disableInteractive
                  >
                    <span>
                      <Button
                        size="small"
                        variant="text"
                        color="warning"
                        disabled={syncing}
                        startIcon={
                          <IndeterminateCheckBoxRounded
                            sx={{ fontSize: 14 }}
                          />
                        }
                        onClick={() => void handleClearPool()}
                        sx={{
                          minWidth: 'fit-content',
                          px: 0.6,
                          py: 0.1,
                          fontSize: 11.5,
                          lineHeight: 1.4,
                          textTransform: 'none',
                          '& .MuiButton-startIcon': { mr: 0.35 },
                        }}
                      >
                        {t('home.components.appProxyHome.nodeClearPool', {
                          count: failoverNodes.length,
                        })}
                      </Button>
                    </span>
                  </Tooltip>
                )}
              </Stack>
            </Box>
          )}
        </Box>

        {/* Filtered & Sorted Node List */}
        {filteredGroupNodes.length === 0 ? (
          <Box sx={{ py: 3, px: 2, textAlign: 'center' }}>
            <Typography variant="body2" color="text.secondary">
              {t('home.components.appProxyHome.nodeFilterEmpty')}
            </Typography>
            {(nodeKeyword.trim() || onlyAvailable || poolOnly) && (
              <Button
                size="small"
                variant="text"
                onClick={() => {
                  setNodeKeyword('')
                  setOnlyAvailable(false)
                  setPoolOnly(false)
                  nodeSearchInputRef.current?.focus()
                }}
                sx={{ mt: 0.5, textTransform: 'none' }}
              >
                {t('home.components.appProxyHome.nodeFilterClear')}
              </Button>
            )}
          </Box>
        ) : (
          <MenuList
            dense
            sx={{
              flex: 1,
              minHeight: 0,
              maxHeight: 360,
              overflowY: 'auto',
              py: 0.5,
            }}
          >
            {filteredGroupNodes.map((node) => {
              const isSelected = node.name === selectedName
              const inPool = !node.isGroup && poolSet.has(node.name)
              const isHotStandby = !node.isGroup && hotStandbySet.has(node.name)
              const delayState = classifyDelay(node.delay, latencyTimeout)
              const delayColor = delayManager.formatDelayColor(
                node.delay,
                latencyTimeout,
              )
              const resolvedDelayColor =
                delayColor === 'primary.main'
                  ? readablePrimary
                  : delayColor || 'text.secondary'
              const delayLabel =
                delayState === 'measured'
                  ? `${node.delay} ms`
                  : delayState === 'timeout'
                    ? t('home.components.appProxyHome.nodeDelayTimeout')
                    : delayState === 'error'
                      ? t('home.components.appProxyHome.nodeDelayError')
                      : delayState === 'testing'
                        ? '...'
                        : ''

              return (
                <MenuItem
                  key={node.name}
                  selected={isSelected}
                  onClick={() => {
                    handleSelectNode(node.name)
                    handleCloseNodePicker()
                  }}
                  sx={{ py: 0.55, px: 1 }}
                >
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      width: '100%',
                      gap: 1,
                      minWidth: 0,
                    }}
                  >
                    <Box
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 0.5,
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      {!node.isGroup ? (
                        !isCountryMode ? (
                          <Checkbox
                            size="small"
                            checked={inPool}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() =>
                              void handleTogglePoolNode(node.name)
                            }
                            slotProps={{
                              input: {
                                'aria-label': t(
                                  'home.components.appProxyHome.nodePoolToggleTooltip',
                                ),
                              },
                            }}
                            sx={{ p: 0.35, ml: -0.25, flexShrink: 0 }}
                          />
                        ) : null
                      ) : (
                        <Tooltip
                          placement="top"
                          disableInteractive
                          enterDelay={400}
                          title={t(
                            'home.components.appProxyHome.nodePoolGroupUnsupported',
                          )}
                        >
                          <Chip
                            size="small"
                            variant="outlined"
                            label={t(
                              'home.components.appProxyHome.nodeGroupBadge',
                            )}
                            sx={{
                              height: 18,
                              fontSize: 10,
                              color: 'text.secondary',
                              flexShrink: 0,
                              '& .MuiChip-label': { px: 0.6 },
                            }}
                          />
                        </Tooltip>
                      )}

                      {isSelected && (
                        <CheckRounded
                          sx={{
                            fontSize: 15,
                            color: readablePrimary,
                            flexShrink: 0,
                          }}
                        />
                      )}
                      <Typography
                        variant="body2"
                        noWrap
                        title={node.name}
                        sx={{
                          fontWeight: isSelected ? 600 : 400,
                          minWidth: 0,
                        }}
                      >
                        {node.name}
                      </Typography>
                    </Box>

                    <Stack
                      direction="row"
                      spacing={0.5}
                      sx={{ alignItems: 'center', flexShrink: 0 }}
                    >
                      {isHotStandby && (
                        <Tooltip
                          placement="top"
                          disableInteractive
                          enterDelay={300}
                          title={t(
                            'home.components.appProxyHome.nodeHotStandbyTooltip',
                          )}
                        >
                          <Chip
                            size="small"
                            label={t(
                              'home.components.appProxyHome.nodeHotStandbyBadge',
                            )}
                            sx={{
                              height: 18,
                              fontSize: 10,
                              fontWeight: 600,
                              bgcolor: alpha(
                                theme.palette.warning.main,
                                isDark ? 0.2 : 0.14,
                              ),
                              color: isDark
                                ? lighten(theme.palette.warning.main, 0.2)
                                : theme.palette.warning.dark,
                              '& .MuiChip-label': { px: 0.6 },
                            }}
                          />
                        </Tooltip>
                      )}
                      {delayLabel && (
                        <Typography
                          variant="caption"
                          sx={{
                            fontFamily: 'monospace',
                            fontWeight: delayState === 'measured' ? 500 : 400,
                            color: resolvedDelayColor,
                            flexShrink: 0,
                          }}
                        >
                          {delayLabel}
                        </Typography>
                      )}
                    </Stack>
                  </Box>
                </MenuItem>
              )
            })}
          </MenuList>
        )}
      </Popover>

      <NodeFailoverLogDialog
        open={logDialogOpen}
        logs={failoverLogs}
        loading={loadingFailover}
        onClose={() => setLogDialogOpen(false)}
        onRefresh={() => void refreshFailoverStatus()}
        onClear={() => void handleClearLogs()}
      />
    </Box>
  )
}
