/** @muffin/atom-websdk/core — the web interface's request protocol, runtime-neutral (see src/request_channel.js). */

/** A reply from the gateway: its interface (`op`), the request's `ref` and `token`, and a result or an error. */
export interface Reply {
  op: string;
  ref?: string;
  token?: string;
  result?: unknown;
  error?: unknown;
  message?: string;
  statusCode?: number;
  [key: string]: unknown;
}

export interface RequestChannelOptions {
  /** Sends one text frame; throws when the connection is not open. */
  send(text: string): void;
  /** sha-256 hex of a text: the request's token. */
  digest(text: string): string | Promise<string>;
  /** How long a timed-out request keeps its turn on a gateway that does not echo `ref` (ms, default 10000). */
  lateReplyGrace?: number;
}

export class RequestChannel {
  constructor(options: RequestChannelOptions);
  /** True once a reply on this connection carried `ref`: requests then run side by side. */
  readonly echoesRef: boolean;
  /** How many requests wait for a reply. */
  readonly pending: number;
  /**
   * "host:::Service" with a request message, or "host|||Name" to subscribe. Resolves with the reply; rejects with
   * the reply when its `error` is truthy, or with `{ message }` (no reply in time, connection closed or not open).
   */
  request(address: string, payload: unknown, options?: { timeout?: number; key?: string }): Promise<Reply>;
  /** Ends a subscription ("host|||Name") on the gateway. */
  unsubscribe(address: string, options?: { timeout?: number }): Promise<Reply>;
  /** Every message that arrives, parsed: returns whether it was a reply to a request on this channel. */
  receive(message: unknown): boolean;
  /** The connection closed: everything waiting is rejected, and what was learnt about the gateway forgotten. */
  close(message?: string): void;
}

export type ConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "offline";

/** What a Connection opens: a WebSocket, or anything with its handlers, readyState, send and close. */
export interface SocketLike {
  readyState: number;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: any) => void) | null;
  onclose: ((ev: any) => void) | null;
  onerror: ((ev: any) => void) | null;
  onmessage: ((ev: { data: any }) => void) | null;
}

export interface ConnectionOptions {
  /** Where to connect: asked on every connect. */
  url(): string;
  /** Run before every connect (a fresh token for `url`); when it fails, the connect fails. */
  credential?: (() => void | Promise<void>) | null;
  /** Opens the socket (default: the runtime's WebSocket). */
  socket?(url: string): SocketLike;
  /** sha-256 hex of a text (default: Web Crypto). */
  digest?(text: string): string | Promise<string>;
  keepAliveTimeout?: number;
  /** Opened again after a drop until disconnect(); subscriptions made again, then `resumed`. */
  reconnect?: boolean | { backoff?: number[] };
  lateReplyGrace?: number;
}

/** A connection to a web interface in any runtime: no Muffin, no PostOffice, no page. */
export class Connection {
  constructor(options: ConnectionOptions);
  readonly state: ConnectionState;
  readonly connected: boolean;
  /** state, connect, close, error, resumed, agent-error, incoming-msg, incoming-response, incoming-event; "*": all, as (type, payload). */
  on(type: "*", fn: (type: string, payload: any) => void): () => void;
  on(type: string, fn: (payload: any) => void): () => void;
  connect(): Promise<{ state: number; msg: string }>;
  disconnect(): void;
  send(text: string): void;
  request(address: string, message: unknown, options?: { timeout?: number; key?: string }): Promise<Reply>;
  /** Follow "host|||Name": each event to `onEvent`, once per `key`; made again after a reconnect. */
  subscribe(address: string, onEvent: (message: Reply) => void, options?: { key?: string; timeout?: number; requestKey?: string }): Promise<true>;
  /** With `key`, that route only (the gateway told when it was the last); without, every route. */
  unsubscribe(address: string, options?: { key?: string; timeout?: number }): Promise<Reply | { statusCode: 200; kept: true }>;
}
