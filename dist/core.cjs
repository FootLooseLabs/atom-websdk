/*!
 * @muffin/atom-websdk/core v3.7.0
 * Footloose Labs — 2026
 */
'use strict';

/**
 * RequestChannel — how a request over the web interface is matched to its reply. Runtime-neutral: no DOM, no window,
 * no Muffin, no socket of its own. The browser SDK (WebRequestSdk) and Node clients (`@muffin/atom-websdk/core`) each
 * give it a way to send a text frame and feed it every parsed message that arrives; it does the rest.
 *
 * The protocol (docs/api/web-request-sdk.md, "Requests and replies"):
 * - every request carries `ref`, unique on this channel; a gateway that speaks it copies `ref` into the reply, so each
 *   reply settles exactly the request it answers — any number in flight at once, to any interface, in any order;
 * - a reply names its interface in `op` and carries `token` (sha-256 of the interface address), as before;
 * - a gateway that does not echo `ref` (an older one) is matched by `op` alone, which cannot tell two requests to one
 *   interface apart: until a reply shows `ref` echoed, requests to one interface go one at a time, and one that timed
 *   out keeps its turn until its late reply arrives (or `lateReplyGrace` passes), so a late reply is never taken by
 *   the next request. Learnt per connection: `close()` forgets it.
 *
 * A request settles once: with the reply (resolved; rejected when its `error` is truthy), on its timeout, on
 * the channel closing, or when it cannot be sent. Rejections keep the SDK's shapes: the reply itself, or { message }.
 */

const RECEPTIVE = ":::";
const EXPRESSIVE = "|||";
const EVENT_PREFIX = "EVENT:::";

/** What a reply is the reply to: an interface address, or `null` for anything that is not a reply (events, pongs). */
function replyKeyOf(msg) {
    if (!msg || typeof msg !== "object") return null;
    const op = msg.op;
    if (typeof op !== "string" || op.startsWith(EVENT_PREFIX)) return null;
    return op;
}

class RequestChannel {
    /**
     * @param {object} o
     * @param {(text: string) => void} o.send — sends one frame; throws when the connection is not open
     * @param {(text: string) => (string | Promise<string>)} o.digest — sha-256 hex of a text (the request's token)
     * @param {number} [o.lateReplyGrace=10000] — how long a timed-out request keeps its turn on a gateway without `ref`
     */
    constructor({ send, digest, lateReplyGrace = 10000 } = {}) {
        if (typeof send !== "function" || typeof digest !== "function") {
            throw new Error("RequestChannel needs send(text) and digest(text)");
        }
        this._send = send;
        this._digest = digest;
        this._lateReplyGrace = lateReplyGrace;
        this._seq = 0;
        this._byRef = new Map();      // ref → entry: every request sent and not yet settled (and late-reply holders)
        this._turns = new Map();      // interface → { current: entry | null, waiting: entry[] } — without `ref` only
        this._echoes = null;          // does the gateway echo `ref`? null: not known yet on this connection
    }

    /** True once a reply on this connection carried `ref`: requests then run side by side. */
    get echoesRef() { return this._echoes === true; }

    /** How many requests are waiting for a reply (sent, or waiting their turn). */
    get pending() {
        let n = 0;
        for (const e of this._byRef.values()) if (!e.settled) n += 1;
        for (const t of this._turns.values()) n += t.waiting.length;
        return n;
    }

    /**
     * Ask an interface. `address` with ":::" is a request (`payload` is its request message); with "|||" a
     * subscription. Resolves with the reply; rejects with the reply when it carries an error, or with { message }.
     * @param {string} address
     * @param {object|null} payload
     * @param {{ timeout?: number, key?: string }} [o] — timeout in ms (default 5000; also sent as the request's ttl);
     *   key: the `op` its reply names, when that is not the address (matching without `ref` only)
     */
    request(address, payload, { timeout = 5000, key } = {}) {
        if (typeof address !== "string" || (!address.includes(RECEPTIVE) && !address.includes(EXPRESSIVE))) {
            return Promise.reject({ error: `Invalid interface "${address}"` });
        }
        return this._enqueue(address.includes(RECEPTIVE) ? "request" : "subscribe", address, payload, timeout, key);
    }

