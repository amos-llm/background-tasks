// A self-contained CommonJS stdio MCP server written into the state directory.
// No dependency on the plugin bundle or node_modules: survives reload/update and
// stays silent (exposing zero tools) when Antigravity runs outside Paseo.
export const mcpStdioSource = String.raw`
"use strict";
const net = require("node:net");
const readline = require("node:readline");
const { StringDecoder } = require("node:string_decoder");

const socketPath = process.env.PASEO_BACKGROUND_TASKS_SOCKET || "";
const token = process.env.PASEO_BACKGROUND_TASKS_TOKEN || "";
const agentId = process.env.PASEO_AGENT_ID || process.env.PASEO_BACKGROUND_TASKS_AGENT_ID || "";
const active = Boolean(socketPath && token && agentId);
const inflight = new Map();

function writeMessage(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}
function respond(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}
function fail(id, code, message) {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function callBridgeOnce(payload, requestId) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    if (requestId !== undefined) inflight.set(requestId, socket);
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (requestId !== undefined && inflight.get(requestId) === socket) inflight.delete(requestId);
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    socket.on("connect", () => {
      socket.write(JSON.stringify(payload) + "\n");
    });
    socket.on("data", chunk => {
      buffer += decoder.write(chunk);
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      try { finish(null, JSON.parse(buffer.slice(0, newline))); }
      catch (error) { finish(error); }
    });
    socket.on("error", error => finish(error));
    socket.on("close", () => {
      if (!settled) finish(new Error("Background task bridge closed before responding"));
    });
  });
}
async function callBridge(payload, requestId) {
  let lastError;
  for (let attempt = 0; attempt < 10; attempt++) {
    try { return await callBridgeOnce(payload, requestId); }
    catch (error) {
      lastError = error;
      if (!error || (error.code !== "ENOENT" && error.code !== "ECONNREFUSED")) throw error;
      await delay(100);
    }
  }
  throw lastError || new Error("Background task bridge unavailable");
}
async function handle(message) {
  if (!message || typeof message !== "object") return;
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === "notifications/cancelled" && params && params.requestId !== undefined) {
      const socket = inflight.get(params.requestId);
      if (socket) { inflight.delete(params.requestId); socket.destroy(); }
    }
    return;
  }
  try {
    if (method === "server/discover" || method === "ping") {
      respond(id, {});
      return;
    }
    if (method === "initialize") {
      respond(id, {
        protocolVersion: (params && params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "paseo-background-tasks", version: "0.2.2" },
        ...(active ? {
          instructions: "Use task_start (with command and explicit timeoutSeconds) instead of bash/run_command for servers, watchers, builds, tests, typechecks, installs, background jobs, or commands needing full user-visible logs. Never pipe output through grep/rg/head/tail/sed/awk; read or search the returned logPath directly on demand (read-only). task_start defaults to notifyOnExit=true and automatically wakes you in a new turn when idle — NEVER run sleep or poll task_list/logPath to wait; end your turn immediately so the completion notification can arrive.",
        } : {}),
      });
      return;
    }
    if (method === "resources/list") { respond(id, { resources: [] }); return; }
    if (method === "prompts/list") { respond(id, { prompts: [] }); return; }
    if (method === "tools/list") {
      if (!active) { respond(id, { tools: [] }); return; }
      const reply = await callBridge({ type: "list", agentId, token }, id);
      if (!reply.ok) { fail(id, -32000, reply.error || "Failed to list tools"); return; }
      respond(id, { tools: reply.tools || [] });
      return;
    }
    if (method === "tools/call") {
      if (!active) {
        respond(id, { isError: true, content: [{ type: "text", text: "Paseo background-tasks bridge is not active in this session." }] });
        return;
      }
      const name = params && typeof params.name === "string" ? params.name : "";
      const args = params && params.arguments && typeof params.arguments === "object" ? params.arguments : {};
      const reply = await callBridge({ type: "call", agentId, token, name, arguments: args }, id);
      if (!reply.ok) {
        respond(id, { isError: true, content: [{ type: "text", text: String(reply.error || "Tool call failed") }] });
        return;
      }
      const payload = reply.structuredContent;
      respond(id, {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      });
      return;
    }
    fail(id, -32601, "Method not found: " + String(method));
  } catch (error) {
    if (method === "tools/call") {
      respond(id, { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] });
    } else {
      fail(id, -32000, error instanceof Error ? error.message : String(error));
    }
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try { message = JSON.parse(trimmed); }
  catch (error) { fail(null, -32700, "Parse error: " + String(error)); return; }
  void handle(message);
});
lines.on("close", () => {
  for (const socket of inflight.values()) socket.destroy();
  inflight.clear();
});
`;
