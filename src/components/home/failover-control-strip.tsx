import { BoltRounded, HistoryRounded } from '@mui/icons-material'
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  Menu,
  MenuItem,
  Select,
  Stack,
  Tooltip,
  Typography,
  alpha,
  lighten,
  useTheme,
} from '@mui/material'
import dayjs from 'dayjs'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Switch } from '@/components/base'
import type { FailoverSwitchLogEntry } from '@/services/cmds'
import {
  type CountryPoolSummary,
  MAX_FALLBACK_COUNTRIES,
  countryFlagEmoji,
  getCountryDisplayName,
  isAiRestrictedCountry,
} from '@/utils/node-region'

const FAILOVER_THRESHOLD_OPTIONS = [300, 400, 600, 800] as const
const DEFAULT_VISIBLE_COUNTRIES = 6

export interface FailoverControlStripProps {
  isZh: boolean
  syncing: boolean
  isDisabled: boolean
  proxyActive: boolean
  failoverEnabled: boolean
  failoverMode: 'country' | 'manual'
  normalizedCountry: string
  selectedCountryGroup: CountryPoolSummary | undefined
  countryGroups: CountryPoolSummary[]
  normalizedFallbacks: string[]
  degradedFromCountry: string
  isFullOutageBackoff: boolean
  validActivePoolCount: number
  validManualPoolCount: number
  failoverThresholdMs: number
  isScanningNow: boolean
  switchingCountry: string | null
  failoverLogs: FailoverSwitchLogEntry[]
  onToggleFailover: (nextEnabled: boolean) => Promise<void>
  onModeChange: (nextMode: 'country' | 'manual') => Promise<void>
  onSelectCountry: (code: string) => Promise<void>
  onAddFallbackCountry: (code: string) => Promise<void>
  onRemoveFallbackCountry: (code: string) => Promise<void>
  onThresholdChange: (nextThreshold: number) => Promise<void>
  onScanNow: () => Promise<void>
  onOpenCheckedPool: () => void
  onOpenLogs: () => void
}

export const FailoverControlStrip = ({
  isZh,
  syncing,
  isDisabled,
  proxyActive,
  failoverEnabled,
  failoverMode,
  normalizedCountry,
  selectedCountryGroup,
  countryGroups,
  normalizedFallbacks,
  degradedFromCountry,
  isFullOutageBackoff,
  validActivePoolCount,
  validManualPoolCount,
  failoverThresholdMs,
  isScanningNow,
  switchingCountry,
  failoverLogs,
  onToggleFailover,
  onModeChange,
  onSelectCountry,
  onAddFallbackCountry,
  onRemoveFallbackCountry,
  onThresholdChange,
  onScanNow,
  onOpenCheckedPool,
  onOpenLogs,
}: FailoverControlStripProps) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const readablePrimary = isDark
    ? lighten(theme.palette.primary.main, 0.35)
    : theme.palette.primary.main

  const [thresholdMenuOpen, setThresholdMenuOpen] = useState(false)
  const [fallbackMenuAnchor, setFallbackMenuAnchor] =
    useState<HTMLElement | null>(null)
  const [showAllCountries, setShowAllCountries] = useState(false)
  const fallbackMenuOpen = Boolean(fallbackMenuAnchor)
  const isCountryMode = failoverMode === 'country'

  const fallbackSet = useMemo(
    () => new Set(normalizedFallbacks),
    [normalizedFallbacks],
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
    : failoverEnabled && isFullOutageBackoff
      ? isCountryMode
        ? t('home.components.appProxyHome.failoverStatusOutageBackoff')
        : t('home.components.appProxyHome.failoverStatusPoolOutageBackoff')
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
          ? validManualPoolCount === 0
            ? t('home.components.appProxyHome.failoverStatusNeedNodes')
            : proxyActive
              ? t('home.components.appProxyHome.failoverStatusMonitoring', {
                  valid: validManualPoolCount,
                })
              : t('home.components.appProxyHome.failoverStatusStandby', {
                  valid: validManualPoolCount,
                })
          : validManualPoolCount > 0
            ? t('home.components.appProxyHome.failoverStatusOff', {
                count: validManualPoolCount,
              })
            : t('home.components.appProxyHome.failoverStatusEmpty')

  const failoverStatusColor = isScanningNow
    ? 'info.main'
    : failoverEnabled
      ? isFullOutageBackoff || validActivePoolCount === 0
        ? 'warning.main'
        : proxyActive
          ? 'success.main'
          : 'text.secondary'
      : 'text.secondary'

  const latestLog = failoverLogs[0]

  return (
    <Box
      sx={{
        mt: 1,
        px: 1.15,
        py: 0.8,
        borderRadius: 1.25,
        border: 1,
        borderColor: failoverEnabled
          ? alpha(
              isFullOutageBackoff || validActivePoolCount === 0
                ? theme.palette.warning.main
                : proxyActive
                  ? theme.palette.success.main
                  : theme.palette.text.primary,
              validActivePoolCount > 0 && !proxyActive && !isFullOutageBackoff
                ? 0.16
                : 0.35,
            )
          : 'divider',
        bgcolor: failoverEnabled
          ? alpha(
              isFullOutageBackoff || validActivePoolCount === 0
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
            onChange={(_, val) => void onToggleFailover(val)}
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
                  onClick={() => void onModeChange(modeKey)}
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
                      ? alpha(theme.palette.primary.main, isDark ? 0.22 : 0.14)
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
              onClick={onOpenCheckedPool}
              sx={{
                all: 'unset',
                fontSize: '0.75rem',
                lineHeight: 1.66,
                color: failoverStatusColor,
                fontWeight:
                  isScanningNow ||
                  isFullOutageBackoff ||
                  (failoverEnabled && proxyActive)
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
                isScanningNow ||
                isFullOutageBackoff ||
                (failoverEnabled && proxyActive)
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
                    onClick={() => void onSelectCountry(country.code)}
                    icon={isBusy ? <CircularProgress size={10} /> : undefined}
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
              title={t('home.components.appProxyHome.failoverFallbackTooltip')}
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
                    onDelete={() => void onRemoveFallbackCountry(code)}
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
                      onClick={(e) => setFallbackMenuAnchor(e.currentTarget)}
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
                        ? t('home.components.appProxyHome.failoverFallbackAdd')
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
                    onClick={() => {
                      setFallbackMenuAnchor(null)
                      void onAddFallbackCountry(option.code)
                    }}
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
                  fromCountry: getCountryDisplayName(degradedFromCountry, isZh),
                  toFlag: selectedCountryFlag,
                  toCountry: selectedCountryName,
                })}
              </Typography>
              <Button
                size="small"
                variant="outlined"
                color="warning"
                disabled={syncing || Boolean(switchingCountry)}
                onClick={() => void onSelectCountry(degradedFromCountry)}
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
                  country: getCountryDisplayName(degradedFromCountry, isZh),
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
            title={t('home.components.appProxyHome.failoverThresholdTooltip')}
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
              onChange={(e) => void onThresholdChange(Number(e.target.value))}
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
                  <Typography variant="caption" sx={{ fontFamily: 'monospace' }}>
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
                onClick={() => void onScanNow()}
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
            onClick={onOpenLogs}
            sx={{
              minWidth: 'fit-content',
              px: 0.6,
              py: 0.1,
              fontSize: 11.5,
              lineHeight: 1.5,
              textTransform: 'none',
              color:
                failoverLogs.length > 0 ? readablePrimary : 'text.secondary',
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
          onClick={onOpenLogs}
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
  )
}
