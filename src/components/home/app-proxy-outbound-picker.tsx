import {
  KeyboardArrowDownRounded,
  NetworkCheckRounded,
} from '@mui/icons-material'
import {
  Box,
  Chip,
  CircularProgress,
  IconButton,
  MenuItem,
  Select,
  Stack,
  Tooltip,
  Typography,
  alpha,
  lighten,
  useTheme,
} from '@mui/material'
import { useLockFn } from 'ahooks'
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'

import { useGroupDelays } from '@/hooks/use-group-delays'
import { useNodeFailover } from '@/hooks/use-node-failover'
import type { NodeFailoverStatus } from '@/services/cmds'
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
  removeNodesFromPool,
} from '@/utils/node-filter-sort'
import {
  countryFlagEmoji,
  detectNodeCountryCode,
  getCountryDisplayName,
  groupNodesByCountry,
  normalizeCountryCode,
  normalizeFallbackCountries,
} from '@/utils/node-region'

import { FailoverControlStrip } from './failover-control-strip'
import { NodeFailoverLogDialog } from './node-failover-log-dialog'
import { OutboundNodePopover } from './outbound-node-popover'

const BUILTIN_NON_PROXY_NAMES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'COMPATIBLE',
  'GLOBAL',
])

interface AppProxyOutboundPickerProps {
  proxyView: ProxyViewV1 | undefined
  activeGroup: ProxyGroupView | undefined
  groupOptions: ProxyGroupView[]
  proxyActive: boolean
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
  const [nodeKeyword, setNodeKeyword] = useState('')
  const [sortNodesByDelay, setSortNodesByDelay] = useState(false)
  const [onlyAvailable, setOnlyAvailable] = useState(false)
  const [poolOnly, setPoolOnly] = useState(false)
  const [scanningPool, setScanningPool] = useState(false)
  const [switchingCountry, setSwitchingCountry] = useState<string | null>(null)
  const [logDialogOpen, setLogDialogOpen] = useState(false)
  const [backoffExpiredUntil, setBackoffExpiredUntil] = useState<number | null>(
    null,
  )
  const nodeTriggerRef = useRef<HTMLDivElement | null>(null)

  const {
    status: failoverStatus,
    loading: loadingFailover,
    refresh: refreshFailoverStatus,
    switchCountry: switchCountryCmd,
    triggerScan: triggerScanCmd,
    clearLogs: clearLogsCmd,
  } = useNodeFailover()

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
    () => groupNodes.filter((node) => !node.isGroup && poolSet.has(node.name)),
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

  const hotStandbySet = useMemo(
    () => new Set(failoverStatus?.hotStandbyNodes ?? []),
    [failoverStatus?.hotStandbyNodes],
  )

  const normalizedFallbacks = useMemo(
    () =>
      normalizeFallbackCountries(normalizedCountry, failoverFallbackCountries),
    [normalizedCountry, failoverFallbackCountries],
  )

  const degradedFromCountry = useMemo(() => {
    if (!isCountryMode) return ''
    const raw = normalizeCountryCode(failoverStatus?.degradedFromCountry) ?? ''
    return raw && raw !== normalizedCountry ? raw : ''
  }, [isCountryMode, failoverStatus?.degradedFromCountry, normalizedCountry])

  const activePoolSet = useMemo(() => {
    if (!isCountryMode) return poolSet
    return new Set(selectedCountryGroup?.nodes.map((node) => node.name) ?? [])
  }, [isCountryMode, poolSet, selectedCountryGroup])

  const validActivePoolCount = isCountryMode
    ? (selectedCountryGroup?.count ?? 0)
    : validPoolInGroup.length

