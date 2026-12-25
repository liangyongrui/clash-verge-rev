import {
  AddRounded,
  AltRouteRounded,
  AppsRounded,
  CloseRounded,
  FolderOpenRounded,
  RefreshRounded,
  RouterRounded,
  ShieldOutlined,
  SpeedOutlined,
  SwapHorizRounded,
  SyncRounded,
} from '@mui/icons-material'
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  Grid,
  IconButton,
  LinearProgress,
  Stack,
  TextField,
  Tooltip,
  Typography,
  alpha,
  useTheme,
} from '@mui/material'
import { open as openFileDialog } from '@tauri-apps/plugin-dialog'
import { useLockFn } from 'ahooks'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Switch } from '@/components/base'
import { AppProxyDomainCard } from '@/components/home/app-proxy-domain-card'
import { AppProxyOutboundPicker } from '@/components/home/app-proxy-outbound-picker'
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
  getAppProxyStatus,
  listInstalledApps,
  patchClashMode,
  syncAppProxy,
} from '@/services/cmds'
import { isDomainCoveredByBypass } from '@/services/domain-traffic'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { useQuery } from '@/services/query-client'
import { requestService } from '@/services/service-request'
import {
  formatAppDisplayName,
  isInternalAppProxyGroup,
  normalizeBypassEntry,
  parseBypassEntries,
} from '@/utils/app-proxy-bypass'
import { DEFAULT_DELAY_TIMEOUT } from '@/utils/delay'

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
  const { refreshProxy } = useAppRefreshers()
  const { select: selectProxy } = useProxySelection({
    onError: (err) => {
      showNotice.error(err)
      refreshProxy()
    },
  })

  const { data: installedApps = [] } = useQuery({
    queryKey: ['app-proxy-installed-apps'],
    queryFn: listInstalledApps,
    staleTime: 5 * 60_000,
  })

  const [status, setStatus] = useState<AppProxyStatus | null>(null)
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [inputValue, setInputValue] = useState('')
  const [bypassInput, setBypassInput] = useState('')
  const mountedRef = useRef(true)
  const skipEnabledRefreshRef = useRef(false)
  const prevEnabledRef = useRef<boolean | null>(null)
  const statusReqIdRef = useRef(0)

  const enabled = Boolean(verge?.enable_app_proxy_mode)
  const tunEnabled = Boolean(
    isTunModeAvailable && verge?.enable_tun_mode && !enabled,
  )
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
  const failoverEnabled = Boolean(verge?.app_proxy_failover_enabled)
  const failoverMode: 'country' | 'manual' =
    verge?.app_proxy_failover_mode === 'country' ? 'country' : 'manual'
  const failoverCountry = (verge?.app_proxy_failover_country ?? '')
    .trim()
    .toUpperCase()
  const failoverFallbackCountries = useMemo(
    () =>
      (verge?.app_proxy_failover_fallback_countries ?? []).filter(Boolean),
    [verge?.app_proxy_failover_fallback_countries],
  )
  const failoverNodes = useMemo(
    () => (verge?.app_proxy_failover_nodes ?? []).filter(Boolean),
    [verge?.app_proxy_failover_nodes],
  )
  const failoverThresholdMs = verge?.app_proxy_failover_threshold_ms ?? 400
  const latencyTimeout =
    verge?.default_latency_timeout || DEFAULT_DELAY_TIMEOUT

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshStatus = useCallback(async () => {
    const reqId = ++statusReqIdRef.current
    setLoadingStatus(true)
    try {
      const next = await getAppProxyStatus()
      if (mountedRef.current && reqId === statusReqIdRef.current) {
        setStatus(next)
      }
    } catch {
      // Keep previous status if poll fails transiently.
    } finally {
      if (mountedRef.current && reqId === statusReqIdRef.current) {
        setLoadingStatus(false)
      }
    }
  }, [])

  // Fetch once on mount, and only re-fetch on external `enabled` changes (e.g. Tray/Settings),
  // avoiding duplicate status IPCs while `applyVergePatch` owns optimistic enable/disable toggles.
  useEffect(() => {
    const prev = prevEnabledRef.current
    prevEnabledRef.current = enabled
    if (prev === null || (prev !== enabled && !skipEnabledRefreshRef.current)) {
      void refreshStatus()
    }
  }, [enabled, refreshStatus])

  // Poll every 5s only while the page is visible, App Proxy is enabled, and no sync is in flight.
  useEffect(() => {
    if (!pageVisible || !enabled || syncing) return
    const timer = window.setInterval(() => {
      void refreshStatus()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [enabled, pageVisible, refreshStatus, syncing])

  const selectableGroups = useMemo(() => {
    if (!proxyView?.groups) return []
    return proxyView.groups.filter(
      (g) => g.type === 'Selector' && !isInternalAppProxyGroup(g.name),
    )
  }, [proxyView])

  const activeGroup = useMemo(() => {
    if (!proxyView?.groups?.length) return undefined
    const visibleGroups = proxyView.groups.filter(
      (g) => !isInternalAppProxyGroup(g.name),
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

  const availableOptions = useMemo(() => {
    const selectedSet = new Set(selectedApps)
    return installedApps.filter((app) => !selectedSet.has(app.path))
  }, [installedApps, selectedApps])

  const applyVergePatch = useCallback(
    async (
      patch: Partial<IVergeConfig>,
      options?: { refreshTunlessStatus?: boolean },
    ) => {
      const shouldRefreshStatus = options?.refreshTunlessStatus ?? true
      const ownsEnabledToggle =
        shouldRefreshStatus && patch.enable_app_proxy_mode !== undefined
      const clearedStatus = Boolean(
        patch.enable_app_proxy_mode === true && !enabled,
      )
      if (ownsEnabledToggle) {
        skipEnabledRefreshRef.current = true
      }
      setSyncing(true)
      if (clearedStatus) {
        setStatus(null)
      }
      mutateVerge((prev) => ({ ...prev, ...patch }))
      try {
        await patchVerge(patch)
        if (shouldRefreshStatus) {
          await refreshStatus()
        }
      } catch (err) {
        mutateVerge()
        if (clearedStatus) {
          void refreshStatus()
        }
        showNotice.error(err)
        throw err
      } finally {
        if (ownsEnabledToggle) {
          skipEnabledRefreshRef.current = false
        }
        if (mountedRef.current) {
          setSyncing(false)
        }
      }
    },
    [enabled, mutateVerge, patchVerge, refreshStatus],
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
    const reqId = ++statusReqIdRef.current
    setLoadingStatus(false)
    setSyncing(true)
    try {
      const res = await mutate(() => syncAppProxy(), {
        id: 'patch-verge-config',
        errorNotice: false,
      })
      if (res.ok && mountedRef.current && reqId === statusReqIdRef.current) {
        setStatus(res.value)
      }
      showNotice.success('home.components.appProxyHome.resyncSuccess')
    } catch (err) {
      showNotice.error(err)
    } finally {
      if (mountedRef.current) {
        setSyncing(false)
      }
    }
  })

  const handleSwitchTunMode = useLockFn(async (nextMode: 'global' | 'rule') => {
    try {
      await mutate(() => patchClashMode(nextMode), {
        id: 'patch-clash-mode',
        errorNotice: false,
      })
      if (nextMode === 'global' && activeGroup?.now) {
        selectProxy('GLOBAL', activeGroup.now)
      }
    } catch (err) {
      showNotice.error(err)
    }
  })

  const handleGroupChange = useLockFn(async (nextGroup: string) => {
    try {
      await applyVergePatch(
        { app_proxy_group: nextGroup },
        { refreshTunlessStatus: false },
      )
    } catch {
      // Notice already shown.
    }
  })

  const handlePatchFailover = useCallback(
    async (patch: Partial<IVergeConfig>) => {
      mutateVerge((prev) => ({ ...prev, ...patch }))
      try {
        await patchVerge(patch)
      } catch (err) {
        mutateVerge()
        showNotice.error(err)
      }
    },
    [mutateVerge, patchVerge],
  )

  const handleNodeSelect = useCallback(
    (groupName: string, nextNode: string, fixed?: string) => {
      if (!groupName || !nextNode) return
      selectProxy(groupName, nextNode, fixed)
    },
    [selectProxy],
  )

  const addAppPaths = useLockFn(async (rawPaths: string[]): Promise<boolean> => {
    const cleaned = rawPaths
      .map((item) => item.trim().replace(/\/+$/, ''))
      .filter((item) => item && !selectedApps.includes(item))
    if (cleaned.length === 0) return true

    const nextApps = [...selectedApps, ...cleaned]
    try {
      await applyVergePatch(
        { app_proxy_apps: nextApps },
        { refreshTunlessStatus: enabled },
      )
      showNotice.success(
        t('home.components.appProxyHome.addedNotice', {
          name:
            cleaned.length === 1
              ? formatAppDisplayName(cleaned[0])
              : `${cleaned.length}`,
        }),
      )
      return true
    } catch {
      return false
    }
  })

  const handleAddFromInput = useLockFn(async () => {
    const raw = inputValue.trim()
    if (!raw) return
    const matched = installedApps.find(
      (app) =>
        app.path === raw || app.name.toLowerCase() === raw.toLowerCase(),
    )
    const ok = await addAppPaths([matched ? matched.path : raw])
    if (ok) {
      setInputValue('')
    }
  })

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
      await applyVergePatch(
        {
          app_proxy_apps: nextApps,
          ...(shouldAutoDisable ? { enable_app_proxy_mode: false } : {}),
        },
        { refreshTunlessStatus: enabled },
      )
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
      await applyVergePatch(
        { app_proxy_direct_cn: nextDirectCn },
        { refreshTunlessStatus: false },
      )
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
        await applyVergePatch(
          { app_proxy_preserve_profile_rules: nextPreserve },
          { refreshTunlessStatus: false },
        )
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
    if (toAdd.length === 0) {
      setBypassInput('')
      if (invalid.length > 0) {
        showNotice.error('home.components.appProxyHome.bypassInvalidNotice')
      }
      return
    }
    try {
      await applyVergePatch(
        { app_proxy_bypass_domains: [...bypassDomains, ...toAdd] },
        { refreshTunlessStatus: enabled },
      )
      setBypassInput('')
      showNotice.success(
        t('home.components.appProxyHome.bypassAddedNotice', {
          name: toAdd.length === 1 ? toAdd[0] : `${toAdd.length}`,
        }),
      )
      if (invalid.length > 0) {
        showNotice.info('home.components.appProxyHome.bypassInvalidNotice')
      }
    } catch {
      // Keep bypassInput on failure so user does not lose their entries.
    }
  })

  const handleRemoveBypass = useLockFn(async (target: string) => {
    const nextDomains = bypassDomains.filter((item) => item !== target)
    try {
      await applyVergePatch(
        { app_proxy_bypass_domains: nextDomains },
        { refreshTunlessStatus: enabled },
      )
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
      await applyVergePatch(
        { app_proxy_bypass_domains: [...bypassDomains, normalized] },
        { refreshTunlessStatus: enabled },
      )
      showNotice.success(
        t('home.components.appProxyHome.bypassAddedNotice', {
          name: normalized,
        }),
      )
    } catch {
      // Notice already shown.
    }
  })

  const isCheckingStatus = Boolean(enabled && status === null)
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
      : isCheckingStatus
        ? t('home.components.appProxyHome.statusChecking')
        : isRunning
          ? degraded
            ? t('home.components.appProxyHome.statusDegraded')
            : activeCount > 0
              ? t('home.components.appProxyHome.statusRunning', {
                  count: activeCount,
                })
              : t('home.components.appProxyHome.statusRunningSimple')
          : enabled
            ? t('home.components.appProxyHome.statusDegraded')
            : t('home.components.appProxyHome.statusStopped')

  const statusDotColor =
    syncing || isCheckingStatus
      ? theme.palette.info.main
      : tunEnabled
        ? theme.palette.warning.main
        : tunlessMissing || (enabled && (!isRunning || degraded))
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
              disabled={syncing || (!enabled && tunlessMissing)}
              checked={enabled}
              onChange={(_, val) => void handleToggleEnabled(val)}
            />
          }
        >
          <Stack
            spacing={1.5}
            sx={{ height: '100%', justifyContent: 'space-between' }}
          >
            <Stack spacing={1}>
              {tunlessMissing && !tunEnabled ? (
                <Alert
                  severity="warning"
                  sx={{ py: 0.5 }}
                  action={
                    <Tooltip
                      title={t('settings.modals.appProxy.actions.refresh')}
                      placement="top"
                      disableInteractive
                    >
                      <span>
                        <IconButton
                          size="small"
                          color="inherit"
                          disabled={loadingStatus}
                          onClick={() => void refreshStatus()}
                        >
                          <RefreshRounded sx={{ fontSize: 16 }} />
                        </IconButton>
                      </span>
                    </Tooltip>
                  }
                >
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
                      tunEnabled || (enabled && !isCheckingStatus && (!isRunning || degraded))
                        ? alpha(theme.palette.warning.main, isDark ? 0.14 : 0.1)
                        : isRunning
                          ? alpha(
                              theme.palette.success.main,
                              isDark ? 0.14 : 0.1,
                            )
                          : alpha(
                              theme.palette.text.primary,
                              isDark ? 0.05 : 0.04,
                            ),
                    border: 1,
                    borderColor:
                      tunEnabled || (enabled && !isCheckingStatus && (!isRunning || degraded))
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
                  <Stack
                    direction="row"
                    spacing={0.25}
                    sx={{ alignItems: 'center', flexShrink: 0 }}
                  >
                    {enabled && (
                      <Tooltip
                        title={t('home.components.appProxyHome.resyncEngine')}
                        placement="top"
                        disableInteractive
                      >
                        <span>
                          <IconButton
                            size="small"
                            disabled={syncing}
                            color={
                              !isCheckingStatus && (!isRunning || degraded)
                                ? 'warning'
                                : 'default'
                            }
                            onClick={() => void handleResyncEngine()}
                            sx={{ p: 0.5 }}
                          >
                            <SyncRounded sx={{ fontSize: 16 }} />
                          </IconButton>
                        </span>
                      </Tooltip>
                    )}
                    <Tooltip
                      title={t('settings.modals.appProxy.actions.refresh')}
                      placement="top"
                      disableInteractive
                    >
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

              {status?.error && !tunEnabled && (
                <Alert severity="error" sx={{ py: 0.25, fontSize: 12 }}>
                  {status.error}
                </Alert>
              )}
            </Stack>

            <AppProxyOutboundPicker
              proxyView={proxyView}
              activeGroup={activeGroup}
              groupOptions={groupOptions}
              proxyActive={enabled || tunEnabled}
              pageVisible={pageVisible}
              tunEnabled={tunEnabled}
              clashMode={clashMode}
              syncing={syncing}
              latencyTimeout={latencyTimeout}
              defaultLatencyTest={verge?.default_latency_test ?? undefined}
              failoverEnabled={failoverEnabled}
              failoverMode={failoverMode}
              failoverCountry={failoverCountry}
              failoverFallbackCountries={failoverFallbackCountries}
              failoverNodes={failoverNodes}
              failoverThresholdMs={failoverThresholdMs}
              onGroupChange={handleGroupChange}
              onNodeSelect={handleNodeSelect}
              onPatchFailover={handlePatchFailover}
            />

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
              <Tooltip
                title={t('home.components.appProxyHome.tunFallbackTooltip')}
                placement="top"
                disableInteractive
              >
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
                      cursor: 'help',
                    }}
                  >
                    {t('home.components.appProxyHome.tunFallbackLabel')}
                  </Typography>
                </Box>
              </Tooltip>

              <Stack
                direction="row"
                spacing={0.75}
                sx={{ alignItems: 'center', flexShrink: 0 }}
              >
                {tunEnabled && (
                  <Tooltip
                    title={t(
                      'home.components.appProxyHome.tunModeSwitchTooltip',
                    )}
                    placement="top"
                    disableInteractive
                  >
                    <Chip
                      size="small"
                      clickable
                      icon={
                        <SwapHorizRounded
                          sx={{ fontSize: 13, color: 'inherit !important' }}
                        />
                      }
                      onClick={() =>
                        void handleSwitchTunMode(
                          clashMode === 'global' ? 'rule' : 'global',
                        )
                      }
                      label={tunModeLabel}
                      sx={{
                        height: 22,
                        fontSize: 11,
                        bgcolor: alpha(theme.palette.warning.main, 0.14),
                        color: 'warning.main',
                        fontWeight: 600,
                      }}
                    />
                  </Tooltip>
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
                  if (!value) return
                  if (typeof value === 'string') {
                    const raw = value.trim()
                    if (!raw) return
                    const matched = installedApps.find(
                      (app) =>
                        app.path === raw ||
                        app.name.toLowerCase() === raw.toLowerCase(),
                    )
                    void addAppPaths([matched ? matched.path : raw]).then(
                      (ok) => {
                        if (ok) setInputValue('')
                      },
                    )
                  } else {
                    void addAppPaths([value.path]).then((ok) => {
                      if (ok) setInputValue('')
                    })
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

              <Tooltip
                title={t('settings.modals.appProxy.actions.add')}
                placement="top"
                disableInteractive
              >
                <span>
                  <IconButton
                    color="primary"
                    disabled={syncing || !inputValue.trim()}
                    onClick={() => void handleAddFromInput()}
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
              <Grid container spacing={1.25} columns={{ xs: 6, sm: 12 }}>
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
                        transition:
                          'border-color 0.15s, background-color 0.15s',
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
                          <Tooltip
                            title={appPath}
                            placement="top-start"
                            disableInteractive
                          >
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
        >
          <Stack spacing={1.25}>
            <Stack
              direction="row"
              spacing={2}
              sx={{
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                rowGap: 0.75,
                px: 1.25,
                py: 0.75,
                borderRadius: 1.25,
                bgcolor: alpha(
                  theme.palette.text.primary,
                  isDark ? 0.035 : 0.025,
                ),
                border: 1,
                borderColor: 'divider',
              }}
            >
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ flex: '1 1 260px' }}
              >
                {t('home.components.appProxyHome.bypassHint')}
              </Typography>
              <Stack
                direction="row"
                spacing={2}
                sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5 }}
              >
                <Tooltip
                  title={t(
                    'home.components.appProxyHome.preserveProfileRulesTooltip',
                  )}
                  placement="top"
                  disableInteractive
                >
                  <Stack
                    direction="row"
                    spacing={0.75}
                    sx={{ alignItems: 'center' }}
                  >
                    <Typography
                      variant="body2"
                      color="text.secondary"
                      sx={{
                        fontSize: 12.5,
                        userSelect: 'none',
                        cursor: 'help',
                      }}
                    >
                      {t(
                        'home.components.appProxyHome.preserveProfileRulesLabel',
                      )}
                    </Typography>
                    <Switch
                      size="small"
                      disabled={syncing}
                      checked={preserveProfileRules}
                      onChange={(_, val) =>
                        void handleTogglePreserveProfileRules(val)
                      }
                    />
                  </Stack>
                </Tooltip>
                <Tooltip
                  title={t('home.components.appProxyHome.directCnTooltip')}
                  placement="top"
                  disableInteractive
                >
                  <Stack
                    direction="row"
                    spacing={0.75}
                    sx={{ alignItems: 'center' }}
                  >
                    <Typography
                      variant="body2"
                      color="text.secondary"
                      sx={{
                        fontSize: 12.5,
                        userSelect: 'none',
                        cursor: 'help',
                      }}
                    >
                      {t('home.components.appProxyHome.directCnLabel')}
                    </Typography>
                    <Switch
                      size="small"
                      disabled={syncing}
                      checked={directCn}
                      onChange={(_, val) => void handleToggleDirectCn(val)}
                    />
                  </Stack>
                </Tooltip>
              </Stack>
            </Stack>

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
                  if (
                    e.key === 'Enter' &&
                    !e.nativeEvent.isComposing &&
                    bypassInput.trim()
                  ) {
                    e.preventDefault()
                    void handleAddBypassFromInput()
                  }
                }}
              />

              <Tooltip
                title={t('settings.modals.appProxy.actions.add')}
                placement="top"
                disableInteractive
              >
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

      {/* Top Domains & Daily Traffic Card (isolated subscription to prevent full-page re-renders) */}
      <Grid size={12}>
        <AppProxyDomainCard
          bypassDomains={bypassDomains}
          syncing={syncing}
          onQuickBypassDomain={handleQuickBypassDomain}
        />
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
    </Grid>
  )
}
