import {
  AddRounded,
  AltRouteRounded,
  AppsRounded,
  ArrowDownwardRounded,
  ArrowForwardRounded,
  ArrowUpwardRounded,
  CheckCircleOutlineRounded,
  CheckRounded,
  CloseRounded,
  FolderOpenRounded,
  KeyboardArrowDownRounded,
  LanguageRounded,
  NetworkCheckRounded,
  RefreshRounded,
  RouterRounded,
  SearchRounded,
  ShieldOutlined,
  SpeedOutlined,
  SwapVertRounded,
  SyncRounded,
} from '@mui/icons-material'
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  ButtonGroup,
  Chip,
  CircularProgress,
  Grid,
  IconButton,
  InputAdornment,
  LinearProgress,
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
  useTheme,
} from '@mui/material'
import { open as openFileDialog } from '@tauri-apps/plugin-dialog'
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
import { useNavigate } from 'react-router'

import { Switch } from '@/components/base'
import { getConnectionRootDomain } from '@/components/connection/connection-rule'
import { DailyTrafficChart } from '@/components/connection/daily-traffic-chart'
import { EnhancedCard } from '@/components/home/enhanced-card'
import { EnhancedTrafficStats } from '@/components/home/enhanced-traffic-stats'
import { HomeProfileCard } from '@/components/home/home-profile-card'
import { useProxySelection } from '@/hooks/use-proxy-selection'
import { useSystemState } from '@/hooks/use-system-state'
import { useVerge } from '@/hooks/use-verge'
import { useVisibility } from '@/hooks/use-visibility'
import {
  useAppRefreshers,
  useClashConfigData,
  useProxiesData,
} from '@/providers/app-data-context'
import {
  type AppProxyStatus,
  type InstalledAppInfo,
  getAppProxyStatus,
  listInstalledApps,
  patchClashMode,
  syncAppProxy,
} from '@/services/cmds'
import delayManager from '@/services/delay'
import {
  type DomainTrafficEntry,
  type DomainTrafficRange,
  getRecentDailySeries,
  isDomainCoveredByBypass,
  selectDomainTrafficByRange,
  useDomainTraffic,
} from '@/services/domain-traffic'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { requestService } from '@/services/service-request'
import {
  type InteractableProxyMember,
  isInteractableMember,
  memberDetails,
  resolveMember,
} from '@/types/proxy-view'
import {
  normalizeBypassEntry,
  parseBypassEntries,
} from '@/utils/app-proxy-bypass'
import { DEFAULT_DELAY_TIMEOUT, classifyDelay } from '@/utils/delay'
import { filterAndSortOutboundNodes } from '@/utils/node-filter-sort'
import parseTraffic from '@/utils/parse-traffic'

const formatTraffic = (bytes: number) => parseTraffic(bytes).join(' ')

function formatAppDisplayName(entry: string): string {
  const trimmed = entry.replace(/\/+$/, '')
  const base = trimmed.split('/').pop() || trimmed
  return base.endsWith('.app') ? base.slice(0, -4) : base
}

function parseTunlessCapture(capture?: string | null): {
  activeCount: number
  degraded: boolean
} {
  if (!capture) return { activeCount: 0, degraded: false }
  const lower = capture.toLowerCase()
  const match = capture.match(/(\d+)\s+active/i)
  const activeCount = match ? Number.parseInt(match[1], 10) : 0
  const degraded = lower.includes('degraded') || lower.includes('paused')
  return { activeCount, degraded }
}

interface AppProxyHomeViewProps {
  current: IProfileItem | null | undefined
  onProfileUpdated?: () => void
  showTraffic: boolean
}

