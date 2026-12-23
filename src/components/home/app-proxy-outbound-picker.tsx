import {
  CheckRounded,
  CloseRounded,
  KeyboardArrowDownRounded,
  NetworkCheckRounded,
  SearchRounded,
  SwapVertRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  InputAdornment,
  MenuItem,
  MenuList,
  Popover,
  Select,
  Stack,
  TextField,
  Tooltip,
  Typography,
  alpha,
  lighten,
  useTheme,
} from '@mui/material'
import { useLockFn } from 'ahooks'
import { type MouseEvent, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useGroupDelays } from '@/hooks/use-group-delays'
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
import { filterAndSortOutboundNodes } from '@/utils/node-filter-sort'

interface AppProxyOutboundPickerProps {
  proxyView: ProxyViewV1 | undefined
  activeGroup: ProxyGroupView | undefined
  groupOptions: ProxyGroupView[]
  tunEnabled: boolean
  clashMode: string
  syncing: boolean
  latencyTimeout: number
  defaultLatencyTest: string | undefined
  onGroupChange: (nextGroup: string) => Promise<void>
  onNodeSelect: (groupName: string, nextNode: string, fixed?: string) => void
}

export const AppProxyOutboundPicker = ({
  proxyView,
  activeGroup,
  groupOptions,
  tunEnabled,
  clashMode,
  syncing,
  latencyTimeout,
  defaultLatencyTest,
  onGroupChange,
  onNodeSelect,
}: AppProxyOutboundPickerProps) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'

  const [testingDelay, setTestingDelay] = useState(false)
  const [nodePickerAnchor, setNodePickerAnchor] = useState<HTMLElement | null>(
    null,
  )
  const [nodeKeyword, setNodeKeyword] = useState('')
  const [sortNodesByDelay, setSortNodesByDelay] = useState(false)
  const nodeSearchInputRef = useRef<HTMLInputElement | null>(null)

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
        groupNodes: [] as { name: string; delay: number }[],
        groupMembers: [] as InteractableProxyMember[],
      }
    }
    const items: { name: string; delay: number }[] = []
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
        items.push({ name: detail.name, delay })
        members.push(resolved)
      } catch {
        // Ignore unresolved members.
      }
    }
    return { groupNodes: items, groupMembers: members }
  }, [proxyView, effectiveGroup, groupDelaySignal])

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
      if (!effectiveGroup || groupNodes.length === 0 || !isSelectableGroup) {
        return
      }
      setNodePickerAnchor(event.currentTarget)
    },
    [effectiveGroup, groupNodes.length, isSelectableGroup],
  )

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
      setSortNodesByDelay(true)
    } catch (err) {
      showNotice.error(err)
    } finally {
      setTestingDelay(false)
    }
  })

  const handleSelectNode = useCallback(
    (nextNode: string) => {
      if (!effectiveGroup || !nextNode || !isSelectableGroup) return
      onNodeSelect(
        effectiveGroup.name,
        nextNode,
        effectiveGroup.fixed ?? undefined,
      )
    },
    [effectiveGroup, isSelectableGroup, onNodeSelect],
  )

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
                void onGroupChange(e.target.value)
              }}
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
        title={
          effectiveGroup && !isSelectableGroup
            ? t('home.components.appProxyHome.outboundAutoGroupHint')
            : ''
        }
      >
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
                <Chip
                  size="small"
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
                  }}
                />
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

      <Popover
        open={isOpen}
        anchorEl={nodePickerAnchor}
        onClose={handleCloseNodePicker}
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
              width: Math.max(nodePickerAnchor?.offsetWidth ?? 0, 340),
              maxWidth: 'calc(100vw - 32px)',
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
          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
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
                  !e.nativeEvent.isComposing &&
                  filteredGroupNodes.length === 1
                ) {
                  e.preventDefault()
                  handleSelectNode(filteredGroupNodes[0].name)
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
                  ? t('home.components.appProxyHome.nodeSortDefaultTooltip')
                  : t('home.components.appProxyHome.nodeSortDelayTooltip')
              }
            >
              <Button
                size="small"
                variant={sortNodesByDelay ? 'contained' : 'outlined'}
                startIcon={<SwapVertRounded sx={{ fontSize: 15 }} />}
                onClick={() => setSortNodesByDelay((prev) => !prev)}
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

            <Tooltip title={t('home.components.appProxyHome.testDelay')}>
              <span>
                <IconButton
                  size="small"
                  disabled={
                    testingDelay || !effectiveGroup || groupMembers.length === 0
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
                {t('home.components.appProxyHome.nodeFilterClear')}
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
                    handleSelectNode(node.name)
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
                  </Box>
                </MenuItem>
              )
            })}
          </MenuList>
        )}
      </Popover>
    </Box>
  )
}
