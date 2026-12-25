import {
  CheckBoxRounded,
  CheckRounded,
  CloseRounded,
  IndeterminateCheckBoxRounded,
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
  MenuItem,
  MenuList,
  Popover,
  Stack,
  TextField,
  Tooltip,
  Typography,
  alpha,
  lighten,
  useTheme,
} from '@mui/material'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import delayManager from '@/services/delay'
import { classifyDelay } from '@/utils/delay'
import {
  type OutboundNodeOption,
  filterAndSortOutboundNodes,
  pickTopAvailablePoolCandidates,
} from '@/utils/node-filter-sort'
import { type CountryPoolSummary, detectNodeCountryCode } from '@/utils/node-region'

export interface OutboundNodePopoverProps {
  anchorEl: HTMLElement | null
  onClose: () => void
  selectedName: string
  groupNodes: OutboundNodeOption[]
  hasTestableMembers: boolean
  testingDelay: boolean
  syncing: boolean
  latencyTimeout: number
  isCountryMode: boolean
  selectedCountryGroup: CountryPoolSummary | undefined
  countryGroups: CountryPoolSummary[]
  failoverNodes: string[]
  poolSet: Set<string>
  activePoolSet: Set<string>
  validManualPoolCount: number
  hotStandbySet: Set<string>
  nodeKeyword: string
  onNodeKeywordChange: (next: string) => void
  sortNodesByDelay: boolean
  onToggleSortByDelay: () => void
  onlyAvailable: boolean
  onToggleOnlyAvailable: () => void
  poolOnly: boolean
  onTogglePoolOnly: () => void
  onResetFilters: () => void
  onTestDelay: () => Promise<void>
  onSelectNode: (nodeName: string) => void
  onTogglePoolNode: (nodeName: string) => Promise<void>
  onAddTopToPool: (missingTop: string[]) => Promise<void>
  onUncheckFiltered: (checkedNames: string[]) => Promise<void>
  onClearPool: () => Promise<void>
}

export const OutboundNodePopover = ({
  anchorEl,
  onClose,
  selectedName,
  groupNodes,
  hasTestableMembers,
  testingDelay,
  syncing,
  latencyTimeout,
  isCountryMode,
  selectedCountryGroup,
  countryGroups,
  failoverNodes,
  poolSet,
  activePoolSet,
  validManualPoolCount,
  hotStandbySet,
  nodeKeyword,
  onNodeKeywordChange,
  sortNodesByDelay,
  onToggleSortByDelay,
  onlyAvailable,
  onToggleOnlyAvailable,
  poolOnly,
  onTogglePoolOnly,
  onResetFilters,
  onTestDelay,
  onSelectNode,
  onTogglePoolNode,
  onAddTopToPool,
  onUncheckFiltered,
  onClearPool,
}: OutboundNodePopoverProps) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const readablePrimary = isDark
    ? lighten(theme.palette.primary.main, 0.35)
    : theme.palette.primary.main
  const nodeSearchInputRef = useRef<HTMLInputElement | null>(null)
  const [selectedRegionCode, setSelectedRegionCode] = useState<string | null>(
    null,
  )
  const isOpen = Boolean(anchorEl)

  // Bilingual quick region filters derived from detected country groups (top 4).
  const quickRegionGroups = useMemo(
    () => countryGroups.slice(0, 4),
    [countryGroups],
  )

  const activeRegionCode = useMemo(
    () =>
      selectedRegionCode &&
      quickRegionGroups.some((group) => group.code === selectedRegionCode)
        ? selectedRegionCode
        : null,
    [selectedRegionCode, quickRegionGroups],
  )

  const filteredGroupNodes = useMemo(() => {
    const base = activeRegionCode
      ? groupNodes.filter(
          (node) =>
            !node.isGroup &&
            detectNodeCountryCode(node.name) === activeRegionCode,
        )
      : groupNodes
    return filterAndSortOutboundNodes(
      base,
      nodeKeyword,
      sortNodesByDelay,
      latencyTimeout,
      {
        onlyAvailable,
        poolOnly,
        poolSet: activePoolSet,
      },
    )
  }, [
    activeRegionCode,
    groupNodes,
    nodeKeyword,
    sortNodesByDelay,
    latencyTimeout,
    onlyAvailable,
    poolOnly,
    activePoolSet,
  ])

  const topAvailableCandidates = useMemo(
    () =>
      pickTopAvailablePoolCandidates(filteredGroupNodes, 10, latencyTimeout),
    [filteredGroupNodes, latencyTimeout],
  )

  const missingTopAvailable = useMemo(
    () => topAvailableCandidates.filter((name) => !poolSet.has(name)),
    [topAvailableCandidates, poolSet],
  )

  const filteredCheckedNames = useMemo(
    () =>
      filteredGroupNodes
        .filter((node) => !node.isGroup && poolSet.has(node.name))
        .map((node) => node.name),
    [filteredGroupNodes, poolSet],
  )

  return (
    <Popover
      open={isOpen}
      anchorEl={anchorEl}
      onClose={onClose}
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
            width: Math.max(anchorEl?.offsetWidth ?? 0, 380),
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
            onChange={(e) => onNodeKeywordChange(e.target.value)}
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
                onSelectNode(filteredGroupNodes[0].name)
                onClose()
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
                        onNodeKeywordChange('')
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
              onClick={onToggleSortByDelay}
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
                disabled={testingDelay || !hasTestableMembers}
                onClick={() => void onTestDelay()}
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
            onClick={onToggleOnlyAvailable}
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
                  onClick={onTogglePoolOnly}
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
                  count: validManualPoolCount,
                })}
                color={poolOnly ? 'primary' : 'default'}
                variant={poolOnly ? 'filled' : 'outlined'}
                onClick={onTogglePoolOnly}
                sx={{
                  height: 22,
                  fontSize: 11,
                  '& .MuiChip-icon': { ml: 0.5, mr: -0.25 },
                }}
              />
            </Tooltip>
          )}
          {quickRegionGroups.map((region) => {
            const isRegionActive = activeRegionCode === region.code
            return (
              <Chip
                key={region.code}
                size="small"
                label={`${region.flag} ${region.label}`}
                color={isRegionActive ? 'primary' : 'default'}
                variant={isRegionActive ? 'filled' : 'outlined'}
                onClick={() =>
                  setSelectedRegionCode(isRegionActive ? null : region.code)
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
            {nodeKeyword.trim() || onlyAvailable || poolOnly || activeRegionCode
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
                    onClick={() => void onAddTopToPool(missingTopAvailable)}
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
                      count: validManualPoolCount,
                    })}
                  </Typography>
                )}
              </Box>

              <Stack
                direction="row"
                spacing={0.5}
                sx={{ alignItems: 'center', flexShrink: 0 }}
              >
                {filteredCheckedNames.length > 0 &&
                  filteredCheckedNames.length < failoverNodes.length && (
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
                          onClick={() =>
                            void onUncheckFiltered(filteredCheckedNames)
                          }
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
                              count: filteredCheckedNames.length,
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
                        onClick={() => void onClearPool()}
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
          {(nodeKeyword.trim() || onlyAvailable || poolOnly || activeRegionCode) && (
            <Button
              size="small"
              variant="text"
              onClick={() => {
                setSelectedRegionCode(null)
                onResetFilters()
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
                  onSelectNode(node.name)
                  onClose()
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
                          onChange={() => void onTogglePoolNode(node.name)}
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
  )
}