  const syncBackendDelaysToCache = useCallback(
    (status: NodeFailoverStatus, forceOverwrite: boolean) => {
      const groupName = status.targetGroup
      if (!groupName) return
      const checkedAt = status.lastCheckAt ?? 0
      const scanAt = status.lastScanAt ?? checkedAt
      let updated = false

      const applySample = (
        nodeName: string,
        delay: number,
        sampleTs: number,
      ) => {
        const existing = delayManager.getDelayUpdate(nodeName, groupName)
        if (
          !forceOverwrite &&
          existing &&
          (sampleTs === 0 || existing.updatedAt >= sampleTs)
        ) {
          return
        }
        delayManager.setDelay(nodeName, groupName, delay)
        updated = true
      }

      if (status.lastScanDelays) {
        for (const [nodeName, delay] of Object.entries(status.lastScanDelays)) {
          if (typeof delay === 'number') {
            applySample(nodeName, delay, scanAt)
          }
        }
      }
      if (
        status.currentNode &&
        typeof status.currentDelay === 'number' &&
        status.currentDelay >= 0
      ) {
        applySample(status.currentNode, status.currentDelay, checkedAt)
      }
      if (updated) {
        delayManager.notifyGroup(groupName)
      }
    },
    [],
  )

  useEffect(() => {
    if (failoverStatus) {
      syncBackendDelaysToCache(failoverStatus, false)
    }
  }, [failoverStatus, syncBackendDelaysToCache])

