import {
  Box,
  Stack,
  Tooltip,
  Typography,
  alpha,
  lighten,
  useTheme,
} from '@mui/material'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { formatTraffic } from '@/components/shared/domain-traffic-utils'
import type { DailyTrafficSummary } from '@/services/domain-traffic'
import parseTraffic from '@/utils/parse-traffic'

function formatCompactTraffic(bytes: number): string {
  if (bytes <= 0) return '—'
  const [val, unit] = parseTraffic(bytes)
  const shortUnit =
    unit === 'B'
      ? 'B'
      : unit.endsWith('B')
        ? unit.slice(0, -1)
        : unit
  return `${val}${shortUnit}`
}

function formatShortDateLabel(
  dateKey: string,
  todayKey: string,
  todayLabel: string,
  isDense: boolean,
): string {
  if (dateKey === todayKey) return todayLabel
  const parts = dateKey.split('-')
  if (parts.length !== 3) return dateKey
  return isDense ? parts[2] : `${parts[1]}-${parts[2]}`
}

interface DailyTrafficChartProps {
  series: DailyTrafficSummary[]
  todayKey: string
  selectedDate: string | null
  onSelectDate: (date: string) => void
  compact?: boolean
  title?: string
}

export const DailyTrafficChart = ({
  series,
  todayKey,
  selectedDate,
  onSelectDate,
  compact = false,
  title,
}: DailyTrafficChartProps) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const isDense = series.length > 10
  const barTrackHeight = compact ? 48 : 80

  const { maxTotal, periodTotal, activeDays, peakIndex } = useMemo(() => {
    let max = 0
    let sum = 0
    let daysWithTraffic = 0
    let peak = -1
    for (let i = 0; i < series.length; i += 1) {
      const day = series[i]
      const total = day.upload + day.download
      sum += total
      if (total > 0) {
        daysWithTraffic += 1
      }
      if (total > max) {
        max = total
        peak = i
      }
    }
    return {
      maxTotal: max || 1,
      periodTotal: sum,
      activeDays: daysWithTraffic,
      peakIndex: peak,
    }
  }, [series])

  const selectedIndex = selectedDate
    ? series.findIndex((day) => day.date === selectedDate)
    : -1
  const todayIndex = series.findIndex((day) => day.date === todayKey)
  const denseTodayLabelShown =
    todayIndex >= 0 &&
    (selectedIndex === -1 || Math.abs(todayIndex - selectedIndex) >= 3)

  const dailyAverage =
    activeDays > 0 ? Math.round(periodTotal / activeDays) : 0

  return (
    <Box
      sx={{
        px: compact ? 1.25 : 1.5,
        py: compact ? 1 : 1.25,
        borderRadius: 1.5,
        border: 1,
        borderColor: 'divider',
        bgcolor: isDark
          ? alpha('#ffffff', 0.025)
          : alpha(theme.palette.primary.main, 0.02),
      }}
    >
      {/* Header & Legend */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 1,
          mb: compact ? 0.75 : 1,
        }}
      >
        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.25 }}
        >
          {title && (
            <Typography variant="caption" sx={{ fontWeight: 600 }}>
              {title}
            </Typography>
          )}
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontFamily: 'monospace' }}
          >
            {periodTotal > 0
              ? t('connections.domainStats.dailySummary', {
                  total: formatTraffic(periodTotal),
                  avg: formatTraffic(dailyAverage),
                })
              : t('connections.domainStats.dailyNoTraffic')}
          </Typography>
        </Stack>

        <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center' }}>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <Box
              sx={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                bgcolor: 'primary.main',
              }}
            />
            <Typography variant="caption" color="text.secondary">
              {t('connections.domainStats.routeProxy')}
            </Typography>
          </Stack>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <Box
              sx={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                bgcolor: 'success.main',
              }}
            />
            <Typography variant="caption" color="text.secondary">
              {t('connections.domainStats.routeDirect')}
            </Typography>
          </Stack>
          {!compact && (
            <Typography
              variant="caption"
              color="text.disabled"
              sx={{ display: { xs: 'none', sm: 'inline' } }}
            >
              {t('connections.domainStats.clickDayHint')}
            </Typography>
          )}
        </Stack>
      </Box>

      {/* Stacked Vertical Bar Chart */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: isDense ? 0.2 : 0.75,
          width: '100%',
          overflow: 'visible',
          pt: 0.5,
          pb: 0.25,
        }}
      >
        {series.map((day, index) => {
          const total = day.upload + day.download
          const proxyTotal = day.proxyUpload + day.proxyDownload
          const directTotal = day.directUpload + day.directDownload
          const isToday = day.date === todayKey
          const isSelected = selectedDate === day.date
          const heightPct = total > 0 ? (total / maxTotal) * 100 : 0
          const proxyPct = total > 0 ? (proxyTotal / total) * 100 : 0
          const directPct = total > 0 ? (directTotal / total) * 100 : 0
          const readablePrimary = isDark
            ? lighten(theme.palette.primary.main, 0.35)
            : theme.palette.primary.main

          const showTopValue =
            !isDense ||
            isSelected ||
            (total > 0 &&
              index === peakIndex &&
              (selectedIndex === -1 || Math.abs(peakIndex - selectedIndex) > 3))
          const isPeriodicAnchor =
            index === 0 || index === series.length - 1 || index % 5 === 0
          const collidesWithSelected =
            selectedIndex >= 0 && Math.abs(index - selectedIndex) < 3
          const collidesWithToday =
            denseTodayLabelShown && Math.abs(index - todayIndex) < 3
          const showBottomLabel =
            !isDense ||
            isSelected ||
            (isToday && denseTodayLabelShown) ||
            (isPeriodicAnchor && !collidesWithSelected && !collidesWithToday)
          const denseLabelAlign =
            index <= 1
              ? { left: 0, transform: 'none' }
              : index >= series.length - 2
                ? { right: 0, transform: 'none' }
                : { left: '50%', transform: 'translateX(-50%)' }

          const tooltipContent = (
            <Box sx={{ p: 0.25, minWidth: 180 }}>
              <Typography
                variant="caption"
                sx={{ fontWeight: 600, display: 'block', mb: 0.5 }}
              >
                {isToday
                  ? `${day.date} (${t('connections.domainStats.rangeToday')})`
                  : day.date}
              </Typography>
              <Typography
                variant="caption"
                sx={{ display: 'block', fontFamily: 'monospace' }}
              >
                {`${t('connections.domainStats.dailyTotalLabel')}: ${formatTraffic(total)}`}
                {day.domainCount > 0
                  ? ` · ${t('connections.domainStats.summaryDomains', { count: day.domainCount })}`
                  : ''}
              </Typography>
              <Typography
                variant="caption"
                sx={{
                  display: 'block',
                  fontFamily: 'monospace',
                  color: '#90caf9',
                }}
              >
                {`${t('connections.domainStats.routeProxy')}: ${formatTraffic(proxyTotal)} (↑${formatTraffic(day.proxyUpload)} ↓${formatTraffic(day.proxyDownload)})`}
              </Typography>
              <Typography
                variant="caption"
                sx={{
                  display: 'block',
                  fontFamily: 'monospace',
                  color: '#a5d6a7',
                }}
              >
                {`${t('connections.domainStats.routeDirect')}: ${formatTraffic(directTotal)} (↑${formatTraffic(day.directUpload)} ↓${formatTraffic(day.directDownload)})`}
              </Typography>
              <Typography
                variant="caption"
                sx={{
                  display: 'block',
                  mt: 0.5,
                  opacity: 0.8,
                  fontSize: 10.5,
                }}
              >
                {isSelected
                  ? t('connections.domainStats.clickDayClearHint')
                  : t('connections.domainStats.clickDayFilterHint')}
              </Typography>
            </Box>
          )

          return (
            <Tooltip
              key={day.date}
              title={tooltipContent}
              arrow
              placement="top"
              disableInteractive
            >
              <Box
                role="button"
                tabIndex={0}
                aria-pressed={isSelected}
                onClick={() => onSelectDate(day.date)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelectDate(day.date)
                  }
                }}
                sx={{
                  flex: 1,
                  minWidth: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 0.35,
                  py: 0.5,
                  px: isDense ? 0.1 : 0.4,
                  borderRadius: 1,
                  cursor: 'pointer',
                  userSelect: 'none',
                  overflow: 'visible',
                  border: 1,
                  borderColor: isSelected
                    ? alpha(theme.palette.primary.main, 0.65)
                    : 'transparent',
                  bgcolor: isSelected
                    ? alpha(theme.palette.primary.main, isDark ? 0.16 : 0.1)
                    : 'transparent',
                  transition: 'background-color 120ms ease, border-color 120ms ease',
                  '&:hover': {
                    bgcolor: isSelected
                      ? alpha(theme.palette.primary.main, isDark ? 0.2 : 0.14)
                      : alpha(theme.palette.text.primary, isDark ? 0.06 : 0.04),
                  },
                }}
              >
                <Box
                  sx={{
                    position: 'relative',
                    width: '100%',
                    height: 14,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    overflow: 'visible',
                  }}
                >
                  {showTopValue && (
                    <Typography
                      variant="caption"
                      sx={{
                        position: isDense ? 'absolute' : 'static',
                        ...(isDense ? denseLabelAlign : {}),
                        whiteSpace: 'nowrap',
                        fontFamily: 'monospace',
                        fontSize: compact ? 10 : 10.5,
                        lineHeight: 1.2,
                        color:
                          total > 0
                            ? isSelected || isToday
                              ? readablePrimary
                              : 'text.secondary'
                            : 'text.disabled',
                        fontWeight: isSelected || isToday ? 600 : 400,
                        pointerEvents: 'none',
                      }}
                    >
                      {formatCompactTraffic(total)}
                    </Typography>
                  )}
                </Box>

                <Box
                  sx={{
                    width: '100%',
                    maxWidth: isDense ? 12 : compact ? 24 : 28,
                    height: barTrackHeight,
                    borderRadius: 1,
                    bgcolor: alpha(
                      theme.palette.text.primary,
                      isDark ? 0.07 : 0.06,
                    ),
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'flex-end',
                    overflow: 'hidden',
                  }}
                >
                  {total > 0 && (
                    <Box
                      sx={{
                        width: '100%',
                        height: `${heightPct}%`,
                        minHeight: 4,
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'flex-end',
                        borderRadius: 1,
                        overflow: 'hidden',
                      }}
                    >
                      {directTotal > 0 && (
                        <Box
                          sx={{
                            width: '100%',
                            height: `${directPct}%`,
                            minHeight: 2,
                            bgcolor: 'success.main',
                          }}
                        />
                      )}
                      {proxyTotal > 0 && (
                        <Box
                          sx={{
                            width: '100%',
                            height: `${proxyPct}%`,
                            minHeight: 2,
                            bgcolor: 'primary.main',
                          }}
                        />
                      )}
                    </Box>
                  )}
                </Box>

                <Box
                  sx={{
                    position: 'relative',
                    width: '100%',
                    height: 13,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    overflow: 'visible',
                  }}
                >
                  {showBottomLabel && (
                    <Typography
                      variant="caption"
                      noWrap
                      sx={{
                        position: isDense ? 'absolute' : 'static',
                        ...(isDense ? denseLabelAlign : {}),
                        whiteSpace: 'nowrap',
                        fontSize: isDense ? 9.5 : 10.5,
                        lineHeight: 1.2,
                        color:
                          isSelected || isToday
                            ? readablePrimary
                            : 'text.secondary',
                        fontWeight: isSelected || isToday ? 600 : 400,
                        pointerEvents: 'none',
                      }}
                    >
                      {formatShortDateLabel(
                        day.date,
                        todayKey,
                        t('connections.domainStats.rangeToday'),
                        isDense,
                      )}
                    </Typography>
                  )}
                </Box>
              </Box>
            </Tooltip>
          )
        })}
      </Box>
    </Box>
  )
}
