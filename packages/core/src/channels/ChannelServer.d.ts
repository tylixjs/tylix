import type { WebSocket, WebSocketServer } from 'ws'

export interface ChannelHandlers {
  /** Who may join: a falsy answer (or a throw) closes the connection with 1008 "Not allowed". */
  authorize?: (req: import('node:http').IncomingMessage) => boolean | Promise<boolean>
  onConnect?: (ws: WebSocket & { request: import('node:http').IncomingMessage }, req: import('node:http').IncomingMessage) => void
  onMessage?: (ws: WebSocket, data: unknown) => void
  onDisconnect?: (ws: WebSocket) => void
}

export interface ChannelServerOptions {
  /** Largest message a browser may send, in bytes (default 64 KiB, or CHANNELS_MAX_PAYLOAD). */
  maxPayload?: number
  /** How often connections are pinged; one that missed a ping is closed (default 30 s). */
  heartbeatMs?: number
  /** A client with more than this many bytes unsent misses messages (default 1 MiB). */
  maxBuffered?: number
}

/** CHANNELS_MAX_PAYLOAD, or 64 KiB. */
export declare function maxPayloadFromEnv(env?: Record<string, string | undefined>): number

export declare class ChannelServer {
  constructor(options?: ChannelServerOptions)
  /** Clients connected to `name` on this server. */
  count(name: string): number
  channels: Map<string, { handlers: ChannelHandlers; clients: Set<WebSocket> }>
  wss: WebSocketServer | null
  channel(name: string, handlers: ChannelHandlers): this
  /** Sends to this server's clients, and through the store to other channel servers. */
  broadcast(name: string, data: unknown): void
  /** Sends to this server's clients only. */
  deliver(name: string, data: unknown): void
  /** Relays broadcast() calls from the app and other channel servers to this server's clients. */
  connectStore(store: import('../store/index.js').Store): Promise<this>
  listen(port: number): WebSocketServer
}