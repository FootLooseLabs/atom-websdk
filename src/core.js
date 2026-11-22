/**
 * @muffin/atom-websdk/core — the web interface's request protocol and connection, runtime-neutral (no DOM, no Muffin): for Node
 * clients (MCP servers, CLIs) and any runtime with a socket of its own. The browser SDK is built on the same.
 */
export { RequestChannel } from "./request_channel.js";
export { Connection } from "./connection.js";
