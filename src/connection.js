/**
 * Connection — a connection to a web interface, in any runtime: a socket opened with a credential, kept alive, its
 * requests matched to their replies (request_channel.js), its subscriptions, and, when asked, kept open
 * (keep_open.js). No Muffin, no PostOffice, no page: what it runs on is given, and what happens on it is told through
 * on(). The browser SDK (WebRequestSdk) is this with PostOffice's delivery on top.
 *
 *   const connection = new Connection({
 *     url:        () => string,                     where to connect, asked on every connect
 *     credential: async () => void,                 optional: run before each connect (a fresh token for url)
 *     socket:     (url) => WebSocket-like,          optional (default: the runtime's WebSocket)
 *     digest:     (text) => hex | Promise<hex>,     optional (default: sha-256)
 *     keepAliveTimeout: ms,                         optional (default 60000)
 *     reconnect:  true | { backoff: [ms…] },        optional: reopened after a drop until disconnect()
 *   });
 *
 * on(type, fn) → off. Types: state, connect, close, error, resumed, agent-error, incoming-msg, incoming-response,
 * incoming-event; "*" hears all of them as fn(type, payload).
 */
import { RequestChannel } from "./request_channel.js";
import { KeepOpen } from "./keep_open.js";

const OPEN = 1, CONNECTING = 0;

