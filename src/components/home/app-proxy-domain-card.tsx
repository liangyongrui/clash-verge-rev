import {
  AltRouteRounded,
  ArrowDownwardRounded,
  ArrowForwardRounded,
  ArrowUpwardRounded,
  CheckCircleOutlineRounded,
  LanguageRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  ButtonGroup,
  Chip,
  IconButton,
  LinearProgress,
  Menu,
  MenuItem,
  Stack,
  Tooltip,
  Typography,
  alpha,
  lighten,
  useTheme,
} from '@mui/material'
import { type MouseEvent, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { getConnectionRootDomain } from '@/components/connection/connection-rule'
import { DailyTrafficChart } from '@/components/connection/daily-traffic-chart'
import { EnhancedCard } from '@/components/home/enhanced-card'
import {
  type DomainTrafficEntry,
  type DomainTrafficRange,
  getRecentDailySeries,
  isDomainCoveredByBypass,
  selectDomainTrafficByRange,
  useDomainTraffic,
} from '@/services/domain-traffic'
import parseTraffic from '@/utils/parse-traffic'

const formatTraffic = (bytes: number) => parseTraffic(bytes).join(' ')

function getRouteKind(entry: DomainTrafficEntry): 'proxy' | 'direct' | 'mixed' {
  const hasProxy = entry.proxyUpload + entry.proxyDownload > 0
  const hasDirect = entry.directUpload + entry.directDownload > 0
  if (hasProxy && hasDirect) return 'mixed'
  if (hasDirect) return 'direct'
  if (hasProxy) return 'proxy'
  return entry.lastRoute
}

interface AppProxyDomainCardProps {
  bypassDomains: string[]
  syncing: boolean
  onQuickBypassDomain: (rawTarget: string) => Promise<void>
}

export const AppProxyDomainCard = ({
  bypassDomains,
  syncing,
  onQuickBypassDomain,
}: AppProxyDomainCardProps) => {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'

  const domainSnapshot = useDomainTraffic()
  const [domainRange, setDomainRange] = useState<DomainTrafficRange>('today')
  const [bypassMenu, setBypassMenu] = useState<{
    anchorEl: HTMLElement
    exact: string
    root: string
  } | null>(null)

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
      setDomainRange((prev) => (prev === target ? '7d' : target))
    },
    [domainSnapshot.todayKey],
  )

  const topDomains = useMemo(() => domainEntries.slice(0, 6), [domainEntries])
  const topDomainMax = useMemo(() => {
    const first = topDomains[0]
    return first ? Math.max(1, first.upload + first.download) : 1
  }, [topDomains])

  const handleTopDomainBypassClick = async (
    event: MouseEvent<HTMLElement>,
    item: DomainTrafficEntry,
  ) => {
    if (item.isIp) {
      await onQuickBypassDomain(item.domain)
      return
    }
    const anchorEl = event.currentTarget
    const root = await getConnectionRootDomain(item.domain).catch(
      () => undefined,
    )
    if (root && root !== item.domain) {
      if (!anchorEl.isConnected) return
      setBypassMenu({ anchorEl, exact: item.domain, root })
      return
    }
    await onQuickBypassDomain(item.domain)
  }

  const readablePrimary = isDark
    ? lighten(theme.palette.primary.main, 0.35)
    : theme.palette.primary.main
  const readableInfo = isDark
    ? lighten(theme.palette.info.main, 0.35)
    : theme.palette.info.main

  return (
    <>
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
                  onDelete={() => setDomainRange('7d')}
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
                const routeKind = getRouteKind(item)
                const routeColor =
                  routeKind === 'direct'
                    ? theme.palette.success.main
                    : routeKind === 'mixed'
                      ? theme.palette.info.main
                      : theme.palette.primary.main
                const routeTextColor =
                  routeKind === 'direct'
                    ? theme.palette.success.main
                    : routeKind === 'mixed'
                      ? readableInfo
                      : readablePrimary
                const covered = isDomainCoveredByBypass(
                  item.domain,
                  bypassDomains,
                )

                return (
                  <Box
                    key={item.domain}
                    sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}
                  >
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
                            fontWeight: 500,
                            flexShrink: 0,
                            bgcolor: alpha(routeColor, isDark ? 0.2 : 0.12),
                            color: routeTextColor,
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

                        <Box
                          sx={{
                            width: 22,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                          }}
                        >
                          {covered ? (
                            <Tooltip
                              title={t('connections.domainStats.bypassed')}
                              placement="top"
                              disableInteractive
                            >
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                }}
                              >
                                <CheckCircleOutlineRounded
                                  sx={{ fontSize: 16, color: 'success.main' }}
                                />
                              </span>
                            </Tooltip>
                          ) : routeKind !== 'direct' ? (
                            <Tooltip
                              open={bypassMenu ? false : undefined}
                              title={t('connections.domainStats.addBypass')}
                              placement="top"
                              disableInteractive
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
                        </Box>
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

      <Menu
        anchorEl={bypassMenu?.anchorEl ?? null}
        open={Boolean(bypassMenu)}
        onClose={() => setBypassMenu(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{
          paper: {
            sx: { mt: 0.5 },
          },
        }}
      >
        {bypassMenu && (
          <MenuItem
            onClick={() => {
              const target = bypassMenu.root
              setBypassMenu(null)
              void onQuickBypassDomain(target)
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
              void onQuickBypassDomain(target)
            }}
          >
            {t('connections.domainStats.bypassExactHost', {
              domain: bypassMenu.exact,
            })}
          </MenuItem>
        )}
      </Menu>
    </>
  )
}