    /**
     * End a subscription ("|||" address) on the gateway: its events stop coming. Resolves with the acknowledgement;
     * rejects with it when the gateway has no such subscription, or with { message }.
     */
    unsubscribe(address, { timeout = 5000 } = {}) {
        if (typeof address !== "string" || !address.includes(EXPRESSIVE)) {
            return Promise.reject({ error: `Invalid subscription "${address}"` });
        }
        return this._enqueue("unsubscribe", address, null, timeout);
    }

    _enqueue(kind, address, payload, timeout, key) {
        return new Promise((resolve, reject) => {
            const entry = {
                ref: String(++this._seq),
                kind,
                key: key || address,
                address,
                payload,
                timeout,
                resolve,
                reject,
                timer: null,
                graceTimer: null,
                settled: false,
            };
            if (this._echoes === true) this._dispatch(entry);
            else this._takeTurn(entry);
        });
    }

    /**
     * A message that arrived on the connection, parsed. Settles the request it is the reply to, if any.
     * @returns {boolean} whether it was a reply to a request on this channel
     */
    receive(msg) {
        const key = replyKeyOf(msg);
        if (key === null) return false;

        if (msg.ref !== undefined && msg.ref !== null) {
            if (this._echoes !== true) this._learnEchoes();
            const entry = this._byRef.get(String(msg.ref));
            if (!entry) return false; // its request timed out or the connection it was sent on closed: dropped
            this._settleWithReply(entry, msg);
            return true;
        }

        // a gateway that does not echo `ref`: the reply is the one in flight to that interface
        const turn = this._turns.get(key);
        const entry = turn?.current;
        if (!entry) return false;
        if (this._echoes === null) this._echoes = false;
        this._settleWithReply(entry, msg);
        return true;
    }

    /** The connection closed (or is being replaced): everything waiting is rejected, and what was learnt forgotten. */
    close(message = "The connection closed before a reply arrived") {
        const waiting = [...this._byRef.values()];
        for (const t of this._turns.values()) waiting.push(...t.waiting);
        this._byRef.clear();
        this._turns.clear();
        this._echoes = null;
        for (const entry of waiting) {
            clearTimeout(entry.graceTimer);
            this._finish(entry, () => entry.reject({ message }));
        }
    }

    // ─── Internals ────────────────────────────────────────────────────────────

    async _dispatch(entry) {
        this._byRef.set(entry.ref, entry);
        let frame;
        try {
            const token = await this._digest(entry.address);
            if (entry.settled) return; // closed while the token was made
            frame = entry.kind === "request"
                ? { interface: entry.address, request: entry.payload, token, ttl: entry.timeout, ref: entry.ref }
                : { [entry.kind]: entry.address, token, ref: entry.ref };
            this._send(JSON.stringify(frame));
        } catch (e) {
            if (!entry.settled) this._finish(entry, () => entry.reject({ message: "Socket not connected" }));
            this._release(entry);
            return;
        }
        entry.timer = setTimeout(() => this._timeOut(entry), entry.timeout);
    }

    _takeTurn(entry) {
        let turn = this._turns.get(entry.key);
        if (!turn) this._turns.set(entry.key, (turn = { current: null, waiting: [] }));
        if (turn.current) { turn.waiting.push(entry); return; }
        turn.current = entry;
        this._dispatch(entry);
    }

    _settleWithReply(entry, msg) {
        // an error is a truthy `error`: a subscription's acknowledgement carries `error: false`
        const failed = Boolean(msg.error);
        if (!entry.settled) this._finish(entry, () => (failed ? entry.reject(msg) : entry.resolve(msg)));
        this._release(entry);
    }

    _timeOut(entry) {
        if (entry.settled) return;
        this._finish(entry, () => entry.reject({ message: `No response in ${entry.timeout / 1000}s` }));
        if (this._echoes === true) { this._release(entry); return; }
        // without `ref`, its reply may still come and would be taken as the next one's: it keeps its turn a while
        entry.graceTimer = setTimeout(() => this._release(entry), this._lateReplyGrace);
    }

    /** Settles an entry once, and stops its timer. */
    _finish(entry, settle) {
        if (entry.settled) return;
        entry.settled = true;
        clearTimeout(entry.timer);
        settle();
    }