  const fullOutageUntil = failoverStatus?.fullOutageUntil ?? null
  useEffect(() => {
    if (!fullOutageUntil) return
    const delayMs = Math.max(0, fullOutageUntil - Date.now()) + 150
    const timer = window.setTimeout(() => {
      setBackoffExpiredUntil(fullOutageUntil)
      void refreshFailoverStatus()
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [fullOutageUntil, refreshFailoverStatus])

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
      const idx = groupNodes.findIndex(
        (item) => item.name === nextNode && !item.isGroup,
      )
      if (idx >= 0) {
        const member = groupMembers[idx]
        if (member) {
          void probeSingleMember(member, effectiveGroup.name)
        }
        if (failoverEnabled && isCountryMode && normalizedCountry) {
          const pickedCountry = detectNodeCountryCode(nextNode)
          if (pickedCountry !== normalizedCountry) {
            showNotice.info(
              t('home.components.appProxyHome.failoverManualOutsideCountryHint', {
                node: nextNode,
                flag: countryFlagEmoji(normalizedCountry),
                country: getCountryDisplayName(normalizedCountry, isZh),
              }),
            )
          }
        }
      }
    },
    [
      effectiveGroup,
      failoverEnabled,
      groupMembers,
      groupNodes,
      isCountryMode,
      isSelectableGroup,
      isZh,
      normalizedCountry,
      onNodeSelect,
      probeSingleMember,
      t,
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

  const handleAddTopToPool = useCallback(
    async (missingTop: string[]) => {
      if (missingTop.length === 0) return
      const merged = [...failoverNodes, ...missingTop]
      await onPatchFailover({ app_proxy_failover_nodes: merged })
      showNotice.success(
        t('home.components.appProxyHome.failoverPoolAddedNotice', {
          count: missingTop.length,
        }),
      )
    },
    [failoverNodes, onPatchFailover, t],
  )

  const handleUncheckFiltered = useCallback(
    async (checkedNames: string[]) => {
      if (checkedNames.length === 0) return
      const targetSet = new Set(checkedNames)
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
          count: checkedNames.length,
        }),
      )
    },
    [failoverEnabled, failoverNodes, onPatchFailover, t],
  )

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
      const nextStatus = await switchCountryCmd(code)
      if (!nextStatus) return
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
      } else if (landedCountry !== code || nextStatus.currentDelay === 0) {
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
      setSwitchingCountry(null)
    }
  })

  const handleAddFallbackCountry = useCallback(
    async (code: string) => {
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
      const nextStatus = await triggerScanCmd()
      if (!nextStatus) return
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
      } else if (
        nextStatus.currentDelay === 0 ||
        Boolean(nextStatus.fullOutageUntil)
      ) {
        showNotice.info(
          'home.components.appProxyHome.failoverScanAllUnavailable',
        )
      } else {
        showNotice.info('home.components.appProxyHome.failoverScanKept')
      }
    } catch (err) {
      showNotice.error(err)
    } finally {
      setScanningPool(false)
    }
  })

  const handleClearLogs = useLockFn(async () => {
    try {
      const ok = await clearLogsCmd()
      if (ok) {
        showNotice.info('home.components.appProxyHome.failoverLogCleared')
      }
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
  const isScanningNow =
    scanningPool || Boolean(switchingCountry) || Boolean(failoverStatus?.scanning)
  const isFullOutageBackoff = Boolean(
    fullOutageUntil && backoffExpiredUntil !== fullOutageUntil,
  )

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

      {isSelectableGroup && (
        <FailoverControlStrip
          isZh={isZh}
          syncing={syncing}
          isDisabled={isDisabled}
          proxyActive={proxyActive}
          failoverEnabled={failoverEnabled}
          failoverMode={failoverMode}
          normalizedCountry={normalizedCountry}
          selectedCountryGroup={selectedCountryGroup}
          countryGroups={countryGroups}
          normalizedFallbacks={normalizedFallbacks}
          degradedFromCountry={degradedFromCountry}
          isFullOutageBackoff={isFullOutageBackoff}
          validActivePoolCount={validActivePoolCount}
          validManualPoolCount={validPoolInGroup.length}
          failoverThresholdMs={failoverThresholdMs}
          isScanningNow={isScanningNow}
          switchingCountry={switchingCountry}
          failoverLogs={failoverLogs}
          onToggleFailover={handleToggleFailover}
          onModeChange={handleModeChange}
          onSelectCountry={handleSelectCountry}
          onAddFallbackCountry={handleAddFallbackCountry}
          onRemoveFallbackCountry={handleRemoveFallbackCountry}
          onThresholdChange={handleThresholdChange}
          onScanNow={handleScanFailoverNow}
          onOpenCheckedPool={handleOpenCheckedPoolView}
          onOpenLogs={() => {
            setLogDialogOpen(true)
            void refreshFailoverStatus()
          }}
        />
      )}

      <OutboundNodePopover
        anchorEl={nodePickerAnchor}
        onClose={handleCloseNodePicker}
        selectedName={selectedName}
        groupNodes={groupNodes}
        hasTestableMembers={Boolean(effectiveGroup && groupMembers.length > 0)}
        testingDelay={testingDelay}
        syncing={syncing}
        latencyTimeout={latencyTimeout}
        isCountryMode={isCountryMode}
        selectedCountryGroup={selectedCountryGroup}
        countryGroups={countryGroups}
        failoverNodes={failoverNodes}
        poolSet={poolSet}
        activePoolSet={activePoolSet}
        validManualPoolCount={validPoolInGroup.length}
        hotStandbySet={hotStandbySet}
        nodeKeyword={nodeKeyword}
        onNodeKeywordChange={setNodeKeyword}
        sortNodesByDelay={sortNodesByDelay}
        onToggleSortByDelay={() => setSortNodesByDelay((prev) => !prev)}
        onlyAvailable={onlyAvailable}
        onToggleOnlyAvailable={() => setOnlyAvailable((prev) => !prev)}
        poolOnly={poolOnly}
        onTogglePoolOnly={handleTogglePoolOnly}
        onResetFilters={() => {
          setNodeKeyword('')
          setOnlyAvailable(false)
          setPoolOnly(false)
        }}
        onTestDelay={handleTestDelay}
        onSelectNode={handleSelectNode}
        onTogglePoolNode={handleTogglePoolNode}
        onAddTopToPool={handleAddTopToPool}
        onUncheckFiltered={handleUncheckFiltered}
        onClearPool={handleClearPool}
      />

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
