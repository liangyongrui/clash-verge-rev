import { Menu, MenuItem } from '@mui/material'
import { useTranslation } from 'react-i18next'

import type { BypassMenuState } from './domain-traffic-utils'

interface DomainBypassMenuProps {
  menu: BypassMenuState | null
  onClose: () => void
  onSelectTarget: (target: string) => void
}

export const DomainBypassMenu = ({
  menu,
  onClose,
  onSelectTarget,
}: DomainBypassMenuProps) => {
  const { t } = useTranslation()

  return (
    <Menu
      anchorEl={menu?.anchorEl ?? null}
      open={Boolean(menu)}
      onClose={onClose}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{
        paper: {
          sx: { mt: 0.5 },
        },
      }}
    >
      {menu && (
        <MenuItem
          onClick={() => {
            const target = menu.root
            onClose()
            onSelectTarget(target)
          }}
        >
          {t('connections.domainStats.bypassRootDomain', {
            domain: menu.root,
          })}
        </MenuItem>
      )}
      {menu && (
        <MenuItem
          onClick={() => {
            const target = menu.exact
            onClose()
            onSelectTarget(target)
          }}
        >
          {t('connections.domainStats.bypassExactHost', {
            domain: menu.exact,
          })}
        </MenuItem>
      )}
    </Menu>
  )
}