    /** An entry is done with: off the channel, and the next one to its interface goes. */
    _release(entry) {
        clearTimeout(entry.timer);
        clearTimeout(entry.graceTimer);
        if (this._byRef.get(entry.ref) === entry) this._byRef.delete(entry.ref);
        const turn = this._turns.get(entry.key);
        if (!turn || turn.current !== entry) return;
        turn.current = null;
        const next = turn.waiting.shift();
        if (next) { turn.current = next; this._dispatch(next); }
        else this._turns.delete(entry.key);
    }

    /** The gateway echoes `ref`: turns are no longer needed — whatever waits for one goes now. */
    _learnEchoes() {
        this._echoes = true;
        const turns = [...this._turns.values()];
        this._turns.clear();
        for (const turn of turns) {
            // one that timed out and holds its turn for a late reply: its late reply carries `ref` and is dropped
            if (turn.current?.settled) this._release(turn.current);
            for (const next of turn.waiting) this._dispatch(next);
        }
    }
}

/**
 * Keeping a connection open — Connection's `reconnect` option (and so WebRequestSdk's). Once connect() has been called, the connection is
 * opened again whenever it closes, until disconnect(): at once when the page is shown again or the device is back
 * online, else after a growing wait (`backoff`, in ms; the last repeats). While the device is offline it waits for it
 * to be online, and a socket the network took away is closed at once (no close comes over a network that is not
 * there). Each time it is open again its subscriptions are made again at the gateway, then `resumed` is dispatched —
 * for whatever waited on events to read what it missed.
 *
 * Browser only for the page and network signals (window, document, navigator); without them it still reopens after
 * each wait.
 */

const BACKOFF = [1000, 2000, 4000, 8000, 16000, 30000];

class KeepOpen {
    constructor(connection, { backoff = BACKOFF } = {}) {
        if (!Array.isArray(backoff) || !backoff.length) throw new Error("Muffin.WebRequestSdk: reconnect.backoff must be a list of waits (ms)");
        this._connection = connection;
        this._backoff = backoff;
        this._kept = false;
        this._attempts = 0;
        this._timer = null;
        this._watching = false;
        this.everOpened = false;
    }

    /** connect() was called: kept open from now on. */
    start() {
        this._kept = true;
        this._watch();
    }

    /** disconnect(): not opened again until connect(). */
    stop() {
        this._kept = false;
        this._clear();
    }

    get kept() { return this._kept; }

    /** Open: the waits start over; when it was open before, its subscriptions are made again and `resumed` is said. */
    async opened() {
        this._attempts = 0;
        this._clear();
        const again = this.everOpened;
        this.everOpened = true;
        if (!again) return;
        await this._connection.subscribeAgain();
        this._connection.emit("resumed");
    }

    /** Closed, or an attempt failed: while kept, opened again — once online — after the next wait. */
    lost() {
        if (!this._kept) return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
            this._connection.setState("offline");   // the "online" event opens it again
            return;
        }
        this._connection.setState("reconnecting");
        if (this._timer) return;
        const wait = this._backoff[Math.min(this._attempts, this._backoff.length - 1)];
        this._attempts += 1;
        this._timer = setTimeout(() => { this._timer = null; this.now(); }, wait);
    }

    /** Open it again now, when kept and not open nor opening (a failure: lost() again, the next wait). */
    now() {
        const connection = this._connection;
        if (!this._kept || connection.connected || connection.connecting) return;
        this._clear();
        connection.connect().catch(() => this.lost());
    }

    _clear() {
        if (this._timer) clearTimeout(this._timer);
        this._timer = null;
    }

    _watch() {
        if (this._watching || typeof window === "undefined") return;
        this._watching = true;
        window.addEventListener("online", () => this.now());
        window.addEventListener("offline", () => {
            if (!this._kept) return;
            const socket = this._connection.socket;
            if (socket && socket.readyState <= 1) socket.close();   // CONNECTING or OPEN: its close says the rest
            else this._connection.setState("offline");
        });
        if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") this.now(); });
        }
    }
}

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

const OPEN = 1, CONNECTING = 0;

async function digestOf(text, algo = "SHA-256") {
    const buf = await crypto.subtle.digest(algo, new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

class Connection {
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

exports.Connection = Connection;
exports.RequestChannel = RequestChannel;
