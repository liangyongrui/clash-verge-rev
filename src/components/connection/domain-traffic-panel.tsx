import {
  AltRouteRounded,
  ArrowDownwardRounded,
  ArrowUpwardRounded,
  CheckCircleOutlineRounded,
  DeleteOutlineRounded,
  LanguageRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  ButtonGroup,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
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
import { useLockFn } from 'ahooks'
import dayjs from 'dayjs'
import { type MouseEvent, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'

import { BaseEmpty, BaseStyledSelect, VirtualList } from '@/components/base'
import { getConnectionRootDomain } from '@/components/connection/connection-rule'
import { DailyTrafficChart } from '@/components/connection/daily-traffic-chart'
import { useVerge } from '@/hooks/use-verge'
import {
  type DomainTrafficEntry,
  type DomainTrafficRange,
  getRecentDailySeries,
  isDomainCoveredByBypass,
  parseDomainTrafficRange,
  selectDomainTrafficByRange,
  useDomainTraffic,
} from '@/services/domain-traffic'
import { showNotice } from '@/services/notice-service'
import { normalizeBypassEntry } from '@/utils/app-proxy-bypass'
import getSystem from '@/utils/get-system'
import parseTraffic from '@/utils/parse-traffic'

const formatTraffic = (bytes: number) => parseTraffic(bytes).join(' ')

type RouteFilter = 'all' | 'proxy' | 'direct'
type SortKey = 'total' | 'download' | 'upload' | 'connections' | 'recent'

interface DomainTrafficPanelProps {
  searchText: string
  match: (input: string) => boolean
}

interface BypassMenuState {
  anchorEl: HTMLElement
  exact: string
  root: string
}

function getRouteKind(entry: DomainTrafficEntry): 'proxy' | 'direct' | 'mixed' {
  const hasProxy = entry.proxyUpload + entry.proxyDownload > 0
  const hasDirect = entry.directUpload + entry.directDownload > 0
  if (hasProxy && hasDirect) return 'mixed'
  if (hasDirect) return 'direct'
  if (hasProxy) return 'proxy'
  return entry.lastRoute
}

export const DomainTrafficPanel = ({
  searchText,
  match,
}: DomainTrafficPanelProps) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const isMacOS = getSystem() === 'macos'
  const { verge, mutateVerge, patchVerge } = useVerge()
  const [searchParams, setSearchParams] = useSearchParams()

  const snapshot = useDomainTraffic()
  const { startedAt, todayKey, reset } = snapshot

  const range = useMemo(
    () => parseDomainTrafficRange(searchParams.get('range')),
    [searchParams],
  )
  const [routeFilter, setRouteFilter] = useState<RouteFilter>('all')
  const [sortBy, setSortBy] = useState<SortKey>('total')
  const [addingTarget, setAddingTarget] = useState<string | null>(null)
  const [bypassMenu, setBypassMenu] = useState<BypassMenuState | null>(null)
  const [resetMenuAnchor, setResetMenuAnchor] = useState<HTMLElement | null>(
    null,
  )
  const [confirmResetAllOpen, setConfirmResetAllOpen] = useState(false)

  const updateRange = useCallback(
    (next: DomainTrafficRange) => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev)
          updated.set('tab', 'domains')
          updated.set('range', next)
          return updated
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )

  const rangedView = useMemo(
    () => selectDomainTrafficByRange(snapshot, range),
    [snapshot, range],
  )
  const entries = rangedView.entries
  const totalProxyUpload = rangedView.totalProxyUpload
  const totalProxyDownload = rangedView.totalProxyDownload
  const totalDirectUpload = rangedView.totalDirectUpload
  const totalDirectDownload = rangedView.totalDirectDownload
  const selectedDate = rangedView.selectedDate

  const sevenDaySeries = useMemo(
    () => getRecentDailySeries(snapshot, 7),
    [snapshot],
  )
  const show30Days = useMemo(() => {
    if (range === '30d' || range === 'all') return true
    if (selectedDate && sevenDaySeries.length > 0) {
      return selectedDate < sevenDaySeries[0].date
    }
    return false
  }, [range, selectedDate, sevenDaySeries])

  const chartSeries = useMemo(
    () => (show30Days ? getRecentDailySeries(snapshot, 30) : sevenDaySeries),
    [show30Days, snapshot, sevenDaySeries],
  )

  const handleSelectChartDate = useCallback(
    (date: string) => {
      if (date === todayKey) {
        updateRange(range === 'today' ? (show30Days ? '30d' : '7d') : 'today')
        return
      }
      const target: DomainTrafficRange = `day:${date}`
      if (range === target) {
        updateRange(show30Days ? '30d' : '7d')
        return
      }
      updateRange(target)
    },
    [range, updateRange, show30Days, todayKey],
  )

  const bypassDomains = useMemo(
    () => (verge?.app_proxy_bypass_domains ?? []).filter(Boolean),
    [verge?.app_proxy_bypass_domains],
  )

  const filteredEntries = useMemo(() => {
    const hasSearch = searchText.trim().length > 0
    const list = entries.filter((item) => {
      const kind = getRouteKind(item)
      if (routeFilter === 'proxy' && kind === 'direct') return false
      if (routeFilter === 'direct' && kind === 'proxy') return false
      if (hasSearch && !match(item.domain) && !match(item.lastProxy)) {
        return false
      }
      return true
    })

    list.sort((a, b) => {
      switch (sortBy) {
        case 'download':
          return b.download - a.download
        case 'upload':
          return b.upload - a.upload
        case 'connections':
          return b.connections - a.connections
        case 'recent':
          return b.lastSeen - a.lastSeen
        case 'total':
        default:
          return b.upload + b.download - (a.upload + a.download)
      }
    })
    return list
  }, [entries, match, routeFilter, searchText, sortBy])

  const maxTraffic = useMemo(() => {
    let max = 0
    for (const item of filteredEntries) {
      const total = item.upload + item.download
      if (total > max) max = total
    }
    return max || 1
  }, [filteredEntries])

  const commitBypassEntry = useLockFn(async (rawTarget: string) => {
    const normalized = normalizeBypassEntry(rawTarget)
    if (!normalized) return
    if (
      bypassDomains.includes(normalized) ||
      isDomainCoveredByBypass(rawTarget, bypassDomains)
    ) {
      return
    }
    setAddingTarget(rawTarget)
    const nextDomains = [...bypassDomains, normalized]
    mutateVerge((prev) => ({
      ...prev,
      app_proxy_bypass_domains: nextDomains,
    }))
    try {
      await patchVerge({ app_proxy_bypass_domains: nextDomains })
      showNotice.success(
        t('home.components.appProxyHome.bypassAddedNotice', {
          name: normalized,
        }),
      )
    } catch (err) {
      mutateVerge()
      showNotice.error(err)
    } finally {
      setAddingTarget(null)
    }
  })

  const handleBypassClick = async (
    event: MouseEvent<HTMLElement>,
    item: DomainTrafficEntry,
  ) => {
    if (item.isIp) {
      await commitBypassEntry(item.domain)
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
    await commitBypassEntry(item.domain)
  }

  const totalProxy = totalProxyUpload + totalProxyDownload
  const totalDirect = totalDirectUpload + totalDirectDownload
  const hasAnyData =
    snapshot.entries.length > 0 || snapshot.daily.length > 0
  const readablePrimary = isDark
    ? lighten(theme.palette.primary.main, 0.35)
    : theme.palette.primary.main
  const readableInfo = isDark
    ? lighten(theme.palette.info.main, 0.35)
    : theme.palette.info.main
  const emptyTextKey = !hasAnyData
    ? 'connections.domainStats.empty'
    : entries.length === 0
      ? 'connections.domainStats.emptyRange'
      : 'connections.domainStats.emptyFilter'

  return (
    <Box
      sx={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        px: '10px',
        pb: 1.5,
        gap: 1.25,
      }}
    >
      {/* Summary & Controls Strip */}
      <Box
        sx={{
          p: 1.25,
          borderRadius: 1.5,
          border: 1,
          borderColor: 'divider',
          bgcolor: isDark
            ? alpha('#ffffff', 0.03)
            : alpha(theme.palette.primary.main, 0.025),
          display: 'flex',
          flexDirection: 'column',
          gap: 1,
        }}
      >
        {/* Row 1: Range Switcher + Filters + Reset */}
        <Box
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 1,
          }}
        >
          <Stack
            direction="row"
            spacing={0.75}
            sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5 }}
          >
            <ButtonGroup size="small" variant="outlined">
              <Button
                variant={range === 'today' ? 'contained' : 'outlined'}
                onClick={() => updateRange('today')}
                sx={{ px: 1.25, fontSize: 12.5, textTransform: 'none' }}
              >
                {t('connections.domainStats.rangeToday')}
              </Button>
              <Button
                variant={range === '7d' ? 'contained' : 'outlined'}
                onClick={() => updateRange('7d')}
                sx={{ px: 1.25, fontSize: 12.5, textTransform: 'none' }}
              >
                {t('connections.domainStats.range7d')}
              </Button>
              <Button
                variant={range === '30d' ? 'contained' : 'outlined'}
                onClick={() => updateRange('30d')}
                sx={{ px: 1.25, fontSize: 12.5, textTransform: 'none' }}
              >
                {t('connections.domainStats.range30d')}
              </Button>
              <Button
                variant={range === 'all' ? 'contained' : 'outlined'}
                onClick={() => updateRange('all')}
                sx={{ px: 1.25, fontSize: 12.5, textTransform: 'none' }}
              >
                {t('connections.domainStats.rangeAll')}
              </Button>
            </ButtonGroup>

            {range.startsWith('day:') && (
              <Chip
                size="small"
                color="primary"
                variant="outlined"
                label={range.slice(4)}
                onDelete={() => updateRange(show30Days ? '30d' : '7d')}
                sx={{ height: 24, fontFamily: 'monospace', fontSize: 12 }}
              />
            )}
          </Stack>

          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <BaseStyledSelect
              value={routeFilter}
              onChange={(e) => setRouteFilter(e.target.value as RouteFilter)}
              sx={{ width: 'auto', minWidth: 112, mr: 0 }}
              MenuProps={{
                anchorOrigin: { vertical: 'bottom', horizontal: 'left' },
                transformOrigin: { vertical: 'top', horizontal: 'left' },
                slotProps: { paper: { sx: { mt: 0.5 } } },
              }}
            >
              <MenuItem value="all">
                <span style={{ fontSize: 13 }}>
                  {t('connections.domainStats.filterAll')}
                </span>
              </MenuItem>
              <MenuItem value="proxy">
                <span style={{ fontSize: 13 }}>
                  {t('connections.domainStats.filterProxy')}
                </span>
              </MenuItem>
              <MenuItem value="direct">
                <span style={{ fontSize: 13 }}>
                  {t('connections.domainStats.filterDirect')}
                </span>
              </MenuItem>
            </BaseStyledSelect>

            <BaseStyledSelect
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortKey)}
              sx={{ width: 'auto', minWidth: 112, mr: 0 }}
              MenuProps={{
                anchorOrigin: { vertical: 'bottom', horizontal: 'left' },
                transformOrigin: { vertical: 'top', horizontal: 'left' },
                slotProps: { paper: { sx: { mt: 0.5 } } },
              }}
            >
              <MenuItem value="total">
                <span style={{ fontSize: 13 }}>
                  {t('connections.domainStats.sortTotal')}
                </span>
              </MenuItem>
              <MenuItem value="download">
                <span style={{ fontSize: 13 }}>
                  {t('connections.domainStats.sortDownload')}
                </span>
              </MenuItem>
              <MenuItem value="upload">
                <span style={{ fontSize: 13 }}>
                  {t('connections.domainStats.sortUpload')}
                </span>
              </MenuItem>
              <MenuItem value="connections">
                <span style={{ fontSize: 13 }}>
                  {t('connections.domainStats.sortConnections')}
                </span>
              </MenuItem>
              <MenuItem value="recent">
                <span style={{ fontSize: 13 }}>
                  {t('connections.domainStats.sortRecent')}
                </span>
              </MenuItem>
            </BaseStyledSelect>

            <Button
              size="small"
              variant="outlined"
              color="warning"
              disabled={!hasAnyData}
              startIcon={<DeleteOutlineRounded sx={{ fontSize: 16 }} />}
              onClick={(e) => {
                if (selectedDate) {
                  setResetMenuAnchor(e.currentTarget)
                } else {
                  setConfirmResetAllOpen(true)
                }
              }}
              sx={{ textTransform: 'none', whiteSpace: 'nowrap' }}
            >
              {t('connections.domainStats.reset')}
            </Button>
          </Stack>
        </Box>

        {/* Row 2: Selected Period Summary Chips */}
        <Stack
          direction="row"
          spacing={1.25}
          sx={{ flexWrap: 'wrap', alignItems: 'center', rowGap: 0.75 }}
        >
          <Chip
            size="small"
            icon={<LanguageRounded sx={{ fontSize: 15 }} />}
            label={t('connections.domainStats.summaryDomains', {
              count: entries.length,
            })}
            variant="outlined"
          />
          <Chip
            size="small"
            label={`${t('connections.domainStats.proxyTotal')}: ${formatTraffic(totalProxy)} (↑${formatTraffic(totalProxyUpload)} ↓${formatTraffic(totalProxyDownload)})`}
            sx={{
              bgcolor: alpha(theme.palette.primary.main, isDark ? 0.18 : 0.12),
              color: readablePrimary,
              fontWeight: 500,
            }}
          />
          <Chip
            size="small"
            label={`${t('connections.domainStats.directTotal')}: ${formatTraffic(totalDirect)} (↑${formatTraffic(totalDirectUpload)} ↓${formatTraffic(totalDirectDownload)})`}
            sx={{
              bgcolor: alpha(theme.palette.success.main, isDark ? 0.18 : 0.12),
              color: 'success.main',
              fontWeight: 500,
            }}
          />
          <Typography variant="caption" color="text.secondary">
            {range === 'all'
              ? t('connections.domainStats.since', {
                  time: dayjs(startedAt).format('MM-DD HH:mm'),
                })
              : range === 'today'
                ? t('connections.domainStats.scopeTodayLabel', {
                    date: todayKey,
                  })
                : range === '7d'
                  ? t('connections.domainStats.scopeDaysLabel', { days: 7 })
                  : range === '30d'
                    ? t('connections.domainStats.scopeDaysLabel', { days: 30 })
                    : range.slice(4)}
          </Typography>
        </Stack>
      </Box>

      {/* Daily Traffic Chart */}
      <DailyTrafficChart
        series={chartSeries}
        todayKey={todayKey}
        selectedDate={selectedDate}
        onSelectDate={handleSelectChartDate}
        title={t('connections.domainStats.dailyChartTitle', {
          days: show30Days ? 30 : 7,
        })}
      />

      {/* Virtualized Domain List */}
      {filteredEntries.length === 0 ? (
        <Box sx={{ flex: 1, display: 'flex', alignItems: 'center' }}>
          <BaseEmpty textKey={emptyTextKey} />
        </Box>
      ) : (
        <VirtualList
          count={filteredEntries.length}
          estimateSize={86}
          getItemKey={(idx) => filteredEntries[idx]?.domain ?? idx}
          style={{
            flex: 1,
            minHeight: 0,
            borderRadius: '8px',
            WebkitOverflowScrolling: 'touch',
            overscrollBehavior: 'contain',
          }}
          renderItem={(idx) => {
            const item = filteredEntries[idx]
            const total = item.upload + item.download
            const percent = Math.max(2, Math.round((total / maxTraffic) * 100))
            const kind = getRouteKind(item)
            const covered = isDomainCoveredByBypass(item.domain, bypassDomains)

            const routeColor =
              kind === 'direct'
                ? theme.palette.success.main
                : kind === 'mixed'
                  ? theme.palette.info.main
                  : theme.palette.primary.main
            const routeTextColor =
              kind === 'direct'
                ? theme.palette.success.main
                : kind === 'mixed'
                  ? readableInfo
                  : readablePrimary

            const routeLabel =
              kind === 'direct'
                ? t('connections.domainStats.routeDirect')
                : kind === 'mixed'
                  ? t('connections.domainStats.routeMixed')
                  : item.lastProxy
                    ? `${t('connections.domainStats.routeProxy')} · ${item.lastProxy}`
                    : t('connections.domainStats.routeProxy')

            return (
              <Box sx={{ pb: 0.75, pr: 0.5 }}>
                <Box
                  sx={{
                    px: 1.5,
                    py: 1,
                    borderRadius: 1.5,
                    border: 1,
                    borderColor: 'divider',
                    bgcolor: isDark
                      ? alpha('#ffffff', 0.025)
                      : alpha(theme.palette.background.paper, 0.9),
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 0.6,
                  }}
                >
                  {/* Row 1: Rank + Full Domain + Total Traffic + Bypass Action */}
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 1.5,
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
                        variant="caption"
                        color="text.secondary"
                        sx={{
                          width: 24,
                          textAlign: 'right',
                          fontFamily: 'monospace',
                          flexShrink: 0,
                        }}
                      >
                        {idx + 1}.
                      </Typography>
                      <Typography
                        variant="body2"
                        noWrap
                        title={item.domain}
                        sx={{
                          fontFamily: 'monospace',
                          fontWeight: 600,
                          minWidth: 0,
                        }}
                      >
                        {item.domain}
                      </Typography>
                      {item.isIp && (
                        <Chip
                          size="small"
                          label="IP"
                          variant="outlined"
                          sx={{ height: 18, fontSize: 10, flexShrink: 0 }}
                        />
                      )}
                    </Box>

                    <Stack
                      direction="row"
                      spacing={1.25}
                      sx={{ alignItems: 'center', flexShrink: 0 }}
                    >
                      <Typography
                        variant="body2"
                        sx={{
                          fontFamily: 'monospace',
                          fontWeight: 600,
                          minWidth: 70,
                          textAlign: 'right',
                        }}
                      >
                        {formatTraffic(total)}
                      </Typography>

                      {isMacOS &&
                        (covered ? (
                          <Chip
                            size="small"
                            icon={
                              <CheckCircleOutlineRounded
                                sx={{ fontSize: 14 }}
                              />
                            }
                            label={t('connections.domainStats.bypassed')}
                            color="success"
                            variant="outlined"
                            sx={{ height: 22, fontSize: 11 }}
                          />
                        ) : kind !== 'direct' ? (
                          <Button
                            size="small"
                            variant="outlined"
                            color="success"
                            disabled={addingTarget === item.domain}
                            startIcon={
                              <AltRouteRounded sx={{ fontSize: 14 }} />
                            }
                            onClick={(e) => void handleBypassClick(e, item)}
                            sx={{
                              py: 0.15,
                              px: 1,
                              minHeight: 24,
                              fontSize: 11.5,
                              textTransform: 'none',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {t('connections.domainStats.addBypass')}
                          </Button>
                        ) : null)}
                    </Stack>
                  </Box>

                  {/* Row 2: Route Chip + Upload/Download + Connections */}
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 1.5,
                      pl: '30px',
                    }}
                  >
                    <Chip
                      size="small"
                      label={routeLabel}
                      title={routeLabel}
                      sx={{
                        height: 20,
                        fontSize: 11,
                        maxWidth: 260,
                        minWidth: 0,
                        flexShrink: 1,
                        bgcolor: alpha(routeColor, isDark ? 0.18 : 0.12),
                        color: routeTextColor,
                        fontWeight: 500,
                      }}
                    />

                    <Stack
                      direction="row"
                      spacing={1.5}
                      sx={{ alignItems: 'center', flexShrink: 0 }}
                    >
                      <Tooltip
                        title={t('shared.labels.uploaded')}
                        placement="top"
                        disableInteractive
                      >
                        <Stack
                          direction="row"
                          spacing={0.25}
                          sx={{
                            alignItems: 'center',
                            color: 'text.secondary',
                          }}
                        >
                          <ArrowUpwardRounded sx={{ fontSize: 13 }} />
                          <Typography
                            variant="caption"
                            sx={{ fontFamily: 'monospace' }}
                          >
                            {formatTraffic(item.upload)}
                          </Typography>
                        </Stack>
                      </Tooltip>

                      <Tooltip
                        title={t('shared.labels.downloaded')}
                        placement="top"
                        disableInteractive
                      >
                        <Stack
                          direction="row"
                          spacing={0.25}
                          sx={{
                            alignItems: 'center',
                            color: 'text.secondary',
                          }}
                        >
                          <ArrowDownwardRounded sx={{ fontSize: 13 }} />
                          <Typography
                            variant="caption"
                            sx={{ fontFamily: 'monospace' }}
                          >
                            {formatTraffic(item.download)}
                          </Typography>
                        </Stack>
                      </Tooltip>

                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ minWidth: 54, textAlign: 'right' }}
                      >
                        {t('connections.domainStats.connCount', {
                          count: item.connections,
                        })}
                      </Typography>
                    </Stack>
                  </Box>

                  <LinearProgress
                    variant="determinate"
                    value={percent}
                    sx={{
                      height: 4,
                      borderRadius: 2,
                      bgcolor: alpha(routeColor, 0.12),
                      '& .MuiLinearProgress-bar': {
                        borderRadius: 2,
                        bgcolor: routeColor,
                      },
                    }}
                  />
                </Box>
              </Box>
            )
          }}
        />
      )}

      <Menu
        anchorEl={resetMenuAnchor}
        open={Boolean(resetMenuAnchor)}
        onClose={() => setResetMenuAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{ paper: { sx: { mt: 0.5 } } }}
      >
        {selectedDate && (
          <MenuItem
            onClick={() => {
              const targetDate = selectedDate
              setResetMenuAnchor(null)
              reset(targetDate)
            }}
          >
            {t('connections.domainStats.resetSelectedDay', {
              date: selectedDate,
            })}
          </MenuItem>
        )}
        <MenuItem
          onClick={() => {
            setResetMenuAnchor(null)
            setConfirmResetAllOpen(true)
          }}
        >
          {t('connections.domainStats.resetAllHistory')}
        </MenuItem>
      </Menu>

      <Dialog
        open={confirmResetAllOpen}
        onClose={() => setConfirmResetAllOpen(false)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>
          {t('connections.domainStats.resetAllConfirmTitle')}
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            {t('connections.domainStats.resetAllConfirmBody')}
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button
            size="small"
            onClick={() => setConfirmResetAllOpen(false)}
            sx={{ textTransform: 'none' }}
          >
            {t('shared.actions.cancel')}
          </Button>
          <Button
            size="small"
            variant="contained"
            color="warning"
            onClick={() => {
              setConfirmResetAllOpen(false)
              reset()
            }}
            sx={{ textTransform: 'none' }}
          >
            {t('connections.domainStats.reset')}
          </Button>
        </DialogActions>
      </Dialog>

      <Menu
        anchorEl={bypassMenu?.anchorEl ?? null}
        open={Boolean(bypassMenu)}
        onClose={() => setBypassMenu(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{ paper: { sx: { mt: 0.5 } } }}
      >
        {bypassMenu && (
          <MenuItem
            onClick={() => {
              const target = bypassMenu.root
              setBypassMenu(null)
              void commitBypassEntry(target)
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
              void commitBypassEntry(target)
            }}
          >
            {t('connections.domainStats.bypassExactHost', {
              domain: bypassMenu.exact,
            })}
          </MenuItem>
        )}
      </Menu>
    </Box>
  )
}
