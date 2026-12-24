import {
  AddRounded,
  AppsRounded,
  DeleteOutlineRounded,
  FolderOpenRounded,
  RefreshRounded,
  SyncRounded,
} from '@mui/icons-material'
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  Divider,
  FormControl,
  IconButton,
  InputLabel,
  List,
  ListItem,
  ListItemIcon,
  ListItemText,
  MenuItem,
  Select,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { open as openFileDialog } from '@tauri-apps/plugin-dialog'
import { useLockFn } from 'ahooks'
import type { Ref } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BaseDialog, type DialogRef, Switch } from '@/components/base'
import { useVerge } from '@/hooks/use-verge'
import {
  type AppProxyStatus,
  getAppProxyStatus,
  getRuntimeConfig,
  listInstalledApps,
  syncAppProxy,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { useQuery } from '@/services/query-client'
import {
  formatAppDisplayName,
  isInternalAppProxyGroup,
  parseBypassEntries,
} from '@/utils/app-proxy-bypass'

import { useSettingDialog } from '../settings-search-context'

export function AppProxyViewer({ ref }: { ref?: Ref<DialogRef> }) {
  const { t } = useTranslation()
  const { verge, mutateVerge, patchVerge } = useVerge()

  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [status, setStatus] = useState<AppProxyStatus | null>(null)
  const [proxyGroups, setProxyGroups] = useState<string[]>([])
  const [selectedApps, setSelectedApps] = useState<string[]>([])
  const [selectedGroup, setSelectedGroup] = useState<string>('')
  const [directCn, setDirectCn] = useState<boolean>(true)
  const [preserveProfileRules, setPreserveProfileRules] =
    useState<boolean>(false)
  const [bypassDomains, setBypassDomains] = useState<string[]>([])
  const [inputValue, setInputValue] = useState<string>('')
  const [bypassInput, setBypassInput] = useState<string>('')
  const openRef = useRef(false)
  const savingRef = useRef(false)
  const statusReqIdRef = useRef(0)
  const dialogLoadIdRef = useRef(0)

  useEffect(() => {
    return () => {
      openRef.current = false
    }
  }, [])

  const { data: installedApps = [] } = useQuery({
    queryKey: ['app-proxy-installed-apps'],
    queryFn: listInstalledApps,
    staleTime: 5 * 60_000,
    enabled: open,
  })

  const refreshStatus = useCallback(async () => {
    const reqId = ++statusReqIdRef.current
    setLoadingStatus(true)
    try {
      const next = await getAppProxyStatus()
      if (openRef.current && reqId === statusReqIdRef.current) {
        setStatus(next)
      }
    } catch (err) {
      if (openRef.current && reqId === statusReqIdRef.current) {
        showNotice.error(err)
      }
    } finally {
      if (reqId === statusReqIdRef.current) {
        setLoadingStatus(false)
      }
    }
  }, [])

  const loadDialogData = useCallback(async () => {
    const loadId = ++dialogLoadIdRef.current
    const statusReqId = ++statusReqIdRef.current
    setLoadingStatus(true)
    const savedGroup = verge?.app_proxy_group ?? ''
    setSelectedApps([...(verge?.app_proxy_apps ?? [])])
    setSelectedGroup(savedGroup)
    setDirectCn(verge?.app_proxy_direct_cn ?? true)
    setPreserveProfileRules(Boolean(verge?.app_proxy_preserve_profile_rules))
    setBypassDomains([...(verge?.app_proxy_bypass_domains ?? [])])
    setInputValue('')
    setBypassInput('')

    try {
      const [statusRes, runtimeRes] = await Promise.allSettled([
        getAppProxyStatus(),
        getRuntimeConfig(),
      ])

      if (!openRef.current) return

      if (
        statusRes.status === 'fulfilled' &&
        statusReqId === statusReqIdRef.current
      ) {
        setStatus(statusRes.value)
      }
      if (loadId !== dialogLoadIdRef.current) return
      if (runtimeRes.status === 'fulfilled') {
        const allGroups = (runtimeRes.value?.['proxy-groups'] ?? []).filter(
          (g) => Boolean(g.name) && !isInternalAppProxyGroup(g.name),
        )
        const selectorGroups = allGroups
          .filter((g) => g.type?.toLowerCase() === 'select')
          .map((g) => g.name)
        const fallbackGroups =
          selectorGroups.length > 0
            ? selectorGroups
            : allGroups.map((g) => g.name)
        if (
          savedGroup &&
          allGroups.some((g) => g.name === savedGroup) &&
          !fallbackGroups.includes(savedGroup)
        ) {
          setProxyGroups([savedGroup, ...fallbackGroups])
        } else {
          setProxyGroups(fallbackGroups)
        }
      }
    } finally {
      if (statusReqId === statusReqIdRef.current) {
        setLoadingStatus(false)
      }
    }
  }, [
    verge?.app_proxy_apps,
    verge?.app_proxy_group,
    verge?.app_proxy_direct_cn,
    verge?.app_proxy_preserve_profile_rules,
    verge?.app_proxy_bypass_domains,
  ])

  useSettingDialog(ref, 'app-proxy-viewer', open, () => ({
    open: () => {
      openRef.current = true
      setOpen(true)
      void loadDialogData()
    },
    close: () => {
      if (savingRef.current) return
      statusReqIdRef.current += 1
      setLoadingStatus(false)
      openRef.current = false
      setOpen(false)
    },
  }))

  const availableOptions = useMemo(() => {
    const selectedSet = new Set(selectedApps)
    return installedApps.filter((app) => !selectedSet.has(app.path))
  }, [installedApps, selectedApps])

  const addAppEntries = useCallback((entries: string[]) => {
    setSelectedApps((prev) => {
      const next = [...prev]
      for (const raw of entries) {
        const cleaned = raw.trim().replace(/\/+$/, '')
        if (cleaned && !next.includes(cleaned)) {
          next.push(cleaned)
        }
      }
      return next
    })
  }, [])

  const handleAddFromInput = useCallback(() => {
    const raw = inputValue.trim()
    if (!raw) return
    const matched = installedApps.find(
      (app) =>
        app.path === raw || app.name.toLowerCase() === raw.toLowerCase(),
    )
    addAppEntries([matched ? matched.path : raw])
    setInputValue('')
  }, [addAppEntries, inputValue, installedApps])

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
      addAppEntries(paths)
    } catch (err) {
      showNotice.error(err)
    }
  })

  const handleRemoveApp = useCallback((target: string) => {
    setSelectedApps((prev) => prev.filter((item) => item !== target))
  }, [])

  const handleAddBypassFromInput = useCallback(() => {
    const raw = bypassInput.trim()
    if (!raw) return
    const { valid, invalid } = parseBypassEntries(raw)
    if (valid.length === 0) {
      showNotice.error('home.components.appProxyHome.bypassInvalidNotice')
      return
    }
    setBypassDomains((prev) => {
      const seen = new Set(prev)
      const next = [...prev]
      for (const item of valid) {
        if (!seen.has(item)) {
          seen.add(item)
          next.push(item)
        }
      }
      return next
    })
    setBypassInput('')
    if (invalid.length > 0) {
      showNotice.info('home.components.appProxyHome.bypassInvalidNotice')
    }
  }, [bypassInput])

  const handleRemoveBypass = useCallback((target: string) => {
    setBypassDomains((prev) => prev.filter((item) => item !== target))
  }, [])

  const saveConfig = useLockFn(async (enableAfterSave: boolean) => {
    savingRef.current = true
    setSaving(true)
    try {
      // Fold any pending typed inputs so users do not lose text if they click Save before clicking "+".
      const pendingApp = inputValue.trim()
      const mergedApps = [...selectedApps]
      if (pendingApp) {
        const matched = installedApps.find(
          (app) =>
            app.path === pendingApp ||
            app.name.toLowerCase() === pendingApp.toLowerCase(),
        )
        const resolved = (matched ? matched.path : pendingApp).replace(
          /\/+$/,
          '',
        )
        if (resolved && !mergedApps.includes(resolved)) {
          mergedApps.push(resolved)
        }
      }

      const pendingBypass = bypassInput.trim()
      const mergedBypass = [...bypassDomains]
      if (pendingBypass) {
        const { valid, invalid } = parseBypassEntries(pendingBypass)
        if (valid.length === 0 && invalid.length > 0) {
          showNotice.error('home.components.appProxyHome.bypassInvalidNotice')
          return
        }
        for (const item of valid) {
          if (!mergedBypass.includes(item)) {
            mergedBypass.push(item)
          }
        }
        if (invalid.length > 0) {
          showNotice.info('home.components.appProxyHome.bypassInvalidNotice')
        }
      }

      const normalizedApps = mergedApps
        .map((item) => item.trim().replace(/\/+$/, ''))
        .filter(Boolean)
      const shouldEnable =
        enableAfterSave ||
        Boolean(verge?.enable_app_proxy_mode && normalizedApps.length > 0)

      if (enableAfterSave && normalizedApps.length === 0) {
        showNotice.error('settings.modals.appProxy.messages.emptyApps')
        return
      }

      const patch: Partial<IVergeConfig> = {
        app_proxy_apps: normalizedApps,
        app_proxy_group: selectedGroup,
        app_proxy_direct_cn: directCn,
        app_proxy_preserve_profile_rules: preserveProfileRules,
        app_proxy_bypass_domains: mergedBypass,
        ...(shouldEnable
          ? {
              enable_app_proxy_mode: true,
              enable_tun_mode: false,
              enable_system_proxy: false,
            }
          : verge?.enable_app_proxy_mode && normalizedApps.length === 0
            ? { enable_app_proxy_mode: false }
            : {}),
      }

      mutateVerge((prev) => ({ ...prev, ...patch }))
      await patchVerge(patch)
      setSelectedApps(normalizedApps)
      setBypassDomains(mergedBypass)
      setInputValue('')
      setBypassInput('')
      showNotice.success('settings.modals.appProxy.messages.applied')
      openRef.current = false
      setOpen(false)
    } catch (err) {
      mutateVerge()
      showNotice.error(err)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  })

  const handleResync = useLockFn(async () => {
    const reqId = ++statusReqIdRef.current
    setLoadingStatus(true)
    try {
      const res = await mutate(() => syncAppProxy(), {
        id: 'patch-verge-config',
        errorNotice: false,
      })
      if (res.ok && openRef.current && reqId === statusReqIdRef.current) {
        setStatus(res.value)
      }
      showNotice.success('home.components.appProxyHome.resyncSuccess')
    } catch (err) {
      if (openRef.current && reqId === statusReqIdRef.current) {
        showNotice.error(err)
      }
    } finally {
      if (reqId === statusReqIdRef.current) {
        setLoadingStatus(false)
      }
    }
  })

  const selectGroupOptions = useMemo(() => {
    if (selectedGroup && !proxyGroups.includes(selectedGroup)) {
      return [selectedGroup, ...proxyGroups]
    }
    return proxyGroups
  }, [proxyGroups, selectedGroup])

  const statusColor = status?.running
    ? 'success'
    : status?.tunless_installed
      ? 'default'
      : 'warning'

  const statusLabel = !status
    ? t('settings.modals.appProxy.status.checking')
    : !status.tunless_installed
      ? t('settings.modals.appProxy.status.notInstalled')
      : status.running
        ? t('settings.modals.appProxy.status.running')
        : t('settings.modals.appProxy.status.stopped')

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
            {t('settings.modals.appProxy.title')}
          </Typography>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <Chip
              size="small"
              color={statusColor}
              label={statusLabel}
              variant={status?.running ? 'filled' : 'outlined'}
            />
            {verge?.enable_app_proxy_mode && (
              <Tooltip
                title={t('settings.modals.appProxy.actions.resync')}
                placement="top"
                disableInteractive
              >
                <span>
                  <IconButton
                    size="small"
                    disabled={loadingStatus || saving}
                    onClick={() => void handleResync()}
                  >
                    <SyncRounded fontSize="small" />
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
                >
                  <RefreshRounded fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>
        </Box>
      }
      contentSx={{ width: 520, maxWidth: '100%' }}
      okBtn={
        verge?.enable_app_proxy_mode
          ? t('shared.actions.save')
          : t('settings.modals.appProxy.actions.saveAndEnable')
      }
      cancelBtn={t('shared.actions.cancel')}
      loading={saving}
      onClose={() => {
        if (savingRef.current) return
        statusReqIdRef.current += 1
        setLoadingStatus(false)
        openRef.current = false
        setOpen(false)
      }}
      onCancel={() => {
        if (savingRef.current) return
        statusReqIdRef.current += 1
        setLoadingStatus(false)
        openRef.current = false
        setOpen(false)
      }}
      onOk={() => void saveConfig(!verge?.enable_app_proxy_mode)}
    >
      <span data-settings-dialog="app-proxy-viewer" />

      <Stack spacing={2} sx={{ pt: 0.5 }}>
        {status && !status.tunless_installed && (
          <Alert severity="warning">
            {t('settings.modals.appProxy.messages.tunlessMissing', {
              path: status.tunless_path,
            })}
          </Alert>
        )}

        {status?.error && <Alert severity="error">{status.error}</Alert>}

        <Typography variant="body2" color="text.secondary">
          {t('settings.modals.appProxy.description')}
        </Typography>

        {status?.running && status.upstream && (
          <Typography variant="caption" color="text.secondary">
            {t('settings.modals.appProxy.status.detail', {
              upstream: status.upstream,
              capture:
                status.capture || t('settings.modals.appProxy.status.running'),
            })}
          </Typography>
        )}

        <FormControl
          fullWidth
          size="small"
          data-setting-target="settings.modals.appProxy.fields.proxyGroup"
        >
          <InputLabel id="app-proxy-group-label">
            {t('settings.modals.appProxy.fields.proxyGroup')}
          </InputLabel>
          <Select
            labelId="app-proxy-group-label"
            label={t('settings.modals.appProxy.fields.proxyGroup')}
            value={selectedGroup}
            onChange={(e) => setSelectedGroup(e.target.value)}
            MenuProps={{
              slotProps: {
                paper: {
                  sx: { maxHeight: 320 },
                },
              },
            }}
          >
            <MenuItem value="">
              {t('settings.modals.appProxy.fields.autoProxyGroup')}
            </MenuItem>
            {selectGroupOptions.map((group) => (
              <MenuItem key={group} value={group}>
                {group}
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: 'center' }}
          data-setting-target="settings.modals.appProxy.fields.addApp"
        >
          <Autocomplete
            freeSolo
            fullWidth
            size="small"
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
                addAppEntries([matched ? matched.path : raw])
              } else {
                addAppEntries([value.path])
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
                label={t('settings.modals.appProxy.fields.addApp')}
                placeholder={t(
                  'settings.modals.appProxy.placeholders.addApp',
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
                disabled={!inputValue.trim()}
                onClick={handleAddFromInput}
              >
                <AddRounded />
              </IconButton>
            </span>
          </Tooltip>

          <Tooltip
            title={t('settings.modals.appProxy.actions.pickApp')}
            placement="top"
            disableInteractive
          >
            <Button
              variant="outlined"
              size="small"
              startIcon={<FolderOpenRounded />}
              onClick={() => void handleBrowseApp()}
              sx={{ whiteSpace: 'nowrap', minWidth: 'fit-content' }}
            >
              {t('settings.modals.appProxy.actions.browse')}
            </Button>
          </Tooltip>
        </Stack>

        <Divider />

        <Box>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              mb: 1,
            }}
          >
            <Typography variant="subtitle2">
              {t('settings.modals.appProxy.fields.selectedApps', {
                count: selectedApps.length,
              })}
            </Typography>
            {!verge?.enable_app_proxy_mode && (
              <Button
                size="small"
                variant="text"
                disabled={saving}
                onClick={() => void saveConfig(false)}
              >
                {t('settings.modals.appProxy.actions.saveOnly')}
              </Button>
            )}
          </Box>

          {selectedApps.length === 0 ? (
            <Box
              sx={{
                py: 3,
                px: 2,
                textAlign: 'center',
                borderRadius: 1.5,
                border: '1px dashed',
                borderColor: 'divider',
              }}
            >
              <Typography variant="body2" color="text.secondary">
                {t('settings.modals.appProxy.messages.emptyListHint')}
              </Typography>
            </Box>
          ) : (
            <List
              dense
              sx={{
                maxHeight: 240,
                overflowY: 'auto',
                border: '1px solid',
                borderColor: 'divider',
                borderRadius: 1.5,
              }}
            >
              {selectedApps.map((appPath) => (
                <ListItem
                  key={appPath}
                  secondaryAction={
                    <IconButton
                      edge="end"
                      size="small"
                      onClick={() => handleRemoveApp(appPath)}
                    >
                      <DeleteOutlineRounded fontSize="small" />
                    </IconButton>
                  }
                >
                  <ListItemIcon sx={{ minWidth: 32 }}>
                    <AppsRounded fontSize="small" color="primary" />
                  </ListItemIcon>
                  <ListItemText
                    primary={formatAppDisplayName(appPath)}
                    secondary={appPath}
                    slotProps={{
                      secondary: {
                        noWrap: true,
                        title: appPath,
                      },
                    }}
                  />
                </ListItem>
              ))}
            </List>
          )}
        </Box>

        <Divider />

        <Box>
          <Box
            data-setting-target="settings.modals.appProxy.fields.directCn"
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              mb: 1,
            }}
          >
            <Tooltip
              title={t('home.components.appProxyHome.directCnTooltip')}
              placement="top"
              disableInteractive
            >
              <Typography variant="subtitle2" sx={{ cursor: 'help' }}>
                {t('settings.modals.appProxy.fields.directCn')}
              </Typography>
            </Tooltip>
            <Switch
              edge="end"
              checked={directCn}
              onChange={(_, val) => setDirectCn(val)}
            />
          </Box>

          <Box
            data-setting-target="settings.modals.appProxy.fields.preserveProfileRules"
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              mb: 1,
            }}
          >
            <Tooltip
              title={t(
                'home.components.appProxyHome.preserveProfileRulesTooltip',
              )}
              placement="top"
              disableInteractive
            >
              <Typography variant="subtitle2" sx={{ cursor: 'help' }}>
                {t('settings.modals.appProxy.fields.preserveProfileRules')}
              </Typography>
            </Tooltip>
            <Switch
              edge="end"
              checked={preserveProfileRules}
              onChange={(_, val) => setPreserveProfileRules(val)}
            />
          </Box>

          <Typography variant="subtitle2" sx={{ mb: 1 }}>
            {t('settings.modals.appProxy.fields.bypassDomains', {
              count: bypassDomains.length,
            })}
          </Typography>

          <Stack
            direction="row"
            spacing={1}
            sx={{ alignItems: 'center', mb: 1 }}
            data-setting-target="settings.modals.appProxy.fields.addBypass"
          >
            <TextField
              fullWidth
              size="small"
              label={t('settings.modals.appProxy.fields.addBypass')}
              placeholder={t(
                'settings.modals.appProxy.placeholders.addBypass',
              )}
              value={bypassInput}
              onChange={(e) => setBypassInput(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.nativeEvent.isComposing &&
                  bypassInput.trim()
                ) {
                  e.preventDefault()
                  handleAddBypassFromInput()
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
                  disabled={!bypassInput.trim()}
                  onClick={handleAddBypassFromInput}
                >
                  <AddRounded />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>

          {bypassDomains.length > 0 && (
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
              {bypassDomains.map((domain) => (
                <Chip
                  key={domain}
                  label={domain}
                  size="small"
                  variant="outlined"
                  onDelete={() => handleRemoveBypass(domain)}
                />
              ))}
            </Box>
          )}
        </Box>
      </Stack>
    </BaseDialog>
  )
}