export async function digestOf(text, algo = "SHA-256") {
    const buf = await crypto.subtle.digest(algo, new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export class Connection {
    constructor({ url, credential = null, socket = (address) => new WebSocket(address), digest = digestOf, keepAliveTimeout = 60000, reconnect = false, lateReplyGrace } = {}) {
        if (typeof url !== "function") throw new Error("Connection: url must be a function returning the address");
        this._url = url;
        this._credential = credential;
        this._makeSocket = socket;
        this._keepAliveTimeout = keepAliveTimeout;
        this._listeners = new Map();
        this.socket = null;
        this.status = 0;         // 0=disconnected 1=connected 2=connecting
        this.connecting = null;  // the connection being opened, shared by every connect() meanwhile
        this._state = "idle";
        this._keepAliveTimer = null;
        // one channel across reconnects
        this.channel = new RequestChannel({
            send: (text) => {
                if (this.socket?.readyState !== OPEN) throw new Error("Socket not connected");
                this.socket.send(text);
            },
            digest,
            ...(lateReplyGrace !== undefined && { lateReplyGrace }),
        });
        this._routes = new Map();   // address → key → onEvent
        this.keepOpen = reconnect ? new KeepOpen(this, reconnect === true ? {} : reconnect) : null;
    }

    // ─── What happens on it ───────────────────────────────────────────────────

    on(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, new Set());
        this._listeners.get(type).add(fn);
        return () => { this._listeners.get(type)?.delete(fn); };
    }

    emit(type, payload) {
        for (const fn of [...(this._listeners.get("*") ?? [])]) fn(type, payload);
        for (const fn of [...(this._listeners.get(type) ?? [])]) fn(payload);
    }

    // ─── State ────────────────────────────────────────────────────────────────

    /** "idle", "connecting", "connected", and with `reconnect` "reconnecting" or "offline". */
    get state() { return this._state; }

    get connected() { return this.status === 1; }

    setState(state) {
        if (state === this._state) return;
        this._state = state;
        this.emit("state", state);
    }

    _lost() {
        if (this.keepOpen?.kept) this.keepOpen.lost();
        else this.setState("idle");
    }

    // ─── Opening and closing ──────────────────────────────────────────────────

    /** Open it. Calls while it opens share that attempt; called when open, it opens a fresh one. */
    connect() {
        this.keepOpen?.start();
        if (!this.connecting) {
            this.connecting = this._open().finally(() => { this.connecting = null; });
        }
        return this.connecting;
    }

    async _open() {
        this.status = 2;
        if (this._state !== "reconnecting" && this._state !== "offline") this.setState("connecting");
        else this.setState("reconnecting");
        if (this._credential) {
            try {
                await this._credential();
            } catch (e) {
                this.status = 0;
                this._lost();
                throw { state: 0, msg: `No credential to connect with: ${e?.message ?? e}` };
            }
        }

        return new Promise((resolve, reject) => {
            const socket = this._makeSocket(this._url());
            this.socket = socket;
            // a socket's events speak for the connection only while it is the connection's socket; what waits on it
            // is answered on it or not at all
            const current = () => this.socket === socket;
            const ended = (type, error) => {
                this._stopKeepAlive();
                this.status = 0;
                this.channel.close();
                this.emit(type, error);
                this._lost();
            };

            socket.onerror = (ev) => {
                const msg = ev?.target?.readyState === 3 ? "Connection closed or could not be established" : "Connection failed";
                console.error("Muffin.Connection onerror:", ev, msg);
                reject({ state: 0, msg });
                if (current()) ended("error", new Error(msg));
            };

            socket.onopen = () => {
                if (!current()) { socket.close(1000, "Replaced"); return; }
                this._startKeepAlive();
                this.status = 1;
                this.setState("connected");
                this.emit("connect");
                resolve({ state: this.status, msg: "connection established" });
                this.keepOpen?.opened();
            };

            socket.onclose = (ev) => {
                const msg = "Connection closed by server or network lost";
                console.error("Muffin.Connection onclose:", ev, msg);
                reject({ state: 0, msg });   // closed before it opened (nothing when it had opened)
                if (current()) ended("close", new Error(msg));
            };

            socket.onmessage = (ev) => {
                if (ev.data === "pong" || !current()) return;
                let msg;
                try {
                    msg = JSON.parse(ev.data);
                } catch (e) {
                    this.emit("error", e);
                    return;
                }
                // the request it answers, if any — then whoever listens
                this.channel.receive(msg);
                try {
                    if (msg.error) {
                        this.emit("agent-error", msg);
                    } else {
                        this.emit("incoming-msg", msg);
                        if (msg.op?.includes("EVENT:::")) {
                            this.emit("incoming-event", msg);
                            this._deliver(msg);
                        } else {
                            this.emit("incoming-response", msg);
                        }
                    }
                } catch (e) {
                    this.emit("error", e);
                }
            };
        });
    }

    /** Closes it; what waits is rejected, and it is not opened again. */
    disconnect() {
        this.keepOpen?.stop();
        this.setState("idle");
        this._stopKeepAlive();
        this.status = 0;
        this.channel.close("The connection was closed");
        const socket = this.socket;
        if (socket) {
            // no close or error is told for a disconnect that was asked for
            socket.onclose = null;
            socket.onerror = null;
            if (socket.readyState === OPEN || socket.readyState === CONNECTING) socket.close(1000, "Client disconnect");
        }
        this.socket = null;
    }

    _startKeepAlive() {
        this._stopKeepAlive();
        this._keepAliveTimer = setInterval(() => { this.socket?.send("ping"); }, this._keepAliveTimeout);
        this._keepAliveTimer.unref?.();   // never what keeps a Node process alive
    }

    _stopKeepAlive() {
        if (this._keepAliveTimer) clearInterval(this._keepAliveTimer);
        this._keepAliveTimer = null;
    }

    // ─── Requests and subscriptions ───────────────────────────────────────────

    /** A text frame as it is, when open. */
    send(text) { this.socket.send(text); }

    /** "host:::Service" with a message, or "host|||Name" to subscribe. See RequestChannel.request. */
    request(address, message, options = {}) {
        return this.channel.request(address, message ?? null, options);
    }

    /** Follow "host|||Name": `onEvent(message)` for each event, once per `key`; made again after a reconnect. */
    async subscribe(address, onEvent, { key = "", timeout, requestKey } = {}) {
        await this.request(address, null, { ...(timeout !== undefined && { timeout }), ...(requestKey !== undefined && { key: requestKey }) });
        let routes = this._routes.get(address);
        if (!routes) this._routes.set(address, (routes = new Map()));
        routes.set(key, onEvent);
        return true;
    }

    /** With `key`, that route only (the gateway told when it was the last); without, every route. */
    async unsubscribe(address, { key, timeout = 5000 } = {}) {
        const routes = this._routes.get(address);
        if (routes && key !== undefined) {
            routes.delete(key);
            if (routes.size) return { statusCode: 200, kept: true };
        }
        this._routes.delete(address);
        return this.channel.unsubscribe(address, { timeout });
    }

    /** Open again: every subscription is made again at the gateway (a new socket starts with none). */
    async subscribeAgain() {
        for (const address of [...this._routes.keys()]) {
            try {
                await this.request(address, null, { timeout: 5000 });
            } catch (e) {
                this.emit("error", new Error(`Could not subscribe again to ${address}: ${e?.error ?? e?.message ?? e}`));
            }
        }
    }

    _deliver(msg) {
        const routes = this._routes.get(msg.op.slice("EVENT:::".length));
        if (!routes) return;
        for (const onEvent of [...routes.values()]) onEvent(msg);
    }
}