export const AppProxyHomeView = ({
  current,
  onProfileUpdated,
  showTraffic,
}: AppProxyHomeViewProps) => {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const pageVisible = useVisibility()

  const { verge, mutateVerge, patchVerge } = useVerge()
  const {
    runState,
    isTunModeAvailable,
    isLoading: isCoreLoading,
  } = useSystemState()
  const { clashConfig } = useClashConfigData()
  const { proxyView } = useProxiesData()
  const { refreshProxy, refreshClashConfig } = useAppRefreshers()
  const domainSnapshot = useDomainTraffic()
  const [domainRange, setDomainRange] = useState<DomainTrafficRange>('today')
  const { select: selectProxy } = useProxySelection({
    onError: (err) => {
      showNotice.error(err)
      refreshProxy()
    },
  })

  const [status, setStatus] = useState<AppProxyStatus | null>(null)
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [testingDelay, setTestingDelay] = useState(false)
  const [delayTick, setDelayTick] = useState(0)
  const [nodePickerAnchor, setNodePickerAnchor] = useState<HTMLElement | null>(
    null,
  )
  const [nodeKeyword, setNodeKeyword] = useState('')
  const [sortNodesByDelay, setSortNodesByDelay] = useState(false)
  const nodeSearchInputRef = useRef<HTMLInputElement | null>(null)
  const [installedApps, setInstalledApps] = useState<InstalledAppInfo[]>([])
  const [inputValue, setInputValue] = useState('')
  const [bypassInput, setBypassInput] = useState('')
  const [bypassMenu, setBypassMenu] = useState<{
    anchorEl: HTMLElement
    exact: string
    root: string
  } | null>(null)

  const enabled = Boolean(verge?.enable_app_proxy_mode)
  const tunEnabled = Boolean(verge?.enable_tun_mode && !enabled)
  const clashMode = (clashConfig?.mode || 'rule').toLowerCase()
  const selectedApps = useMemo(
    () => (verge?.app_proxy_apps ?? []).filter(Boolean),
    [verge?.app_proxy_apps],
  )
  const configuredGroup = (verge?.app_proxy_group ?? '').trim()
  const directCn = verge?.app_proxy_direct_cn ?? true
  const preserveProfileRules = Boolean(verge?.app_proxy_preserve_profile_rules)
  const bypassDomains = useMemo(
    () => (verge?.app_proxy_bypass_domains ?? []).filter(Boolean),
    [verge?.app_proxy_bypass_domains],
  )

  const refreshStatus = useCallback(async () => {
    setLoadingStatus(true)
    try {
      const next = await getAppProxyStatus()
      setStatus(next)
    } catch {
      // Keep previous status if poll fails transiently.
    } finally {
      setLoadingStatus(false)
    }
  }, [])

  useEffect(() => {
    void listInstalledApps()
      .then((apps) => setInstalledApps(apps))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!pageVisible) return
    void refreshStatus()
    if (!enabled) return
    const timer = window.setInterval(() => {
      void refreshStatus()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [enabled, pageVisible, refreshStatus])

  const selectableGroups = useMemo(() => {
    if (!proxyView?.groups) return []
    return proxyView.groups.filter(
      (g) =>
        g.type === 'Selector' &&
        g.name !== '__tunless_outbound__' &&
        g.name !== '__tunless_dns__',
    )
  }, [proxyView])

  const activeGroup = useMemo(() => {
    if (!proxyView?.groups?.length) return undefined
    const visibleGroups = proxyView.groups.filter(
      (g) => g.name !== '__tunless_outbound__' && g.name !== '__tunless_dns__',
    )
    if (configuredGroup) {
      const matched = visibleGroups.find((g) => g.name === configuredGroup)
      if (matched) return matched
    }
    return selectableGroups[0] ?? visibleGroups[0]
  }, [proxyView, configuredGroup, selectableGroups])

  const groupOptions = useMemo(() => {
    if (
      activeGroup &&
      !selectableGroups.some((g) => g.name === activeGroup.name)
    ) {
      return [activeGroup, ...selectableGroups]
    }
    return selectableGroups
  }, [activeGroup, selectableGroups])

  const { groupNodes, groupMembers } = useMemo(() => {
    void delayTick
    if (!proxyView || !activeGroup) {
      return {
        groupNodes: [] as { name: string; delay: number }[],
        groupMembers: [] as InteractableProxyMember[],
      }
    }
    const items: { name: string; delay: number }[] = []
    const members: InteractableProxyMember[] = []
    const seen = new Set<string>()
    for (const memberRef of activeGroup.members) {
      try {
        const resolved = resolveMember(proxyView, memberRef)
        if (!isInteractableMember(resolved)) continue
        const detail = memberDetails(resolved)
        if (
          !detail?.name ||
          detail.name === '__tunless_dns__' ||
          detail.name === '__tunless_outbound__'
        ) {
          continue
        }
        if (seen.has(detail.name)) continue
        seen.add(detail.name)
        const delay = delayManager.getDelayFix(resolved, activeGroup.name)
        items.push({ name: detail.name, delay })
        members.push(resolved)
      } catch {
        // Ignore unresolved members.
      }
    }
    return { groupNodes: items, groupMembers: members }
  }, [proxyView, activeGroup, delayTick])

  const latencyTimeout =
    verge?.default_latency_timeout || DEFAULT_DELAY_TIMEOUT

  const filteredGroupNodes = useMemo(
    () =>
      filterAndSortOutboundNodes(
        groupNodes,
        nodeKeyword,
        sortNodesByDelay,
        latencyTimeout,
      ),
    [groupNodes, nodeKeyword, sortNodesByDelay, latencyTimeout],
  )

  const handleOpenNodePicker = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (!activeGroup || groupNodes.length === 0) return
      setDelayTick((tick) => tick + 1)
      setNodePickerAnchor(event.currentTarget)
    },
    [activeGroup, groupNodes.length],
  )

  const handleCloseNodePicker = useCallback(() => {
    setNodePickerAnchor(null)
  }, [])

  const handleTestDelay = useLockFn(async () => {
    if (!activeGroup || groupMembers.length === 0) return
    setTestingDelay(true)
    try {
      await delayManager.checkListDelay(
        groupMembers,
        activeGroup.name,
        latencyTimeout,
      )
      setDelayTick((tick) => tick + 1)
      setSortNodesByDelay(true)
    } catch (err) {
      showNotice.error(err)
    } finally {
      setTestingDelay(false)
    }
  })

  const recent7dSeries = useMemo(
    () => getRecentDailySeries(domainSnapshot, 7),
    [domainSnapshot],
  )
  const rangedDomainView = useMemo(
    () => selectDomainTrafficByRange(domainSnapshot, domainRange),
    [domainSnapshot, domainRange],
  )
  const domainEntries = rangedDomainView.entries
  const totalProxyUpload = rangedDomainView.totalProxyUpload
  const totalProxyDownload = rangedDomainView.totalProxyDownload
  const totalDirectUpload = rangedDomainView.totalDirectUpload
  const totalDirectDownload = rangedDomainView.totalDirectDownload
  const selectedHomeDate =
    domainRange === 'today'
      ? domainSnapshot.todayKey
      : domainRange.startsWith('day:')
        ? domainRange.slice(4)
        : null

  const handleSelectHomeDate = useCallback(
    (date: string) => {
      if (date === domainSnapshot.todayKey) {
        setDomainRange((prev) => (prev === 'today' ? '7d' : 'today'))
        return
      }
      const target: DomainTrafficRange = `day:${date}`
      setDomainRange((prev) => (prev === target ? 'today' : target))
    },
    [domainSnapshot.todayKey],
  )

  const topDomains = useMemo(() => domainEntries.slice(0, 6), [domainEntries])
  const topDomainMax = useMemo(() => {
    const first = topDomains[0]
    return first ? Math.max(1, first.upload + first.download) : 1
  }, [topDomains])

  const availableOptions = useMemo(() => {
    const selectedSet = new Set(selectedApps)
    return installedApps.filter((app) => !selectedSet.has(app.path))
  }, [installedApps, selectedApps])

  const applyVergePatch = useCallback(
    async (patch: Partial<IVergeConfig>) => {
      setSyncing(true)
      mutateVerge((prev) => ({ ...prev, ...patch }))
      try {
        await patchVerge(patch)
        await refreshStatus()
      } catch (err) {
        mutateVerge()
        showNotice.error(err)
        throw err
      } finally {
        setSyncing(false)
      }
    },
    [mutateVerge, patchVerge, refreshStatus],
  )

  const handleToggleEnabled = useLockFn(async (nextEnabled: boolean) => {
    if (nextEnabled && !isCoreLoading && runState.mode === 'NotRunning') {
      showNotice.error('settings.feedback.errors.sysproxy.coreNotReady')
      return
    }
    if (nextEnabled && selectedApps.length === 0) {
      showNotice.info('settings.modals.appProxy.messages.emptyApps')
      return
    }
    try {
      await applyVergePatch({
        enable_app_proxy_mode: nextEnabled,
        ...(nextEnabled
          ? {
              enable_tun_mode: false,
              enable_system_proxy: false,
            }
          : {}),
      })
    } catch {
      // Notice already shown in applyVergePatch.
    }
  })

  const handleToggleTunFallback = useLockFn(async (nextEnabled: boolean) => {
    if (nextEnabled && !isTunModeAvailable) {
      requestService({
        reason: 'tunNeedsService',
        restore: {
          enable_tun_mode: true,
          enable_app_proxy_mode: false,
          enable_system_proxy: false,
        },
      })
      return
    }
    try {
      await applyVergePatch({
        enable_tun_mode: nextEnabled,
        ...(nextEnabled
          ? {
              enable_app_proxy_mode: false,
              enable_system_proxy: false,
            }
          : {}),
      })
      await refreshClashConfig()
      refreshProxy()
      if (nextEnabled) {
        showNotice.success('home.components.appProxyHome.tunEnabledNotice')
      } else {
        showNotice.info('home.components.appProxyHome.tunDisabledNotice')
      }
    } catch {
      // Notice already shown in applyVergePatch.
    }
  })

  const handleResyncEngine = useLockFn(async () => {
    setSyncing(true)
    try {
      const next = await syncAppProxy()
      setStatus(next)
      showNotice.success('home.components.appProxyHome.resyncSuccess')
    } catch (err) {
      showNotice.error(err)
    } finally {
      setSyncing(false)
    }
  })

  const handleSwitchTunMode = useLockFn(async (nextMode: 'global' | 'rule') => {
    try {
      await mutate(() => patchClashMode(nextMode), {
        id: 'patch-clash-mode',
        errorNotice: false,
      })
      await refreshClashConfig()
      if (nextMode === 'global' && activeGroup?.now) {
        selectProxy('GLOBAL', activeGroup.now)
      }
    } catch (err) {
      showNotice.error(err)
    }
  })

  const handleGroupChange = useLockFn(async (nextGroup: string) => {
    setNodeKeyword('')
    try {
      await applyVergePatch({ app_proxy_group: nextGroup })
    } catch {
      // Notice already shown.
    }
  })

  const handleNodeChange = useCallback(
    (nextNode: string) => {
      if (!activeGroup || !nextNode) return
      selectProxy(activeGroup.name, nextNode, activeGroup.fixed ?? undefined)
      if (tunEnabled && clashMode === 'global') {
        selectProxy('GLOBAL', nextNode)
      }
    },
    [activeGroup, clashMode, selectProxy, tunEnabled],
  )

  const addAppPaths = useLockFn(async (rawPaths: string[]) => {
    const cleaned = rawPaths
      .map((item) => item.trim().replace(/\/+$/, ''))
      .filter((item) => item && !selectedApps.includes(item))
    if (cleaned.length === 0) return

    const nextApps = [...selectedApps, ...cleaned]
    try {
      await applyVergePatch({ app_proxy_apps: nextApps })
      showNotice.success(
        t('home.components.appProxyHome.addedNotice', {
          name:
            cleaned.length === 1
              ? formatAppDisplayName(cleaned[0])
              : `${cleaned.length}`,
        }),
      )
    } catch {
      // Notice already shown.
    }
  })

  const handleAddFromInput = useCallback(() => {
    const raw = inputValue.trim()
    if (!raw) return
    const matched = installedApps.find(
      (app) =>
        app.path === raw || app.name.toLowerCase() === raw.toLowerCase(),
    )
    setInputValue('')
    void addAppPaths([matched ? matched.path : raw])
  }, [addAppPaths, inputValue, installedApps])

  const handleBrowseApp = useLockFn(async () => {
    try {
      const picked = await openFileDialog({
        multiple: true,
        directory: false,
        defaultPath: '/Applications',
        title: t('settings.modals.appProxy.actions.pickApp'),
      })
      if (!picked) return
      const paths = Array.isArray(picked) ? picked : [picked]
      await addAppPaths(paths)
    } catch (err) {
      showNotice.error(err)
    }
  })

  const handleRemoveApp = useLockFn(async (targetPath: string) => {
    const nextApps = selectedApps.filter((item) => item !== targetPath)
    const shouldAutoDisable = enabled && nextApps.length === 0
    try {
      await applyVergePatch({
        app_proxy_apps: nextApps,
        ...(shouldAutoDisable ? { enable_app_proxy_mode: false } : {}),
      })
      if (shouldAutoDisable) {
        showNotice.info('home.components.appProxyHome.autoDisabledEmpty')
      } else {
        showNotice.success(
          t('home.components.appProxyHome.removedNotice', {
            name: formatAppDisplayName(targetPath),
          }),
        )
      }
    } catch {
      // Notice already shown.
    }
  })

  const handleToggleDirectCn = useLockFn(async (nextDirectCn: boolean) => {
    try {
      await applyVergePatch({ app_proxy_direct_cn: nextDirectCn })
      showNotice.success(
        nextDirectCn
          ? 'home.components.appProxyHome.directCnEnabledNotice'
          : 'home.components.appProxyHome.directCnDisabledNotice',
      )
    } catch {
      // Notice already shown.
    }
  })

  const handleTogglePreserveProfileRules = useLockFn(
    async (nextPreserve: boolean) => {
      try {
        await applyVergePatch({
          app_proxy_preserve_profile_rules: nextPreserve,
        })
        showNotice.success(
          nextPreserve
            ? 'home.components.appProxyHome.preserveProfileRulesEnabledNotice'
            : 'home.components.appProxyHome.preserveProfileRulesDisabledNotice',
        )
      } catch {
        // Notice already shown.
      }
    },
  )

  const handleAddBypassFromInput = useLockFn(async () => {
    const raw = bypassInput.trim()
    if (!raw) return
    const { valid, invalid } = parseBypassEntries(raw)
    if (valid.length === 0) {
      showNotice.error('home.components.appProxyHome.bypassInvalidNotice')
      return
    }
    const existingSet = new Set(bypassDomains)
    const toAdd = valid.filter((item) => !existingSet.has(item))
    setBypassInput('')
    if (toAdd.length === 0) {
      if (invalid.length > 0) {
        showNotice.error('home.components.appProxyHome.bypassInvalidNotice')
      }
      return
    }
    try {
      await applyVergePatch({
        app_proxy_bypass_domains: [...bypassDomains, ...toAdd],
      })
      showNotice.success(
        t('home.components.appProxyHome.bypassAddedNotice', {
          name: toAdd.length === 1 ? toAdd[0] : `${toAdd.length}`,
        }),
      )
      if (invalid.length > 0) {
        showNotice.info('home.components.appProxyHome.bypassInvalidNotice')
      }
    } catch {
      // Notice already shown.
    }
  })

  const handleRemoveBypass = useLockFn(async (target: string) => {
    const nextDomains = bypassDomains.filter((item) => item !== target)
    try {
      await applyVergePatch({ app_proxy_bypass_domains: nextDomains })
      showNotice.success(
        t('home.components.appProxyHome.bypassRemovedNotice', {
          name: target,
        }),
      )
    } catch {
      // Notice already shown.
    }
  })

  const handleQuickBypassDomain = useLockFn(async (rawTarget: string) => {
    const normalized = normalizeBypassEntry(rawTarget)
    if (!normalized) return
    if (
      bypassDomains.includes(normalized) ||
      isDomainCoveredByBypass(rawTarget, bypassDomains)
    ) {
      return
    }
    try {
      await applyVergePatch({
        app_proxy_bypass_domains: [...bypassDomains, normalized],
      })
      showNotice.success(
        t('home.components.appProxyHome.bypassAddedNotice', {
          name: normalized,
        }),
      )
    } catch {
      // Notice already shown.
    }
  })

  const handleTopDomainBypassClick = async (
    event: MouseEvent<HTMLElement>,
    item: DomainTrafficEntry,
  ) => {
    if (item.isIp) {
      await handleQuickBypassDomain(item.domain)
      return
    }
    const anchorEl = event.currentTarget
    const root = await getConnectionRootDomain(item.domain).catch(
      () => undefined,
    )
    if (root && root !== item.domain) {
      setBypassMenu({ anchorEl, exact: item.domain, root })
      return
    }
    await handleQuickBypassDomain(item.domain)
  }

  const isRunning = Boolean(enabled && status?.running)
  const tunlessMissing = Boolean(status && !status.tunless_installed)
  const { activeCount, degraded } = useMemo(
    () => parseTunlessCapture(status?.capture),
    [status?.capture],
  )

  const tunModeLabel =
    clashMode === 'global'
      ? t('home.components.appProxyHome.tunModeGlobal')
      : clashMode === 'direct'
        ? t('home.components.appProxyHome.tunModeDirect')
        : t('home.components.appProxyHome.tunModeRule')

  const statusText = syncing
    ? t('home.components.appProxyHome.statusSyncing')
    : tunEnabled
      ? t('home.components.appProxyHome.tunFallbackRunning', {
          mode: tunModeLabel,
        })
      : isRunning
        ? degraded
          ? t('home.components.appProxyHome.statusDegraded')
          : activeCount > 0
            ? t('home.components.appProxyHome.statusRunning', {
                count: activeCount,
              })
            : t('home.components.appProxyHome.statusRunningSimple')
        : t('home.components.appProxyHome.statusStopped')

  const statusDotColor = syncing
    ? theme.palette.info.main
    : tunEnabled
      ? theme.palette.warning.main
      : tunlessMissing || (isRunning && degraded)
        ? theme.palette.warning.main
        : isRunning
          ? theme.palette.success.main
          : theme.palette.text.disabled

  return (
    <Grid container spacing={1.5} columns={{ xs: 6, sm: 6, md: 12 }}>
      {/* Top Left: Subscription Card */}
      <Grid size={6}>
        <HomeProfileCard
          current={current}
          onProfileUpdated={onProfileUpdated}
        />
      </Grid>

      {/* Top Right: App Proxy Control & Outbound Node */}
      <Grid size={6}>
        <EnhancedCard
          title={t('home.components.appProxyHome.controlTitle')}
          icon={<ShieldOutlined />}
          iconColor={tunEnabled ? 'warning' : isRunning ? 'success' : 'primary'}
          action={
            <Switch
              edge="end"
              disabled={syncing || tunlessMissing}
              checked={enabled}
              onChange={(_, val) => void handleToggleEnabled(val)}
            />
          }
        >
          <Stack spacing={1.5} sx={{ height: '100%', justifyContent: 'space-between' }}>
            {tunlessMissing && !tunEnabled ? (
              <Alert severity="warning" sx={{ py: 0.5 }}>
                {t('settings.modals.appProxy.messages.tunlessMissing', {
                  path: status?.tunless_path ?? '/Applications/Tunless.app',
                })}
              </Alert>
            ) : (
              <Box
                sx={{
                  px: 1.5,
                  py: 1,
                  borderRadius: 1.5,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 1,
                  bgcolor:
                    tunEnabled || (isRunning && degraded)
                      ? alpha(theme.palette.warning.main, isDark ? 0.14 : 0.1)
                      : isRunning
                        ? alpha(theme.palette.success.main, isDark ? 0.14 : 0.1)
                        : alpha(
                            theme.palette.text.primary,
                            isDark ? 0.05 : 0.04,
                          ),
                  border: 1,
                  borderColor:
                    tunEnabled || (isRunning && degraded)
                      ? alpha(theme.palette.warning.main, 0.4)
                      : isRunning
                        ? alpha(theme.palette.success.main, 0.35)
                        : 'divider',
                }}
              >
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 1,
                    minWidth: 0,
                  }}
                >
                  <Box
                    sx={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      flexShrink: 0,
                      bgcolor: statusDotColor,
                      boxShadow: tunEnabled
                        ? `0 0 0 3px ${alpha(theme.palette.warning.main, 0.25)}`
                        : isRunning
                          ? `0 0 0 3px ${alpha(theme.palette.success.main, 0.25)}`
                          : 'none',
                    }}
                  />
                  <Typography
                    variant="body2"
                    noWrap
                    title={statusText}
                    sx={{
                      fontWeight: tunEnabled || isRunning ? 500 : 400,
                      color:
                        tunEnabled || isRunning
                          ? 'text.primary'
                          : 'text.secondary',
                    }}
                  >
                    {statusText}
                  </Typography>
                </Box>
                <Stack direction="row" spacing={0.25} sx={{ alignItems: 'center' }}>
                  {enabled && (
                    <Tooltip title={t('home.components.appProxyHome.resyncEngine')}>
                      <span>
                        <IconButton
                          size="small"
                          disabled={syncing}
                          color={!isRunning || degraded ? 'warning' : 'default'}
                          onClick={() => void handleResyncEngine()}
                          sx={{ p: 0.5 }}
                        >
                          <SyncRounded sx={{ fontSize: 16 }} />
                        </IconButton>
                      </span>
                    </Tooltip>
                  )}
                  <Tooltip title={t('settings.modals.appProxy.actions.refresh')}>
                    <span>
                      <IconButton
                        size="small"
                        disabled={loadingStatus}
                        onClick={() => void refreshStatus()}
                        sx={{ p: 0.5 }}
                      >
                        <RefreshRounded sx={{ fontSize: 16 }} />
                      </IconButton>
                    </span>
                  </Tooltip>
                </Stack>
              </Box>
            )}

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
                  {groupOptions.length > 1 ? (
                    <Select
                      variant="standard"
                      disableUnderline
                      size="small"
                      disabled={syncing}
                      value={activeGroup?.name ?? ''}
                      onChange={(e) => void handleGroupChange(e.target.value)}
                      sx={{
                        fontSize: 12,
                        color: 'text.secondary',
                        '& .MuiSelect-select': { py: 0, pr: '20px !important' },
                      }}
                    >
                      {groupOptions.map((group) => (
                        <MenuItem key={group.name} value={group.name}>
                          <Typography variant="caption">{group.name}</Typography>
                        </MenuItem>
                      ))}
                    </Select>
                  ) : activeGroup ? (
                    <Typography variant="caption" color="text.secondary">
                      {activeGroup.name}
                    </Typography>
                  ) : null}

                  <Tooltip title={t('home.components.appProxyHome.testDelay')}>
                    <span>
                      <IconButton
                        size="small"
                        disabled={
                          testingDelay ||
                          !activeGroup ||
                          groupMembers.length === 0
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

              {(() => {
                const selectedName = activeGroup?.now ?? ''
                const currentNode = selectedName
                  ? groupNodes.find((n) => n.name === selectedName)
                  : undefined
                const currentDelayState = currentNode
                  ? classifyDelay(currentNode.delay, latencyTimeout)
                  : 'untested'
                const currentDelayColor = currentNode
                  ? delayManager.formatDelayColor(
                      currentNode.delay,
                      latencyTimeout,
                    )
                  : ''
                const currentDelayChipColor =
                  currentDelayColor === 'warning.main'
                    ? theme.palette.warning.main
                    : currentDelayColor === 'primary.main'
                      ? theme.palette.primary.main
                      : currentDelayColor === 'error.main'
                        ? theme.palette.error.main
                        : theme.palette.success.main
                const isDisabled = !activeGroup || groupNodes.length === 0
                const isOpen = Boolean(nodePickerAnchor)

                return (
                  <>
                    <Box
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
                          setDelayTick((tick) => tick + 1)
                          setNodePickerAnchor(e.currentTarget)
                        }
                      }}
                      sx={{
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
                        opacity: isDisabled ? 0.5 : 1,
                        transition: 'border-color 120ms ease',
                        '&:hover': isDisabled
                          ? undefined
                          : {
                              borderColor: isOpen
                                ? 'primary.main'
                                : 'text.primary',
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
                            currentDelayState === 'error') && (
                            <Chip
                              size="small"
                              label={
                                currentDelayState === 'measured'
                                  ? `${currentNode.delay} ms`
                                  : currentDelayState === 'timeout'
                                    ? t('home.components.appProxyHome.nodeDelayTimeout')
                                    : t('home.components.appProxyHome.nodeDelayError')
                              }
                              sx={{
                                height: 20,
                                fontSize: 11,
                                fontFamily: 'monospace',
                                bgcolor: alpha(currentDelayChipColor, 0.12),
                                color: currentDelayChipColor,
                              }}
                            />
                          )}
                        <KeyboardArrowDownRounded
                          sx={{
                            fontSize: 18,
                            color: 'text.secondary',
                            transform: isOpen ? 'rotate(180deg)' : 'none',
                            transition: 'transform 150ms ease',
                          }}
                        />
                      </Stack>
                    </Box>

                    <Popover
                      open={isOpen}
                      anchorEl={nodePickerAnchor}
                      onClose={handleCloseNodePicker}
                      anchorOrigin={{
                        vertical: 'bottom',
                        horizontal: 'left',
                      }}
                      transformOrigin={{
                        vertical: 'top',
                        horizontal: 'left',
                      }}
                      slotProps={{
                        paper: {
                          sx: {
                            mt: 0.5,
                            width: Math.max(
                              nodePickerAnchor?.offsetWidth ?? 0,
                              380,
                            ),
                            maxWidth: 'calc(100vw - 32px)',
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
                      {/* Sticky Filter & Delay Sort Toolbar */}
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
                        <Stack
                          direction="row"
                          spacing={0.75}
                          sx={{ alignItems: 'center' }}
                        >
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
                                filteredGroupNodes.length === 1
                              ) {
                                e.preventDefault()
                                handleNodeChange(filteredGroupNodes[0].name)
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
                            title={
                              sortNodesByDelay
                                ? t(
                                    'home.components.appProxyHome.nodeSortDefaultTooltip',
                                  )
                                : t(
                                    'home.components.appProxyHome.nodeSortDelayTooltip',
                                  )
                            }
                          >
                            <Button
                              size="small"
                              variant={
                                sortNodesByDelay ? 'contained' : 'outlined'
                              }
                              startIcon={
                                <SwapVertRounded sx={{ fontSize: 15 }} />
                              }
                              onClick={() =>
                                setSortNodesByDelay((prev) => !prev)
                              }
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
                          >
                            <span>
                              <IconButton
                                size="small"
                                disabled={
                                  testingDelay ||
                                  !activeGroup ||
                                  groupMembers.length === 0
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

                        <Box
                          sx={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            px: 0.25,
                          }}
                        >
                          <Typography variant="caption" color="text.secondary">
                            {nodeKeyword.trim()
                              ? t(
                                  'home.components.appProxyHome.nodeFilterMatchedCount',
                                  {
                                    matched: filteredGroupNodes.length,
                                    total: groupNodes.length,
                                  },
                                )
                              : t(
                                  'home.components.appProxyHome.nodeFilterTotalCount',
                                  {
                                    total: groupNodes.length,
                                  },
                                )}
                          </Typography>
                          <Typography
                            variant="caption"
                            color={
                              testingDelay
                                ? 'info.main'
                                : sortNodesByDelay
                                  ? 'primary.main'
                                  : 'text.secondary'
                            }
                            sx={{ fontWeight: sortNodesByDelay ? 500 : 400 }}
                          >
                            {testingDelay
                              ? t('home.components.appProxyHome.nodeTestingDelay')
                              : sortNodesByDelay
                                ? t(
                                    'home.components.appProxyHome.nodeSortDelayActive',
                                  )
                                : t(
                                    'home.components.appProxyHome.nodeSortDefaultActive',
                                  )}
                          </Typography>
                        </Box>
                      </Box>

                      {/* Filtered & Sorted Node List */}
                      {filteredGroupNodes.length === 0 ? (
                        <Box sx={{ py: 3, px: 2, textAlign: 'center' }}>
                          <Typography variant="body2" color="text.secondary">
                            {t('home.components.appProxyHome.nodeFilterEmpty')}
                          </Typography>
                          {nodeKeyword.trim() && (
                            <Button
                              size="small"
                              variant="text"
                              onClick={() => {
                                setNodeKeyword('')
                                nodeSearchInputRef.current?.focus()
                              }}
                              sx={{ mt: 0.5, textTransform: 'none' }}
                            >
                              {t(
                                'home.components.appProxyHome.nodeFilterClear',
                              )}
                            </Button>
                          )}
                        </Box>
                      ) : (
                        <MenuList
                          dense
                          sx={{
                            maxHeight: 360,
                            overflowY: 'auto',
                            py: 0.5,
                          }}
                        >
                          {filteredGroupNodes.map((node) => {
                            const isSelected = node.name === selectedName
                            const delayState = classifyDelay(
                              node.delay,
                              latencyTimeout,
                            )
                            const delayColor = delayManager.formatDelayColor(
                              node.delay,
                              latencyTimeout,
                            )
                            const delayLabel =
                              delayState === 'measured'
                                ? `${node.delay} ms`
                                : delayState === 'timeout'
                                  ? t(
                                      'home.components.appProxyHome.nodeDelayTimeout',
                                    )
                                  : delayState === 'error'
                                    ? t(
                                        'home.components.appProxyHome.nodeDelayError',
                                      )
                                    : delayState === 'testing'
                                      ? '...'
                                      : ''

                            return (
                              <MenuItem
                                key={node.name}
                                selected={isSelected}
                                onClick={() => {
                                  handleNodeChange(node.name)
                                  handleCloseNodePicker()
                                }}
                                sx={{ py: 0.75, px: 1.5 }}
                              >
                                <Box
                                  sx={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    width: '100%',
                                    gap: 1.5,
                                    minWidth: 0,
                                  }}
                                >
                                  <Box
                                    sx={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: 0.75,
                                      minWidth: 0,
                                      flex: 1,
                                    }}
                                  >
                                    {isSelected && (
                                      <CheckRounded
                                        sx={{
                                          fontSize: 15,
                                          color: 'primary.main',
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

                                  {delayLabel && (
                                    <Typography
                                      variant="caption"
                                      sx={{
                                        fontFamily: 'monospace',
                                        fontWeight:
                                          delayState === 'measured' ? 500 : 400,
                                        color: delayColor || 'text.secondary',
                                        flexShrink: 0,
                                      }}
                                    >
                                      {delayLabel}
                                    </Typography>
                                  )}
                                </Box>
                              </MenuItem>
                            )
                          })}
                        </MenuList>
                      )}
                    </Popover>
                  </>
                )
              })()}
            </Box>

            <Box
              sx={{
                pt: 1,
                borderTop: 1,
                borderColor: 'divider',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1,
              }}
            >
              <Tooltip title={t('home.components.appProxyHome.tunFallbackTooltip')}>
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.75,
                    minWidth: 0,
                  }}
                >
                  <RouterRounded
                    sx={{
                      fontSize: 16,
                      color: tunEnabled ? 'warning.main' : 'text.secondary',
                      flexShrink: 0,
                    }}
                  />
                  <Typography
                    variant="caption"
                    noWrap
                    sx={{
                      fontWeight: tunEnabled ? 600 : 500,
                      color: tunEnabled ? 'warning.main' : 'text.secondary',
                    }}
                  >
                    {t('home.components.appProxyHome.tunFallbackLabel')}
                  </Typography>
                </Box>
              </Tooltip>

              <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                {tunEnabled && (
                  <Chip
                    size="small"
                    clickable
                    onClick={() =>
                      void handleSwitchTunMode(
                        clashMode === 'global' ? 'rule' : 'global',
                      )
                    }
                    label={tunModeLabel}
                    sx={{
                      height: 20,
                      fontSize: 11,
                      bgcolor: alpha(theme.palette.warning.main, 0.14),
                      color: 'warning.main',
                      fontWeight: 600,
                    }}
                  />
                )}
                <Switch
                  size="small"
                  edge="end"
                  disabled={syncing}
                  checked={tunEnabled}
                  onChange={(_, val) => void handleToggleTunFallback(val)}
                />
              </Stack>
            </Box>
          </Stack>
        </EnhancedCard>
      </Grid>

      {/* Middle Full-Width: Proxied Applications Card */}
      <Grid size={12}>
        <EnhancedCard
          title={t('home.components.appProxyHome.appsTitle', {
            count: selectedApps.length,
          })}
          icon={<AppsRounded />}
          iconColor="info"
          action={
            <Button
              size="small"
              variant="outlined"
              disabled={syncing}
              startIcon={<FolderOpenRounded />}
              onClick={() => void handleBrowseApp()}
              sx={{ textTransform: 'none' }}
            >
              {t('home.components.appProxyHome.browseApps')}
            </Button>
          }
        >
          <Stack spacing={1.5}>
            {syncing && (
              <LinearProgress sx={{ borderRadius: 1, height: 3 }} />
            )}

            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              <Autocomplete
                freeSolo
                fullWidth
                size="small"
                disabled={syncing}
                value={null}
                options={availableOptions}
                getOptionLabel={(option) =>
                  typeof option === 'string'
                    ? option
                    : `${option.name} (${option.path})`
                }
                inputValue={inputValue}
                onInputChange={(_, val, reason) => {
                  if (reason === 'input' || reason === 'clear') {
                    setInputValue(val)
                  } else if (reason === 'reset') {
                    setInputValue('')
                  }
                }}
                onChange={(_, value) => {
                  setInputValue('')
                  if (!value) return
                  if (typeof value === 'string') {
                    const raw = value.trim()
                    if (!raw) return
                    const matched = installedApps.find(
                      (app) =>
                        app.path === raw ||
                        app.name.toLowerCase() === raw.toLowerCase(),
                    )
                    void addAppPaths([matched ? matched.path : raw])
                  } else {
                    void addAppPaths([value.path])
                  }
                }}
                renderOption={(props, option) => {
                  const { key: _key, ...optionProps } = props
                  return (
                    <li key={option.path} {...optionProps}>
                      <Box>
                        <Typography variant="body2">{option.name}</Typography>
                        <Typography variant="caption" color="text.secondary">
                          {option.path}
                        </Typography>
                      </Box>
                    </li>
                  )
                }}
                renderInput={(params) => (
                  <TextField
                    {...params}
                    placeholder={t(
                      'home.components.appProxyHome.searchPlaceholder',
                    )}
                  />
                )}
              />

              <Tooltip title={t('settings.modals.appProxy.actions.add')}>
                <span>
                  <IconButton
                    color="primary"
                    disabled={syncing || !inputValue.trim()}
                    onClick={handleAddFromInput}
                    sx={{
                      border: 1,
                      borderColor: 'divider',
                      borderRadius: 1.5,
                    }}
                  >
                    <AddRounded fontSize="small" />
                  </IconButton>
                </span>
              </Tooltip>
            </Stack>

            {selectedApps.length === 0 ? (
              <Box
                sx={{
                  py: 3,
                  px: 2,
                  textAlign: 'center',
                  borderRadius: 1.5,
                  border: '1px dashed',
                  borderColor: 'divider',
                  bgcolor: alpha(
                    theme.palette.text.primary,
                    isDark ? 0.02 : 0.015,
                  ),
                }}
              >
                <Typography variant="body2" color="text.secondary">
                  {t('home.components.appProxyHome.emptyHint')}
                </Typography>
              </Box>
            ) : (
              <Grid
                container
                spacing={1.25}
                columns={{ xs: 6, sm: 12 }}
              >
                {selectedApps.map((appPath) => (
                  <Grid size={6} key={appPath}>
                    <Box
                      sx={{
                        px: 1.5,
                        py: 1,
                        borderRadius: 1.5,
                        border: 1,
                        borderColor: 'divider',
                        bgcolor: isDark
                          ? alpha('#ffffff', 0.03)
                          : alpha(theme.palette.primary.main, 0.025),
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 1.25,
                        transition: 'border-color 0.15s, background-color 0.15s',
                        '&:hover': {
                          borderColor: alpha(theme.palette.primary.main, 0.45),
                        },
                      }}
                    >
                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 1.25,
                          minWidth: 0,
                          flex: 1,
                        }}
                      >
                        <Box
                          sx={{
                            width: 32,
                            height: 32,
                            borderRadius: 1.25,
                            flexShrink: 0,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            bgcolor: alpha(theme.palette.primary.main, 0.12),
                            color: 'primary.main',
                          }}
                        >
                          <AppsRounded sx={{ fontSize: 18 }} />
                        </Box>
                        <Box sx={{ minWidth: 0, flex: 1 }}>
                          <Typography
                            variant="body2"
                            noWrap
                            sx={{ fontWeight: 600, lineHeight: 1.3 }}
                          >
                            {formatAppDisplayName(appPath)}
                          </Typography>
                          <Tooltip title={appPath} placement="bottom-start">
                            <Typography
                              variant="caption"
                              color="text.secondary"
                              noWrap
                              sx={{ display: 'block', lineHeight: 1.3 }}
                            >
                              {appPath}
                            </Typography>
                          </Tooltip>
                        </Box>
                      </Box>

                      <IconButton
                        size="small"
                        disabled={syncing}
                        onClick={() => void handleRemoveApp(appPath)}
                        sx={{
                          flexShrink: 0,
                          color: 'text.secondary',
                          '&:hover': {
                            color: 'error.main',
                            bgcolor: alpha(theme.palette.error.main, 0.1),
                          },
                        }}
                      >
                        <CloseRounded sx={{ fontSize: 16 }} />
                      </IconButton>
                    </Box>
                  </Grid>
                ))}
              </Grid>
            )}
          </Stack>
        </EnhancedCard>
      </Grid>

      {/* Direct Bypass Domains & CN Direct Card */}
      <Grid size={12}>
        <EnhancedCard
          title={t('home.components.appProxyHome.bypassTitle')}
          icon={<AltRouteRounded />}
          iconColor="success"
          action={
            <Stack
              direction="row"
              spacing={1.5}
              sx={{ alignItems: 'center', flexWrap: 'wrap' }}
            >
              <Tooltip
                title={t(
                  'home.components.appProxyHome.preserveProfileRulesTooltip',
                )}
              >
                <Stack
                  direction="row"
                  spacing={0.5}
                  sx={{ alignItems: 'center' }}
                >
                  <Typography
                    variant="body2"
                    color="text.secondary"
                    sx={{ fontSize: 13, userSelect: 'none' }}
                  >
                    {t(
                      'home.components.appProxyHome.preserveProfileRulesLabel',
                    )}
                  </Typography>
                  <Switch
                    size="small"
                    edge="end"
                    disabled={syncing}
                    checked={preserveProfileRules}
                    onChange={(_, val) =>
                      void handleTogglePreserveProfileRules(val)
                    }
                  />
                </Stack>
              </Tooltip>
              <Tooltip title={t('home.components.appProxyHome.directCnTooltip')}>
                <Stack
                  direction="row"
                  spacing={0.5}
                  sx={{ alignItems: 'center' }}
                >
                  <Typography
                    variant="body2"
                    color="text.secondary"
                    sx={{ fontSize: 13, userSelect: 'none' }}
                  >
                    {t('home.components.appProxyHome.directCnLabel')}
                  </Typography>
                  <Switch
                    size="small"
                    edge="end"
                    disabled={syncing}
                    checked={directCn}
                    onChange={(_, val) => void handleToggleDirectCn(val)}
                  />
                </Stack>
              </Tooltip>
            </Stack>
          }
        >
          <Stack spacing={1.25}>
            <Typography variant="caption" color="text.secondary">
              {t('home.components.appProxyHome.bypassHint')}
            </Typography>

            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              <TextField
                fullWidth
                size="small"
                disabled={syncing}
                value={bypassInput}
                onChange={(e) => setBypassInput(e.target.value)}
                placeholder={t(
                  'home.components.appProxyHome.bypassPlaceholder',
                )}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && bypassInput.trim()) {
                    e.preventDefault()
                    void handleAddBypassFromInput()
                  }
                }}
              />

              <Tooltip title={t('settings.modals.appProxy.actions.add')}>
                <span>
                  <IconButton
                    color="primary"
                    disabled={syncing || !bypassInput.trim()}
                    onClick={() => void handleAddBypassFromInput()}
                    sx={{
                      border: 1,
                      borderColor: 'divider',
                      borderRadius: 1.5,
                    }}
                  >
                    <AddRounded fontSize="small" />
                  </IconButton>
                </span>
              </Tooltip>
            </Stack>

            {bypassDomains.length === 0 ? (
              <Box
                sx={{
                  py: 2,
                  px: 2,
                  textAlign: 'center',
                  borderRadius: 1.5,
                  border: '1px dashed',
                  borderColor: 'divider',
                  bgcolor: alpha(
                    theme.palette.text.primary,
                    isDark ? 0.02 : 0.015,
                  ),
                }}
              >
                <Typography variant="body2" color="text.secondary">
                  {t('home.components.appProxyHome.bypassEmptyHint')}
                </Typography>
              </Box>
            ) : (
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                {bypassDomains.map((domain) => (
                  <Chip
                    key={domain}
                    label={domain}
                    size="small"
                    variant="outlined"
                    disabled={syncing}
                    onDelete={() => void handleRemoveBypass(domain)}
                    sx={{
                      borderRadius: 1.25,
                      bgcolor: isDark
                        ? alpha('#ffffff', 0.03)
                        : alpha(theme.palette.success.main, 0.04),
                      borderColor: alpha(theme.palette.success.main, 0.35),
                      '& .MuiChip-label': {
                        fontFamily: 'monospace',
                        fontSize: 12.5,
                      },
                    }}
                  />
                ))}
              </Box>
            )}
          </Stack>
        </EnhancedCard>
      </Grid>

      {/* Top Domains & Daily Traffic Card */}
      <Grid size={12}>
        <EnhancedCard
          title={t('home.components.appProxyHome.domainStatsTitle', {
            count: domainEntries.length,
          })}
          icon={<LanguageRounded />}
          iconColor="primary"
          action={
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              {(totalProxyUpload +
                totalProxyDownload +
                totalDirectUpload +
                totalDirectDownload >
                0 ||
                domainEntries.length > 0) && (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ display: { xs: 'none', sm: 'inline' } }}
                >
                  {`${t('connections.domainStats.routeProxy')} ${formatTraffic(totalProxyUpload + totalProxyDownload)} · ${t('connections.domainStats.routeDirect')} ${formatTraffic(totalDirectUpload + totalDirectDownload)}`}
                </Typography>
              )}
              <Button
                size="small"
                variant="text"
                endIcon={<ArrowForwardRounded sx={{ fontSize: 15 }} />}
                onClick={() =>
                  void navigate(
                    `/connections?tab=domains&range=${encodeURIComponent(domainRange)}`,
                  )
                }
                sx={{ textTransform: 'none', minWidth: 'fit-content' }}
              >
                {t('home.components.appProxyHome.viewAllDomains')}
              </Button>
            </Stack>
          }
        >
          <Stack spacing={1.25}>
            {/* Period Switcher */}
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 1,
              }}
            >
              <Stack
                direction="row"
                spacing={0.75}
                sx={{ alignItems: 'center', flexWrap: 'wrap' }}
              >
                <ButtonGroup size="small" variant="outlined">
                  <Button
                    variant={domainRange === 'today' ? 'contained' : 'outlined'}
                    onClick={() => setDomainRange('today')}
                    sx={{ px: 1.25, py: 0.25, fontSize: 12, textTransform: 'none' }}
                  >
                    {t('connections.domainStats.rangeToday')}
                  </Button>
                  <Button
                    variant={domainRange === '7d' ? 'contained' : 'outlined'}
                    onClick={() => setDomainRange('7d')}
                    sx={{ px: 1.25, py: 0.25, fontSize: 12, textTransform: 'none' }}
                  >
                    {t('connections.domainStats.range7d')}
                  </Button>
                  <Button
                    variant={domainRange === 'all' ? 'contained' : 'outlined'}
                    onClick={() => setDomainRange('all')}
                    sx={{ px: 1.25, py: 0.25, fontSize: 12, textTransform: 'none' }}
                  >
                    {t('connections.domainStats.rangeAll')}
                  </Button>
                </ButtonGroup>

                {domainRange.startsWith('day:') && (
                  <Chip
                    size="small"
                    color="primary"
                    variant="outlined"
                    label={domainRange.slice(4)}
                    onDelete={() => setDomainRange('today')}
                    sx={{ height: 24, fontFamily: 'monospace', fontSize: 11.5 }}
                  />
                )}
              </Stack>

              <Typography variant="caption" color="text.secondary">
                {domainRange === 'today'
                  ? t('connections.domainStats.scopeTodayLabel', {
                      date: domainSnapshot.todayKey,
                    })
                  : domainRange === '7d'
                    ? t('connections.domainStats.scopeDaysLabel', { days: 7 })
                    : domainRange === 'all'
                      ? t('connections.domainStats.scopeAllLabel')
                      : domainRange.slice(4)}
              </Typography>
            </Box>

            {/* Compact 7-Day Daily Bar Chart */}
            <DailyTrafficChart
              series={recent7dSeries}
              todayKey={domainSnapshot.todayKey}
              selectedDate={selectedHomeDate}
              onSelectDate={handleSelectHomeDate}
              compact
              title={t('connections.domainStats.dailyChartTitle', { days: 7 })}
            />

            {/* Top Domains List */}
            {topDomains.length === 0 ? (
              <Box
                sx={{
                  py: 2,
                  px: 2,
                  textAlign: 'center',
                  borderRadius: 1.5,
                  border: '1px dashed',
                  borderColor: 'divider',
                  bgcolor: alpha(
                    theme.palette.text.primary,
                    isDark ? 0.02 : 0.015,
                  ),
                }}
              >
                <Typography variant="body2" color="text.secondary">
                  {domainRange !== 'all' && domainSnapshot.entries.length > 0
                    ? t('home.components.appProxyHome.domainStatsRangeEmpty')
                    : t('home.components.appProxyHome.domainStatsEmpty')}
                </Typography>
                {domainRange !== 'all' && domainSnapshot.entries.length > 0 && (
                  <Button
                    size="small"
                    variant="text"
                    onClick={() => setDomainRange('all')}
                    sx={{ mt: 0.5, textTransform: 'none' }}
                  >
                    {t('home.components.appProxyHome.switchToAllTraffic')}
                  </Button>
                )}
              </Box>
            ) : (
              <Stack spacing={1}>
              {topDomains.map((item) => {
                const total = item.upload + item.download
                const pct = Math.max(2, Math.round((total / topDomainMax) * 100))
                const hasProxy = item.proxyUpload + item.proxyDownload > 0
                const hasDirect = item.directUpload + item.directDownload > 0
                const routeKind =
                  hasProxy && hasDirect
                    ? 'mixed'
                    : hasDirect
                      ? 'direct'
                      : 'proxy'
                const routeColor =
                  routeKind === 'direct'
                    ? theme.palette.success.main
                    : routeKind === 'mixed'
                      ? theme.palette.info.main
                      : theme.palette.primary.main
                const covered = isDomainCoveredByBypass(
                  item.domain,
                  bypassDomains,
                )

                return (
                  <Box key={item.domain} sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                    <Box
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 1,
                      }}
                    >
                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 0.75,
                          minWidth: 0,
                          flex: 1,
                        }}
                      >
                        <Typography
                          variant="body2"
                          noWrap
                          title={item.domain}
                          sx={{ fontFamily: 'monospace', fontWeight: 500 }}
                        >
                          {item.domain}
                        </Typography>
                        <Chip
                          size="small"
                          label={
                            routeKind === 'direct'
                              ? t('connections.domainStats.routeDirect')
                              : routeKind === 'mixed'
                                ? t('connections.domainStats.routeMixed')
                                : t('connections.domainStats.routeProxy')
                          }
                          sx={{
                            height: 18,
                            fontSize: 10.5,
                            bgcolor: alpha(routeColor, 0.12),
                            color: routeColor,
                          }}
                        />
                      </Box>

                      <Stack
                        direction="row"
                        spacing={1.25}
                        sx={{ alignItems: 'center', flexShrink: 0 }}
                      >
                        <Stack
                          direction="row"
                          spacing={0.25}
                          sx={{
                            alignItems: 'center',
                            color: 'text.secondary',
                            display: { xs: 'none', sm: 'flex' },
                          }}
                        >
                          <ArrowUpwardRounded sx={{ fontSize: 12 }} />
                          <Typography
                            variant="caption"
                            sx={{ fontFamily: 'monospace' }}
                          >
                            {formatTraffic(item.upload)}
                          </Typography>
                          <ArrowDownwardRounded sx={{ fontSize: 12, ml: 0.5 }} />
                          <Typography
                            variant="caption"
                            sx={{ fontFamily: 'monospace' }}
                          >
                            {formatTraffic(item.download)}
                          </Typography>
                        </Stack>

                        <Typography
                          variant="caption"
                          sx={{
                            fontFamily: 'monospace',
                            fontWeight: 600,
                            minWidth: 62,
                            textAlign: 'right',
                          }}
                        >
                          {formatTraffic(total)}
                        </Typography>

                        {covered ? (
                          <CheckCircleOutlineRounded
                            sx={{ fontSize: 16, color: 'success.main' }}
                          />
                        ) : routeKind !== 'direct' ? (
                          <Tooltip
                            title={t('connections.domainStats.addBypass')}
                          >
                            <span>
                              <IconButton
                                size="small"
                                disabled={syncing}
                                onClick={(e) =>
                                  void handleTopDomainBypassClick(e, item)
                                }
                                sx={{ p: 0.25, color: 'success.main' }}
                              >
                                <AltRouteRounded sx={{ fontSize: 15 }} />
                              </IconButton>
                            </span>
                          </Tooltip>
                        ) : null}
                      </Stack>
                    </Box>

                    <LinearProgress
                      variant="determinate"
                      value={pct}
                      sx={{
                        height: 3.5,
                        borderRadius: 2,
                        bgcolor: alpha(routeColor, 0.12),
                        '& .MuiLinearProgress-bar': {
                          borderRadius: 2,
                          bgcolor: routeColor,
                        },
                      }}
                    />
                  </Box>
                )
              })}
            </Stack>
            )}
          </Stack>
        </EnhancedCard>
      </Grid>

      {/* Bottom: Traffic Stats (optional) */}
      {showTraffic && (
        <Grid size={12}>
          <EnhancedCard
            title={t('home.page.cards.trafficStats')}
            icon={<SpeedOutlined />}
            iconColor="secondary"
          >
            <EnhancedTrafficStats />
          </EnhancedCard>
        </Grid>
      )}

      <Menu
        anchorEl={bypassMenu?.anchorEl ?? null}
        open={Boolean(bypassMenu)}
        onClose={() => setBypassMenu(null)}
      >
        {bypassMenu && (
          <MenuItem
            onClick={() => {
              const target = bypassMenu.root
              setBypassMenu(null)
              void handleQuickBypassDomain(target)
            }}
          >
            {t('connections.domainStats.bypassRootDomain', {
              domain: bypassMenu.root,
            })}
          </MenuItem>
        )}
        {bypassMenu && (
          <MenuItem
            onClick={() => {
              const target = bypassMenu.exact
              setBypassMenu(null)
              void handleQuickBypassDomain(target)
            }}
          >
            {t('connections.domainStats.bypassExactHost', {
              domain: bypassMenu.exact,
            })}
          </MenuItem>
        )}
      </Menu>
    </Grid>
  )
}
