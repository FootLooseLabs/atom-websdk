import WEB_MESSAGE_LEXICON from "./lexicon.js";
import { Service } from "./service.js";
import { Connection, digestOf } from "./connection.js";
import { applyDOMExtensions, applyGlobalUtilities } from "./dom_extensions.js";

const API_LEXICON = { ...WEB_MESSAGE_LEXICON };

const CONFIGS = {
    sandbox_local: {
        hostName:           "localhost:8877",
        path:               "wsapi",
        channelInstanceSig: 12,
        api_protocol:       "ws://"
    },
    sandbox: {
        hostName:           "wsapi.footloose.io/",
        path:               "wsapi",
        channelInstanceSig: 12,
        api_protocol:       "wss://"
    }
};

class WebRequestSdk {

    constructor(options = {}, lazyload = true) {
        if (!window.Muffin) throw new Error("Muffin.WebRequestSdk: window.Muffin not found — load element first");
        // the Muffin it was made in, kept: a page may load another SDK later, which replaces window.Muffin — this
        // connection's sockets and events stay on its own PostOffice
        this._muffin = window.Muffin;

        this.eventInterface = this._muffin.PostOffice.getOrCreateInterface("WebRequestSdk");
        this.LEXICON        = API_LEXICON;
        this.label          = options.name     || "sandbox_ws";
        this.clientId       = options.client_id || "";
        // the credential after `?auth=`: a value, or a function asked on every connect (a reconnect too) for it now
        this._tokenSource   = typeof options.token === "function" ? options.token : null;
        this.token          = this._tokenSource ? "" : (options.token || "");
        this.keepAliveTimeout = options.keepAliveTimeout || 60000;

        if (options.label) {
            this.config = CONFIGS[options.label];
            if (!this.config) throw new Error(`Muffin.WebRequestSdk: unknown config label "${options.label}"`);
        } else if (options.config) {
            this.config = options.config;
        } else {
            throw new Error("Muffin.WebRequestSdk: provide either config label or custom config object");
        }

        // the connection itself (connection.js): this class is it with PostOffice's delivery on top
        this._connection = null;     // its socket as a PostOffice socket
        this._link = new Connection({
            url: () => `${this.config.api_protocol}${this.config.hostName}/${this.config.path}/${this.clientId}?auth=${this.token}`,
            credential: this._tokenSource ? async () => { this.token = await this._tokenSource(); } : null,
            socket: (url) => {
                this._connection = this._muffin.PostOffice.addSocket(WebSocket, this.label, url);
                this._connection.autoRetryOnClose = false;
                return this._connection.socket;
            },
            keepAliveTimeout: this.keepAliveTimeout,
            reconnect: options.reconnect || false,
        });
        // everything on it, told on this SDK's interface
        this._link.on("*", (type, payload) => this.eventInterface.dispatchMessage(type, payload));
    }

    // read by apps on earlier versions of this SDK, and kept
    get _socketState() { return this._link.status; }
    set _socketState(status) { this._link.status = status; }
    get _connecting() { return this._link.connecting; }
    _generateToken(message, algo) { return digestOf(message, algo); }
    get _channel() { return this._link.channel; }

    // ─── State ─────────────────────────────────────

    /**
     * Where the connection is: "idle" (not opened, or closed on purpose), "connecting" (being opened the first time),
     * "connected", and with `reconnect` "reconnecting" (it closed; being opened again) or "offline" (waiting for the
     * device to be online). Each change is dispatched as `state`.
     */
    get state() { return this._link.state; }

    /** Whether it is open now. */
    get connected() { return this._link.connected; }

    // ─── Connection ────────────────────────────────

    /**
     * Open the connection. Calls made while it is being opened share that one attempt: one socket, never two. Called
     * when open, it opens a fresh one (as it always has).
     */
    connect() { return this._link.connect(); }

    disconnect() {
        this._link.disconnect();
        this._connection = null;
    }

    // ─── Send ─────────────────────────────────────────────────────────────────

    communicate(lexemeLabel, msg) {
        const inflection = this._inflect(lexemeLabel, msg);
        if (!inflection) return;
        if (!this._link.connected) {
            console.error("Muffin.WebRequestSdk: socket not connected");
            return;
        }
        this._link.send(inflection);
    }

    _inflect(lexemeLabel, msg) {
        if (!lexemeLabel || msg == null) { console.error("Muffin.WebRequestSdk: invalid request"); return; }
        const lexeme = this.LEXICON[lexemeLabel];
        if (!lexeme) { console.error(`Muffin.WebRequestSdk: unknown lexeme "${lexemeLabel}"`); return; }
        try {
            const inflection = lexeme.inflect(msg === "random" ? {} : msg);
            return inflection?.stringify();
        } catch(e) {
            console.error(`Muffin.WebRequestSdk: inflection failed for "${lexemeLabel}" —`, e);
        }
    }

