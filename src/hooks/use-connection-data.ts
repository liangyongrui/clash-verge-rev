import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { type ConnectionFrame, MihomoWebSocket } from 'tauri-plugin-mihomo-api'

import { drainBackgroundDomainTraffic } from '@/services/cmds'
import {
  ingestConnectionsSnapshot,
  mergeBackgroundDomainTraffic,
} from '@/services/domain-traffic'

const MAX_CLOSED_CONNS_NUM = 500
const CONNECTION_UPDATE_THROTTLE_MS = 500
const HIDDEN_CONNECTION_UPDATE_THROTTLE_MS = 2_000
const CONNECTION_RECONNECT_DELAY_MS = 1_000

let backgroundDrainPromise: Promise<void> | null = null

const ensureBackgroundDomainTrafficDrained = () => {
  if (!backgroundDrainPromise) {
    backgroundDrainPromise = drainBackgroundDomainTraffic()
      .then((drain) => {
        if (drain.deltas.length > 0 || drain.activeBaselines.length > 0) {
          mergeBackgroundDomainTraffic(drain)
        }
      })
      .catch(() => {})
  }
  return backgroundDrainPromise
}

type ConnectionMetadata = IConnectionsItem['metadata']
type ConnectionListener = () => void

const metadataValue = (value?: string) => value || ''

const initConnData: ConnectionMonitorData = {
  uploadTotal: 0,
  downloadTotal: 0,
  activeConnections: [],
  closedConnections: [],
}

interface ConnectionMonitorData {
  uploadTotal: number
  downloadTotal: number
  activeConnections: IConnectionsItem[]
  closedConnections: IConnectionsItem[]
}

interface ConnectionSummaryPayload {
  count?: number
}

interface ConnectionSummaryData {
  activeConnectionCount: number
}

const initConnSummaryData: ConnectionSummaryData = {
  activeConnectionCount: 0,
}

let connectionData: ConnectionMonitorData = initConnData
let connectionSummary: ConnectionSummaryData = initConnSummaryData
let flushTimer: ReturnType<typeof setTimeout> | null = null
let pendingMessageData: ConnectionFrame | null = null
let lastFlushAt = 0

const connectionListeners = new Set<ConnectionListener>()
const summaryListeners = new Set<ConnectionListener>()

const notifyConnectionListeners = () => {
  connectionListeners.forEach((listener) => listener())
}

const notifySummaryListeners = () => {
  summaryListeners.forEach((listener) => listener())
}

const sameMetadata = (left: ConnectionMetadata, right: ConnectionMetadata) =>
  metadataValue(left.network) === metadataValue(right.network) &&
  metadataValue(left.type) === metadataValue(right.type) &&
  metadataValue(left.host) === metadataValue(right.host) &&
  metadataValue(left.sniffHost) === metadataValue(right.sniffHost) &&
  metadataValue(left.sourceIP) === metadataValue(right.sourceIP) &&
  metadataValue(left.sourcePort) === metadataValue(right.sourcePort) &&
  metadataValue(left.destinationPort) ===
    metadataValue(right.destinationPort) &&
  metadataValue(left.destinationIP) === metadataValue(right.destinationIP) &&
  metadataValue(left.remoteDestination) ===
    metadataValue(right.remoteDestination) &&
  metadataValue(left.process) === metadataValue(right.process) &&
  metadataValue(left.processPath) === metadataValue(right.processPath)

const normalizeMetadata = (
  metadata: ConnectionMetadata,
  previous?: ConnectionMetadata,
): ConnectionMetadata => {
  const effectiveHost = metadata.host || metadata.sniffHost || ''
  const nextMeta =
    effectiveHost === metadata.host
      ? metadata
      : { ...metadata, host: effectiveHost }

  if (previous && sameMetadata(previous, nextMeta)) return previous

  return {
    network: nextMeta.network || '',
    type: nextMeta.type || '',
    host: effectiveHost,
    sniffHost: nextMeta.sniffHost || '',
    sourceIP: nextMeta.sourceIP || '',
    sourcePort: nextMeta.sourcePort || '',
    destinationPort: nextMeta.destinationPort || '',
    destinationIP: nextMeta.destinationIP || '',
    remoteDestination: nextMeta.remoteDestination || '',
    process: nextMeta.process || '',
    processPath: nextMeta.processPath || '',
  }
}

const sameChains = (left: string[], right: string[]) => {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false
  }
  return true
}

const normalizeChains = (chains: string[], previous?: string[]) => {
  if (previous && sameChains(previous, chains)) return previous
  return chains.slice()
}

