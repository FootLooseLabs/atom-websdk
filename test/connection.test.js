// Connection in Node, with no window, no Muffin and no PostOffice, over a fake socket and gateway.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Connection } from "../src/core.js";

const SUB = "@svc/a|||Changes", A = "@svc/a:::AService";
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
console.error = () => {};

class FakeSocket {
  constructor(url, gateway) { this.url = url; this.readyState = 0; this.sent = []; this.gateway = gateway; }
  open() { this.readyState = 1; this.onopen?.({}); }
  send(t) { this.sent.push(t); if (t !== "ping") this.gateway?.(this, JSON.parse(t)); }
  close() { this.readyState = 3; this.onclose?.({}); }
  drop() { this.readyState = 3; this.onclose?.({}); }
  say(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
}
const answers = (s, f) => queueMicrotask(() => s.say({ op: f.interface ?? f.subscribe ?? f.unsubscribe, ref: f.ref, token: f.token, result: "ok", statusCode: 200 }));
function setup(o = {}) {
  const sockets = [], events = [];
  const c = new Connection({ url: () => "ws://gw/x", socket: (u) => { const s = new FakeSocket(u, o.gateway ?? answers); sockets.push(s); return s; }, ...o });
  c.on("*", (t) => events.push(t));
  return { c, sockets, events };
}
async function opened(o) { const x = setup(o); const p = x.c.connect(); await tick(); x.sockets[0].open(); await p; return x; }

test("runs with no page and no Muffin", () => { assert.equal(typeof globalThis.window, "undefined"); assert.equal(setup().c.state, "idle"); });

test("opens once however many ask; state and events in order", async () => {
  const { c, sockets, events } = setup();
  const a = c.connect(), b = c.connect();
  await tick(); assert.equal(sockets.length, 1); sockets[0].open();
  await Promise.all([a, b]);
  assert.equal(c.state, "connected"); assert.equal(c.connected, true);
  assert.deepEqual(events, ["state", "state", "connect"]);
  c.disconnect();
});

test("the credential is asked on every connect and goes in the address", async () => {
  let n = 0, token = ""; const urls = [];
  const c = new Connection({ url: () => `ws://gw?auth=${token}`, credential: async () => { token = `t${++n}`; }, socket: (u) => { urls.push(u); const s = new FakeSocket(u); queueMicrotask(() => s.open()); return s; } });
  await c.connect(); c.disconnect(); await c.connect(); c.disconnect();
  assert.deepEqual(urls, ["ws://gw?auth=t1", "ws://gw?auth=t2"]);
});

test("a credential that fails fails the connect, with no socket", async () => {
  const { c, sockets } = setup({ credential: async () => { throw new Error("no"); } });
  await assert.rejects(c.connect(), (e) => e.msg === "No credential to connect with: no");
  assert.equal(sockets.length, 0); assert.equal(c.state, "idle");
});

test("a request gets its own reply; closing rejects what waits", async () => {
  const { c, sockets } = await opened();
  assert.equal((await c.request(A, { subject: "x" }, { timeout: 500 })).result, "ok");
  sockets[0].gateway = null;
  const waiting = c.request(A, {}, { timeout: 5000 }); await tick();
  sockets[0].drop();
  await assert.rejects(waiting); assert.equal(c.state, "idle");
});

test("each route hears an event once; only the last unsubscribe tells the gateway", async () => {
  const { c, sockets } = await opened(); const a = [], b = [];
  await c.subscribe(SUB, (m) => a.push(m), { key: "a" });
  await c.subscribe(SUB, (m) => b.push(m), { key: "b" });
  await c.subscribe(SUB, (m) => a.push(m), { key: "a" });
  sockets[0].say({ op: `EVENT:::${SUB}`, result: 1 });
  assert.equal(a.length, 1); assert.equal(b.length, 1);
  const before = sockets[0].sent.length;
  assert.equal((await c.unsubscribe(SUB, { key: "a" })).kept, true);
  assert.equal(sockets[0].sent.length, before);
  await c.unsubscribe(SUB, { key: "b" });
  assert.equal(sockets[0].sent.length, before + 1);
  c.disconnect();
});

test("kept open: reopened after a drop, subscriptions made again, then resumed", async () => {
  const { c, sockets, events } = await opened({ reconnect: { backoff: [5] } }); const heard = [];
  await c.subscribe(SUB, (m) => heard.push(m), { key: "k" });
  sockets[0].drop(); assert.equal(c.state, "reconnecting");
  await tick(15); assert.equal(sockets.length, 2);
  sockets[1].open(); await tick(5);
  assert.ok(events.includes("resumed"));
  assert.ok(sockets[1].sent.some((t) => t !== "ping" && JSON.parse(t).subscribe === SUB || t.includes(SUB)));
  sockets[1].say({ op: `EVENT:::${SUB}`, result: 2 });
  assert.equal(heard.length, 1);
  c.disconnect();
});

test("a socket that was replaced speaks for nothing", async () => {
  const { c, sockets } = await opened(); const old = sockets[0];
  const p = c.connect(); await tick(); sockets[1].open(); await p;
  old.drop(); assert.equal(c.state, "connected");
  let heard = 0; c.on("incoming-msg", () => heard++); old.say({ op: "x" }); assert.equal(heard, 0);
  c.disconnect();
});

test("disconnect tells no close, and it is not reopened", async () => {
  const { c, sockets, events } = await opened({ reconnect: { backoff: [1] } });
  c.disconnect(); await tick(10);
  assert.equal(sockets.length, 1); assert.ok(!events.includes("close")); assert.equal(c.state, "idle");
});