    // ─── Request / subscribe ──────────────────────────────────────────────────
    // Every request goes through the channel (request_channel.js): it carries a ref, and its reply is matched by it —
    // any number in flight to one interface, each answered with its own reply.

    /**
     * Ask an interface: `interfaceAddr` "host:::Service" with a request message, or "host|||Name" to subscribe.
     * Resolves with the reply ({ op, result, statusCode, … }); rejects with the reply when it carries an error, or
     * with { message } (no reply in time, connection closed or not open).
     * options: MAX_RESPONSE_TIME (ms, default 5000; also how long the gateway waits for the service).
     */
    async webrequest(interfaceAddr, requestMsg, options = {}) {
        if (!interfaceAddr) return Promise.reject({ error: "No interface provided" });
        return this._link.request(interfaceAddr, requestMsg, {
            timeout: options.MAX_RESPONSE_TIME ?? 5000,
            key: options.opLabel
        });
    }

    /**
     * `request(interfaceAddr, requestMsg, options)` — the same as webrequest.
     * Deprecated form, kept working: `request(lexemeLabel, frame, opLabel?, options?)` — a lexicon frame
     * ({ interface, request } or { subscribe }); without opLabel it is only sent (communicate), as it always was.
     */
    async request(target, msg, third, fourth) {
        if (typeof target === "string" && (target.includes(":::") || target.includes("|||"))) {
            return this.webrequest(target, msg, third ?? {});
        }
        if (!this.LEXICON[target] || msg == null || typeof msg !== "object") {
            return Promise.reject({ error: `request: "${target}" is neither an interface address nor a lexeme` });
        }
        if (!third) {
            this.communicate(target, msg);
            return { message: "Message sent. No opLabel provided." };
        }
        return this.webrequest(msg.interface || msg.subscribe, msg.request ?? null, { ...(fourth ?? {}), opLabel: third });
    }

    /**
     * Subscribe to "host|||Name": its events are dispatched on the PostOffice socket `localSocketName` (default
     * "global") as `targetMsgLabel` (default the event's op). Subscribing again with the same socket and label adds
     * nothing: each event is delivered once per route.
     */
    async websubscribe(interfaceAddr, localSocketName = "global", targetMsgLabel, options = {}) {
        const deliver = (msg) => {
            const { sockets } = this._muffin.PostOffice;
            (sockets[localSocketName] || sockets.global).dispatchMessage(targetMsgLabel || msg.op, msg);
        };
        return this._link.subscribe(interfaceAddr, deliver, {
            key: `${localSocketName}\u0000${targetMsgLabel ?? ""}`,
            timeout: options.MAX_RESPONSE_TIME ?? 5000,
            requestKey: options.opLabel
        });
    }

    /**
     * End a subscription. With `socketName` and `label` (as websubscribe was given them), only that route ends; the
     * gateway is told when it was the last — until then the others go on. Without them, every route. Resolves with
     * the gateway's acknowledgement, or `{ statusCode: 200, kept: true }` when other routes keep it.
     */
    async webunsubscribe(interfaceAddr, options = {}) {
        const route = options.socketName !== undefined || options.label !== undefined;
        return this._link.unsubscribe(interfaceAddr, {
            ...(route && { key: `${options.socketName ?? "global"}\u0000${options.label ?? ""}` }),
            timeout: options.MAX_RESPONSE_TIME ?? 5000
        });
    }

    // ─── Introspection ────────────────────────────────────────────────────────

    getSerializableIntro() {
        return Object.keys(this.LEXICON).map(key => ({
            label:    key,
            fullName: this.LEXICON[key].name,
            schema:   this.LEXICON[key].schema.request || {}
        }));
    }

    getIntro() { return this.LEXICON; }
}

// ─── Bootstrap ───────────────────────────────────────────────────────────────

function applyAtomWebSDK(Muffin) {
    if (!Muffin) throw new Error("atom-websdk: window.Muffin not found — load element first");

    Muffin.WebRequestSdk = WebRequestSdk;
    Muffin.Service       = Service;

    applyDOMExtensions(Muffin);
    applyGlobalUtilities();
}

// Auto-apply when loaded as a browser script (window.Muffin already set by element)
if (typeof window !== "undefined" && window.Muffin) {
    applyAtomWebSDK(window.Muffin);
}

export { WebRequestSdk, Service, applyAtomWebSDK };
export default WebRequestSdk;