const normalizeConnection = (
  connection: IConnectionsItem,
  previous?: IConnectionsItem,
): IConnectionsItem => {
  const metadata = normalizeMetadata(connection.metadata, previous?.metadata)
  const chains = normalizeChains(connection.chains || [], previous?.chains)
  const upload = connection.upload ?? 0
  const download = connection.download ?? 0
  const curUpload = previous ? upload - previous.upload : 0
  const curDownload = previous ? download - previous.download : 0
  const rule = connection.rule || ''
  const rulePayload = connection.rulePayload || ''
  const start = connection.start || ''

  if (
    previous &&
    previous.metadata === metadata &&
    previous.chains === chains &&
    previous.upload === upload &&
    previous.download === download &&
    previous.curUpload === curUpload &&
    previous.curDownload === curDownload &&
    previous.rule === rule &&
    previous.rulePayload === rulePayload &&
    previous.start === start
  ) {
    return previous
  }

  return {
    id: connection.id,
    metadata,
    upload,
    download,
    start,
    chains,
    rule,
    rulePayload,
    curUpload,
    curDownload,
  }
}

const mergeConnectionSnapshot = (
  payload: ConnectionFrame,
  previous: ConnectionMonitorData = initConnData,
): ConnectionMonitorData => {
  const nextConnections = payload.connections ?? []
  const previousActive = previous.activeConnections ?? []
  const previousClosed = previous.closedConnections ?? []
  const sameOrder =
    nextConnections.length === previousActive.length &&
    nextConnections.every(
      (connection, i) => connection.id === previousActive[i].id,
    )
  let previousActiveById: Map<string, IConnectionsItem> | undefined

  if (!sameOrder) {
    previousActiveById = new Map()
    for (let i = 0; i < previousActive.length; i++) {
      const previousConnection = previousActive[i]
      previousActiveById.set(previousConnection.id, previousConnection)
    }
  }

  let activeConnections = sameOrder ? previousActive : []
  for (let i = 0; i < nextConnections.length; i++) {
    const connection = nextConnections[i]
    const previousConnection = sameOrder
      ? previousActive[i]
      : previousActiveById?.get(connection.id)
    previousActiveById?.delete(connection.id)
    const normalized = normalizeConnection(connection, previousConnection)
    if (activeConnections[i] === normalized) continue
    if (activeConnections === previousActive) {
      activeConnections = previousActive.slice()
    }
    activeConnections[i] = normalized
  }

  const uploadTotal = payload.uploadTotal ?? 0
  const downloadTotal = payload.downloadTotal ?? 0
  if (!previousActiveById?.size) {
    if (
      activeConnections === previousActive &&
      uploadTotal === previous.uploadTotal &&
      downloadTotal === previous.downloadTotal
    ) {
      return previous
    }
    return {
      uploadTotal,
      downloadTotal,
      activeConnections,
      closedConnections: previousClosed,
    }
  }

  const removedConnectionCount = previousActiveById.size
  const dropFromClosed = Math.max(
    0,
    previousClosed.length + removedConnectionCount - MAX_CLOSED_CONNS_NUM,
  )
  const closedConnections =
    dropFromClosed >= previousClosed.length
      ? []
      : previousClosed.slice(dropFromClosed)

  const keepFromRemoved = MAX_CLOSED_CONNS_NUM - closedConnections.length
  let skipRemoved = Math.max(0, removedConnectionCount - keepFromRemoved)

  for (let i = 0; i < previousActive.length; i++) {
    const connection = previousActive[i]
    if (!previousActiveById.has(connection.id)) continue
    if (skipRemoved > 0) {
      skipRemoved -= 1
      continue
    }
    closedConnections.push(connection)
  }

  return {
    uploadTotal,
    downloadTotal,
    activeConnections,
    closedConnections,
  }
}

const mergeConnectionSummary = (
  payload: ConnectionSummaryPayload,
): ConnectionSummaryData => ({
  activeConnectionCount: payload.count ?? 0,
})

const flushPendingMessage = () => {
  flushTimer = null
  const payload = pendingMessageData
  pendingMessageData = null
  if (!payload || connectionListeners.size === 0) return

  lastFlushAt = Date.now()

  ingestConnectionsSnapshot(payload.connections ?? [])

  const nextData = mergeConnectionSnapshot(payload, connectionData)
  if (nextData === connectionData) return
  connectionData = nextData
  notifyConnectionListeners()
}

const enqueueConnectionMessage = (messageData: ConnectionFrame) => {
  pendingMessageData = messageData
  if (flushTimer) return

  const throttleMs =
    typeof document !== 'undefined' && document.visibilityState === 'hidden'
      ? HIDDEN_CONNECTION_UPDATE_THROTTLE_MS
      : CONNECTION_UPDATE_THROTTLE_MS
  const elapsed = Date.now() - lastFlushAt
  if (elapsed >= throttleMs) {
    flushPendingMessage()
    return
  }

  flushTimer = window.setTimeout(flushPendingMessage, throttleMs - elapsed)
}

const clearPendingMessage = () => {
  pendingMessageData = null
  if (flushTimer) {
    window.clearTimeout(flushTimer)
    flushTimer = null
  }
}

interface SocketSupervisor {
  start: () => void
  stopIfIdle: () => void
}

