import {
  ArrowForwardRounded,
  DeleteOutlineRounded,
  RefreshRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  Chip,
  IconButton,
  Stack,
  Tooltip,
  Typography,
  alpha,
  lighten,
  useTheme,
} from '@mui/material'
import dayjs from 'dayjs'
import { useTranslation } from 'react-i18next'

import { BaseDialog } from '@/components/base'
import type { FailoverSwitchLogEntry } from '@/services/cmds'

interface NodeFailoverLogDialogProps {
  open: boolean
  logs: FailoverSwitchLogEntry[]
  loading?: boolean
  onClose: () => void
  onRefresh: () => void
  onClear: () => void
}

export const NodeFailoverLogDialog = ({
  open,
  logs,
  loading = false,
  onClose,
  onRefresh,
  onClear,
}: NodeFailoverLogDialogProps) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const readablePrimary = isDark
    ? lighten(theme.palette.primary.main, 0.35)
    : theme.palette.primary.main

  const formatDelayBadge = (delay: number) =>
    delay > 0
      ? `${delay} ms`
      : t('home.components.appProxyHome.nodeDelayTimeout')

  const getReasonLabel = (entry: FailoverSwitchLogEntry) => {
    switch (entry.reason) {
      case 'timeout':
        return t('home.components.appProxyHome.failoverReasonTimeout')
      case 'passive_fail':
        return t('home.components.appProxyHome.failoverReasonPassiveFail')
      case 'high_latency':
        return t('home.components.appProxyHome.failoverReasonHighLatency', {
          ms: entry.thresholdMs,
        })
      case 'country_switch':
        return t('home.components.appProxyHome.failoverReasonCountrySwitch')
      case 'country_fallback':
        return t('home.components.appProxyHome.failoverReasonCountryFallback')
      case 'not_in_pool':
        return t('home.components.appProxyHome.failoverReasonNotInPool')
      case 'manual':
        return t('home.components.appProxyHome.failoverReasonManual')
      default: {
        const _exhaustive: never = entry.reason
        return _exhaustive
      }
    }
  }

  return (
    <BaseDialog
      open={open}
      title={
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 1,
          }}
        >
          <Typography variant="h6" component="span">
            {t('home.components.appProxyHome.failoverLogTitle')}
          </Typography>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
            <Tooltip
              title={t('settings.modals.appProxy.actions.refresh')}
              placement="top"
              disableInteractive
            >
              <span>
                <IconButton
                  size="small"
                  disabled={loading}
                  onClick={onRefresh}
                >
                  <RefreshRounded fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
            <Button
              size="small"
              variant="outlined"
              color="warning"
              disabled={loading || logs.length === 0}
              startIcon={<DeleteOutlineRounded sx={{ fontSize: 16 }} />}
              onClick={onClear}
              sx={{ textTransform: 'none', minWidth: 'fit-content' }}
            >
              {t('home.components.appProxyHome.failoverLogClear')}
            </Button>
          </Stack>
        </Box>
      }
      contentSx={{ width: 540, maxWidth: '100%', maxHeight: 460 }}
      disableOk
      cancelBtn={t('shared.actions.close')}
      onClose={onClose}
      onCancel={onClose}
    >
      {logs.length === 0 ? (
        <Box
          sx={{
            py: 5,
            px: 2,
            textAlign: 'center',
            borderRadius: 1.5,
            border: '1px dashed',
            borderColor: 'divider',
          }}
        >
          <Typography variant="body2" color="text.secondary">
            {t('home.components.appProxyHome.failoverLogEmpty')}
          </Typography>
        </Box>
      ) : (
        <Stack spacing={1} sx={{ pt: 0.5 }}>
          {logs.map((entry) => {
            const isSevere =
              entry.reason === 'timeout' || entry.reason === 'passive_fail'
            const isManual = entry.trigger === 'manual'
            const isTray = entry.trigger === 'tray'
            const reasonColor = isSevere
              ? theme.palette.error.main
              : entry.reason === 'high_latency' ||
                  entry.reason === 'country_fallback'
                ? theme.palette.warning.main
                : readablePrimary
            const triggerLabel = isTray
              ? t('home.components.appProxyHome.failoverTriggerTray')
              : isManual
                ? t('home.components.appProxyHome.failoverTriggerManual')
                : t('home.components.appProxyHome.failoverTriggerAuto')
            const triggerBg = isTray
              ? alpha(theme.palette.secondary.main, isDark ? 0.22 : 0.14)
              : isManual
                ? alpha(theme.palette.info.main, isDark ? 0.2 : 0.12)
                : alpha(theme.palette.success.main, isDark ? 0.2 : 0.12)
            const triggerColor = isTray
              ? isDark
                ? lighten(theme.palette.secondary.main, 0.35)
                : theme.palette.secondary.main
              : isManual
                ? isDark
                  ? lighten(theme.palette.info.main, 0.35)
                  : theme.palette.info.main
                : theme.palette.success.main

            return (
              <Box
                key={entry.id}
                sx={{
                  p: 1.25,
                  borderRadius: 1.5,
                  border: 1,
                  borderColor: 'divider',
                  bgcolor: isDark
                    ? alpha('#ffffff', 0.025)
                    : alpha(theme.palette.primary.main, 0.02),
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 0.6,
                }}
              >
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 1,
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={0.75}
                    sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                  >
                    <Chip
                      size="small"
                      label={triggerLabel}
                      sx={{
                        height: 20,
                        fontSize: 11,
                        bgcolor: triggerBg,
                        color: triggerColor,
                        fontWeight: 500,
                      }}
                    />
                    <Chip
                      size="small"
                      label={getReasonLabel(entry)}
                      sx={{
                        height: 20,
                        fontSize: 11,
                        bgcolor: alpha(reasonColor, isDark ? 0.18 : 0.12),
                        color: reasonColor,
                        fontWeight: 500,
                      }}
                    />
                  </Stack>

                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ fontFamily: 'monospace', flexShrink: 0 }}
                  >
                    {dayjs(entry.timestamp).format('MM-DD HH:mm:ss')}
                  </Typography>
                </Box>

                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.75,
                    flexWrap: 'wrap',
                  }}
                >
                  <Typography
                    variant="body2"
                    sx={{
                      color: 'text.secondary',
                      wordBreak: 'break-all',
                    }}
                  >
                    {entry.fromNode || '—'}
                    <Typography
                      component="span"
                      variant="caption"
                      sx={{
                        ml: 0.5,
                        fontFamily: 'monospace',
                        color:
                          entry.fromDelay === 0
                            ? 'error.main'
                            : entry.fromDelay > entry.thresholdMs
                              ? 'warning.main'
                              : 'text.secondary',
                      }}
                    >
                      ({formatDelayBadge(entry.fromDelay)})
                    </Typography>
                  </Typography>

                  <ArrowForwardRounded
                    sx={{ fontSize: 14, color: 'text.disabled', flexShrink: 0 }}
                  />

                  <Typography
                    variant="body2"
                    sx={{ fontWeight: 600, wordBreak: 'break-all' }}
                  >
                    {entry.toNode}
                    <Typography
                      component="span"
                      variant="caption"
                      sx={{
                        ml: 0.5,
                        fontFamily: 'monospace',
                        color: 'success.main',
                        fontWeight: 600,
                      }}
                    >
                      ({formatDelayBadge(entry.toDelay)})
                    </Typography>
                  </Typography>
                </Box>

                <Typography variant="caption" color="text.secondary">
                  {t('home.components.appProxyHome.failoverLogMeta', {
                    group: entry.group,
                    count: entry.testedCount,
                  })}
                </Typography>
              </Box>
            )
          })}
        </Stack>
      )}
    </BaseDialog>
  )
}
