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
  Chip,
  LinearProgress,
  MenuItem,
  Stack,
  Tooltip,
  Typography,
  alpha,
  useTheme,
} from '@mui/material'
import { useLockFn } from 'ahooks'
import dayjs from 'dayjs'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BaseEmpty, BaseStyledSelect } from '@/components/base'
import { useVerge } from '@/hooks/use-verge'
import {
  type DomainTrafficEntry,
  isDomainCoveredByBypass,
  useDomainTraffic,
} from '@/services/domain-traffic'
import { showNotice } from '@/services/notice-service'
import getSystem from '@/utils/get-system'
import parseTraffic from '@/utils/parse-traffic'

const formatTraffic = (bytes: number) => parseTraffic(bytes).join(' ')

type RouteFilter = 'all' | 'proxy' | 'direct'
type SortKey = 'total' | 'download' | 'upload' | 'connections' | 'recent'

interface DomainTrafficPanelProps {
  searchText: string
  match: (input: string) => boolean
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

  const {
    entries,
    startedAt,
    totalProxyUpload,
    totalProxyDownload,
    totalDirectUpload,
    totalDirectDownload,
    reset,
  } = useDomainTraffic()

  const [routeFilter, setRouteFilter] = useState<RouteFilter>('all')
  const [sortBy, setSortBy] = useState<SortKey>('total')
  const [addingDomain, setAddingDomain] = useState<string | null>(null)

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

  const handleQuickBypass = useLockFn(async (domain: string) => {
    if (isDomainCoveredByBypass(domain, bypassDomains)) return
    setAddingDomain(domain)
    const nextDomains = [...bypassDomains, domain]
    mutateVerge((prev) => ({
      ...prev,
      app_proxy_bypass_domains: nextDomains,
    }))
    try {
      await patchVerge({ app_proxy_bypass_domains: nextDomains })
      showNotice.success(
        t('home.components.appProxyHome.bypassAddedNotice', { name: domain }),
      )
    } catch (err) {
      mutateVerge()
      showNotice.error(err)
    } finally {
      setAddingDomain(null)
    }
  })

  const totalProxy = totalProxyUpload + totalProxyDownload
  const totalDirect = totalDirectUpload + totalDirectDownload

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
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 1.25,
        }}
      >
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
              bgcolor: alpha(theme.palette.primary.main, 0.12),
              color: 'primary.main',
              fontWeight: 500,
            }}
          />
          <Chip
            size="small"
            label={`${t('connections.domainStats.directTotal')}: ${formatTraffic(totalDirect)} (↑${formatTraffic(totalDirectUpload)} ↓${formatTraffic(totalDirectDownload)})`}
            sx={{
              bgcolor: alpha(theme.palette.success.main, 0.12),
              color: 'success.main',
              fontWeight: 500,
            }}
          />
          <Typography variant="caption" color="text.secondary">
            {t('connections.domainStats.since', {
              time: dayjs(startedAt).format('MM-DD HH:mm'),
            })}
          </Typography>
        </Stack>

        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <BaseStyledSelect
            value={routeFilter}
            onChange={(e) => setRouteFilter(e.target.value as RouteFilter)}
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
            disabled={entries.length === 0}
            startIcon={<DeleteOutlineRounded sx={{ fontSize: 16 }} />}
            onClick={reset}
            sx={{ textTransform: 'none', whiteSpace: 'nowrap' }}
          >
            {t('connections.domainStats.reset')}
          </Button>
        </Stack>
      </Box>

      {/* Domain List */}
      {filteredEntries.length === 0 ? (
        <Box sx={{ flex: 1, display: 'flex', alignItems: 'center' }}>
          <BaseEmpty textKey="connections.domainStats.empty" />
        </Box>
      ) : (
        <Box
          sx={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 0.75,
            pr: 0.5,
          }}
        >
          {filteredEntries.map((item, idx) => {
            const total = item.upload + item.download
            const percent = Math.max(2, Math.round((total / maxTraffic) * 100))
            const kind = getRouteKind(item)
            const covered =
              !item.isIp && isDomainCoveredByBypass(item.domain, bypassDomains)

            const routeColor =
              kind === 'direct'
                ? theme.palette.success.main
                : kind === 'mixed'
                  ? theme.palette.info.main
                  : theme.palette.primary.main

            const routeLabel =
              kind === 'direct'
                ? t('connections.domainStats.routeDirect')
                : kind === 'mixed'
                  ? t('connections.domainStats.routeMixed')
                  : item.lastProxy
                    ? `${t('connections.domainStats.routeProxy')} · ${item.lastProxy}`
                    : t('connections.domainStats.routeProxy')

            return (
              <Box
                key={item.domain}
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
                  gap: 0.75,
                }}
              >
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 1.5,
                    flexWrap: 'wrap',
                  }}
                >
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 1,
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
                        sx={{ height: 18, fontSize: 10 }}
                      />
                    )}
                    <Chip
                      size="small"
                      label={routeLabel}
                      sx={{
                        height: 20,
                        fontSize: 11,
                        maxWidth: 200,
                        bgcolor: alpha(routeColor, 0.12),
                        color: routeColor,
                        fontWeight: 500,
                      }}
                    />
                  </Box>

                  <Stack
                    direction="row"
                    spacing={1.5}
                    sx={{ alignItems: 'center', flexShrink: 0 }}
                  >
                    <Tooltip title={t('shared.labels.uploaded')}>
                      <Stack
                        direction="row"
                        spacing={0.25}
                        sx={{ alignItems: 'center', color: 'text.secondary' }}
                      >
                        <ArrowUpwardRounded sx={{ fontSize: 14 }} />
                        <Typography
                          variant="caption"
                          sx={{ fontFamily: 'monospace' }}
                        >
                          {formatTraffic(item.upload)}
                        </Typography>
                      </Stack>
                    </Tooltip>

                    <Tooltip title={t('shared.labels.downloaded')}>
                      <Stack
                        direction="row"
                        spacing={0.25}
                        sx={{ alignItems: 'center', color: 'text.secondary' }}
                      >
                        <ArrowDownwardRounded sx={{ fontSize: 14 }} />
                        <Typography
                          variant="caption"
                          sx={{ fontFamily: 'monospace' }}
                        >
                          {formatTraffic(item.download)}
                        </Typography>
                      </Stack>
                    </Tooltip>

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

                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ minWidth: 54, textAlign: 'right' }}
                    >
                      {t('connections.domainStats.connCount', {
                        count: item.connections,
                      })}
                    </Typography>

                    {isMacOS && !item.isIp && (
                      covered ? (
                        <Chip
                          size="small"
                          icon={<CheckCircleOutlineRounded sx={{ fontSize: 14 }} />}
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
                          disabled={addingDomain === item.domain}
                          startIcon={<AltRouteRounded sx={{ fontSize: 14 }} />}
                          onClick={() => void handleQuickBypass(item.domain)}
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
                      ) : null
                    )}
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
            )
          })}
        </Box>
      )}
    </Box>
  )
}