const createSocketSupervisor = <Frame extends object>(options: {
  listeners: Set<ConnectionListener>
  connectSocket: () => Promise<MihomoWebSocket<Frame>>
  onData: (data: Readonly<Frame>) => void
  closeLogLabel: string
  onIdle?: () => void
}): SocketSupervisor => {
  const { listeners, connectSocket, onData, closeLogLabel, onIdle } = options
  const hasSubscribers = () => listeners.size > 0
  let socket: MihomoWebSocket | null = null
  let connecting = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  const clearReconnectTimer = () => {
    if (!reconnectTimer) return
    window.clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  const closeSocket = async () => {
    const current = socket
    socket = null
    if (!current) return

    try {
      await current.close()
    } catch (err) {
      console.warn(`Failed to close ${closeLogLabel} websocket`, err)
    }
  }

  const scheduleReconnect = () => {
    if (!hasSubscribers()) return
    if (reconnectTimer) return
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null
      void connect()
    }, CONNECTION_RECONNECT_DELAY_MS)
  }

  const reconnect = async () => {
    if (!hasSubscribers()) return
    await closeSocket()
    scheduleReconnect()
  }

  const connect = async () => {
    if (socket || connecting) return
    if (!hasSubscribers()) return

    clearReconnectTimer()
    connecting = true

    try {
      const connected = await connectSocket()
      if (!hasSubscribers()) {
        await connected.close()
        return
      }
      socket = connected
      connected.addListener((message) => {
        if (socket === connected) onData(message)
      })
      connected.addErrorListener((error) => {
        if (socket === connected && error.startsWith('Websocket error')) {
          void reconnect()
        }
      })
    } catch {
      scheduleReconnect()
    } finally {
      connecting = false
    }
  }

  return {
    start: () => {
      void connect()
    },
    stopIfIdle: () => {
      if (hasSubscribers()) return

      onIdle?.()
      clearReconnectTimer()
      void closeSocket()
    },
  }
}

const handleSummary = (payload: ConnectionSummaryPayload) => {
  if (connectionSummary.activeConnectionCount === (payload.count ?? 0)) return

  connectionSummary = mergeConnectionSummary(payload)
  notifySummaryListeners()
}

const connectionSupervisor = createSocketSupervisor({
  listeners: connectionListeners,
  connectSocket: async () => {
    // Always merge lightweight-mode deltas and active baselines before the first
    // WebSocket frame can arrive, regardless of which route mounts first.
    await ensureBackgroundDomainTrafficDrained()
    return MihomoWebSocket.connect_connections()
  },
  onData: enqueueConnectionMessage,
  closeLogLabel: 'connection',
  onIdle: clearPendingMessage,
})

const summarySupervisor = createSocketSupervisor({
  listeners: summaryListeners,
  connectSocket: () => MihomoWebSocket.connect_connections_count(),
  onData: handleSummary,
  closeLogLabel: 'connections count',
})

const getConnectionSnapshot = () => connectionData
const getConnectionSummarySnapshot = () => connectionSummary

const subscribeConnectionData = (listener: ConnectionListener) => {
  connectionListeners.add(listener)
  connectionSupervisor.start()
  return () => {
    connectionListeners.delete(listener)
    connectionSupervisor.stopIfIdle()
  }
}

const subscribeConnectionSummary = (listener: ConnectionListener) => {
  summaryListeners.add(listener)
  summarySupervisor.start()
  return () => {
    summaryListeners.delete(listener)
    summarySupervisor.stopIfIdle()
  }
}

const clearClosedConnectionData = () => {
  if (connectionData.closedConnections.length === 0) return
  connectionData = {
    ...connectionData,
    closedConnections: [],
  }
  notifyConnectionListeners()
}

export const useConnectionData = (options?: { enabled?: boolean }) => {
  const enabled = options?.enabled ?? true
  const subscribe = useCallback(
    (listener: ConnectionListener) =>
      enabled ? subscribeConnectionData(listener) : () => {},
    [enabled],
  )
  const data = useSyncExternalStore(
    subscribe,
    getConnectionSnapshot,
    getConnectionSnapshot,
  )
  const response = useMemo(() => ({ data }), [data])
  const clearClosedConnections = useCallback(() => {
    clearClosedConnectionData()
  }, [])

  return {
    response,
    clearClosedConnections,
  }
}

export const useBackgroundConnectionTracker = () => {
  useEffect(() => {
    const noop = () => {}
    return subscribeConnectionData(noop)
  }, [])
}

export const useConnectionSummaryData = (options?: { enabled?: boolean }) => {
  const enabled = options?.enabled ?? true
  const subscribe = useCallback(
    (listener: ConnectionListener) =>
      enabled ? subscribeConnectionSummary(listener) : () => {},
    [enabled],
  )
  const data = useSyncExternalStore(
    subscribe,
    getConnectionSummarySnapshot,
    getConnectionSummarySnapshot,
  )
  const response = useMemo(() => ({ data }), [data])

  return {
    response,
  }
}
