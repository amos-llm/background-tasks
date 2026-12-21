import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { isActiveTask } from "../shared/managed";
import { ManagedTaskStore } from "../server/managed";
import { TaskCompletionNotifier } from "../server/notifications";
import { registerTaskTools } from "../server/tools";

function startMcpClient(scriptPath: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [scriptPath], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, (message: any) => void>();
  let nextId = 1;
  lines.on("line", line => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    const resolve = pending.get(message.id);
    if (resolve) { pending.delete(message.id); resolve(message); }
  });
  return {
    request(method: string, params: Record<string, unknown> = {}) {
      const id = nextId++;
      return new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, 5000);
        pending.set(id, message => { clearTimeout(timer); resolve(message); });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method: string, params: Record<string, unknown> = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    async close() {
      child.stdin.end();
      lines.close();
      await new Promise<void>(resolve => {
        if (child.exitCode !== null) resolve();
        else child.once("close", () => resolve());
      });
    },
  };
}

test("Antigravity stdio MCP bridge exposes tools, executes tasks, isolates agents, and installs plugin manifest", async t => {
  const root = await mkdtemp(join(tmpdir(), "bg-agy-bridge-"));
  const agyPluginDir = join(root, "gemini-plugins", "paseo-background-tasks");
  const agyMcpConfigPath = join(root, "gemini-mcp.json");
  const workdir = join(root, "work");
  const store = new ManagedTaskStore({ root: join(root, "state") });
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const snapshots = new Map<string, any>([
    [agentId, { provider: "antigravity", cwd: workdir, status: "running", activeTurn: null, pendingPermissions: [], archivedAt: null, title: "Agy Test" }],
    [otherAgentId, { provider: "antigravity", cwd: workdir, status: "running", activeTurn: null, pendingPermissions: [], archivedAt: null, title: "Other Agy" }],
  ]);
  const sent: { agentId: string; text: string }[] = [];
  const paseo = {
    agents: {
      ref(id: string) {
        return {
          refresh: async () => {},
          current: () => snapshots.get(id) ?? null,
          async send(text: string) { sent.push({ agentId: id, text }); },
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];
  const notifier = new TaskCompletionNotifier(store);
  const hooks = new Map<string, any>();
  const unregister = registerTaskTools(
    { addHook(name: string, handler: any) { hooks.set(name, handler); return () => { hooks.delete(name); }; } } as unknown as PluginServerContext,
    store, notifier, { agyPluginDir, agyMcpConfigPath, autoInstallAgyPlugin: true },
  );
  await writeFile(join(root, "keep"), "ok");
  await (await import("node:fs/promises")).mkdir(workdir, { recursive: true });
  t.after(async () => {
    await unregister();
    for (const id of [agentId, otherAgentId]) {
      for (const task of await store.list(id)) {
        if (isActiveTask(task)) await store.stop(id, task.id);
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  const opened = await hooks.get("agent.open.before")({
    request: { agentId, provider: "antigravity", cwd: workdir, workspaceId: "ws-1", title: "Agy Test", purpose: "interactive", env: { BASE: "1" }, tools: [] },
  }, { paseo });
  assert.equal(opened.env.BASE, "1");
  assert.equal(opened.env.PASEO_BACKGROUND_TASKS_SOCKET, join(store.root, "mcp.sock"));
  assert.match(opened.env.PASEO_BACKGROUND_TASKS_TOKEN, /^[a-f0-9]{64}$/);
  assert.equal((await stat(join(store.root, "mcp.sock"))).mode & 0o777, 0o600);
  assert.equal((await stat(join(store.root, "bridge-secret"))).mode & 0o777, 0o600);

  // Plugin manifest installed for Antigravity CLI discovery.
  const pluginManifest = JSON.parse(await readFile(join(agyPluginDir, "plugin.json"), "utf8"));
  assert.equal(pluginManifest.name, "paseo-background-tasks");
  const mcpConfig = JSON.parse(await readFile(join(agyPluginDir, "mcp_config.json"), "utf8"));
  assert.equal(mcpConfig.mcpServers["paseo-background-tasks"].command, process.execPath);
  const stdioScript = mcpConfig.mcpServers["paseo-background-tasks"].args[0];
  assert.equal(stdioScript, join(store.root, "mcp-stdio.cjs"));

  // Standalone agy (outside Paseo) sees zero tools and no errors.
  const standalone = startMcpClient(stdioScript, {
    PASEO_BACKGROUND_TASKS_SOCKET: "", PASEO_BACKGROUND_TASKS_TOKEN: "", PASEO_AGENT_ID: "",
  });
  t.after(() => standalone.close());
  assert.deepEqual((await standalone.request("server/discover")).result, {});
  const initStandalone = await standalone.request("initialize", { protocolVersion: "2025-11-25" });
  assert.equal(initStandalone.result.protocolVersion, "2025-11-25");
  standalone.notify("notifications/initialized");
  assert.deepEqual((await standalone.request("tools/list")).result.tools, []);
  const standaloneCall = await standalone.request("tools/call", { name: "task_start", arguments: { command: "true", timeoutSeconds: 60 } });
  assert.equal(standaloneCall.result.isError, true);

  // Authenticated Antigravity session inside Paseo executes all 3 tools.
  const client = startMcpClient(stdioScript, {
    PASEO_BACKGROUND_TASKS_SOCKET: opened.env.PASEO_BACKGROUND_TASKS_SOCKET,
    PASEO_BACKGROUND_TASKS_TOKEN: opened.env.PASEO_BACKGROUND_TASKS_TOKEN,
    PASEO_AGENT_ID: agentId,
  });
  t.after(() => client.close());
  await client.request("initialize", { protocolVersion: "2025-11-25" });
  client.notify("notifications/initialized");
  const listed = await client.request("tools/list");
  assert.deepEqual(listed.result.tools.map((tool: any) => tool.name), ["task_start", "task_stop", "task_list"]);
  const startSchema = listed.result.tools.find((tool: any) => tool.name === "task_start").inputSchema;
  assert.deepEqual(startSchema.required, ["command", "timeoutSeconds"]);

  // Missing timeoutSeconds is rejected cleanly as MCP isError without creating a task.
  const missingTimeout = await client.request("tools/call", { name: "task_start", arguments: { command: "true" } });
  assert.equal(missingTimeout.result.isError, true);

  // Output-filtering command is rejected cleanly as MCP isError without creating a task.
  const rejected = await client.request("tools/call", { name: "task_start", arguments: { command: "npm test | tail -20", timeoutSeconds: 60 } });
  assert.equal(rejected.result.isError, true);
  assert.match(rejected.result.content[0].text, /logPath/);

  // Real task_start -> task_list(taskId) -> direct logPath read -> task_list -> completion notification.
  const started = await client.request("tools/call", {
    name: "task_start",
    arguments: { command: "printf 'agy-line-1\\nagy-line-2\\n'; sleep 0.2", timeoutSeconds: 60, label: "Agy 演示", instruction: "继续检查。" },
  });
  assert.notEqual(started.result.isError, true);
  const parsedText = JSON.parse(started.result.content[0].text);
  assert.equal(parsedText.task.provider, "antigravity");
  assert.equal(parsedText.task.id, started.result.structuredContent.task.id);
  assert.ok(parsedText.task.logPath.endsWith("/output.log"));
  const taskId = parsedText.task.id;

  // Wait for completion and verify task_list(taskId), direct logPath content, task_list, and completion notification.
  let status;
  for (let attempt = 0; attempt < 100; attempt++) {
    status = (await client.request("tools/call", { name: "task_list", arguments: { taskId } })).result.structuredContent.task;
    if (!isActiveTask(status)) break;
    await delay(25);
  }
  assert.equal(status.state, "completed");
  assert.equal(await (await import("node:fs/promises")).readFile(status.logPath, "utf8"), "agy-line-1\nagy-line-2\n");
  const taskList = (await client.request("tools/call", { name: "task_list", arguments: {} })).result.structuredContent;
  assert.equal(taskList.total, 1);
  assert.equal(taskList.tasks[0].id, taskId);
  assert.equal(taskList.tasks[0].logPath, status.logPath);

  // Verify task_stop cancels and stops a running task, and deleteLogs removes records/logs.
  const longRunning = (await client.request("tools/call", { name: "task_start", arguments: { command: "sleep 60", timeoutSeconds: 60 } })).result.structuredContent.task;
  const stopped = (await client.request("tools/call", { name: "task_stop", arguments: { taskId: longRunning.id } })).result.structuredContent;
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.deleted, false);
  const deleted = (await client.request("tools/call", { name: "task_stop", arguments: { taskId: longRunning.id, deleteLogs: true } })).result.structuredContent;
  assert.equal(deleted.deleted, true);
  const afterDelete = (await client.request("tools/call", { name: "task_list", arguments: {} })).result.structuredContent;
  assert.equal(afterDelete.total, 1);

  // Verify completion notification wakes idle Antigravity agent for the first task only.
  snapshots.get(agentId).status = "idle";
  await notifier.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].agentId, agentId);
  assert.ok(sent[0].text.includes(taskId));
  assert.ok(!sent[0].text.includes(longRunning.id));

  // Verify token forging and cross-agent isolation fail.
  const forged = startMcpClient(stdioScript, {
    PASEO_BACKGROUND_TASKS_SOCKET: opened.env.PASEO_BACKGROUND_TASKS_SOCKET,
    PASEO_BACKGROUND_TASKS_TOKEN: opened.env.PASEO_BACKGROUND_TASKS_TOKEN,
    PASEO_AGENT_ID: otherAgentId,
  });
  t.after(() => forged.close());
  await forged.request("initialize");
  const forgedList = await forged.request("tools/list");
  assert.ok(forgedList.error);
  const forgedCall = await forged.request("tools/call", { name: "task_list", arguments: {} });
  assert.equal(forgedCall.result.isError, true);
});

test("Antigravity bridge skips plugin auto-install when manual mcp_config.json already configures mcp-stdio.cjs", async t => {
  const root = await mkdtemp(join(tmpdir(), "bg-agy-manual-"));
  const agyPluginDir = join(root, "gemini-plugins", "paseo-background-tasks");
  const agyMcpConfigPath = join(root, "mcp_config.json");
  const stateDir = join(root, "state");
  await writeFile(agyMcpConfigPath, JSON.stringify({
    mcpServers: { custom: { command: process.execPath, args: [join(stateDir, "mcp-stdio.cjs")] } },
  }));
  const store = new ManagedTaskStore({ root: stateDir });
  const hooks = new Map<string, any>();
  const unregister = registerTaskTools(
    { addHook(name: string, handler: any) { hooks.set(name, handler); return () => { hooks.delete(name); }; } } as unknown as PluginServerContext,
    store, undefined, { agyPluginDir, agyMcpConfigPath, autoInstallAgyPlugin: true },
  );
  t.after(async () => { await unregister(); await rm(root, { recursive: true, force: true }); });
  await hooks.get("agent.open.before")({
    request: { agentId: randomUUID(), provider: "antigravity", cwd: root, workspaceId: null, title: null, purpose: "interactive", env: {}, tools: [] },
  });
  await assert.rejects(stat(join(agyPluginDir, "plugin.json")), { code: "ENOENT" });
});

test("Antigravity bridge close() during start() does not deadlock and cleans up socket", async t => {
  const root = await mkdtemp(join(tmpdir(), "bg-agy-close-race-"));
  const { AntigravityMcpBridge } = await import("../server/mcp-bridge");
  const bridge = new AntigravityMcpBridge({ root, tools: [], autoInstallAgyPlugin: false });
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });
  const startPromise = bridge.start();
  const closePromise = bridge.close();
  await Promise.race([
    Promise.all([startPromise, closePromise]),
    delay(2000).then(() => assert.fail("bridge.close() deadlocked while start() was in flight")),
  ]);
  await assert.rejects(stat(bridge.socketPath), { code: "ENOENT" });
});

test("Antigravity bridge preserves multi-byte UTF-8 payloads across chunked socket writes", async t => {
  const root = await mkdtemp(join(tmpdir(), "bg-agy-utf8-"));
  const workdir = join(root, "work");
  await (await import("node:fs/promises")).mkdir(workdir, { recursive: true });
  const store = new ManagedTaskStore({ root: join(root, "state") });
  const agentId = randomUUID();
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => {},
        current: () => ({ provider: "antigravity", cwd: workdir, status: "running", activeTurn: null, pendingPermissions: [], archivedAt: null }),
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];
  const hooks = new Map<string, any>();
  const unregister = registerTaskTools(
    { addHook(name: string, handler: any) { hooks.set(name, handler); return () => { hooks.delete(name); }; } } as unknown as PluginServerContext,
    store, undefined, { autoInstallAgyPlugin: false },
  );
  t.after(async () => { await unregister(); await rm(root, { recursive: true, force: true }); });
  const opened = await hooks.get("agent.open.before")({
    request: { agentId, provider: "antigravity", cwd: workdir, workspaceId: "ws-1", title: "UTF8", purpose: "interactive", env: {}, tools: [] },
  }, { paseo });
  const client = startMcpClient(join(store.root, "mcp-stdio.cjs"), {
    PASEO_BACKGROUND_TASKS_SOCKET: opened.env.PASEO_BACKGROUND_TASKS_SOCKET,
    PASEO_BACKGROUND_TASKS_TOKEN: opened.env.PASEO_BACKGROUND_TASKS_TOKEN,
    PASEO_AGENT_ID: agentId,
  });
  t.after(() => client.close());
  await client.request("initialize");
  const label = "中文任务";
  const instruction = "检查结果：".repeat(300);
  const started = await client.request("tools/call", {
    name: "task_start",
    arguments: { command: `node -e "console.log('你好世界'.repeat(3000))"`, timeoutSeconds: 60, label, instruction },
  });
  assert.notEqual(started.result.isError, true);
  const taskId = started.result.structuredContent.task.id;
  let inspected;
  for (let i = 0; i < 100; i++) {
    inspected = (await client.request("tools/call", { name: "task_list", arguments: { taskId } })).result.structuredContent.task;
    if (!isActiveTask(inspected)) break;
    await delay(25);
  }
  assert.equal(inspected.instruction, instruction);
  assert.equal(started.result.structuredContent.text, undefined);
  const rawLog = await (await import("node:fs/promises")).readFile(inspected.logPath, "utf8");
  assert.ok(rawLog.includes("你好世界"));
  assert.ok(!rawLog.includes("\uFFFD"));
});

test("Pi direct MCP extension registers exposure=direct only in Paseo sessions, injects guidance for legacy sessions, and executes tasks", async t => {
  const root = await mkdtemp(join(tmpdir(), "bg-pi-bridge-"));
  const piExtensionPath = join(root, "pi-extensions", "paseo-background-tasks.js");
  const workdir = join(root, "work");
  await (await import("node:fs/promises")).mkdir(workdir, { recursive: true });
  const store = new ManagedTaskStore({ root: join(root, "state") });
  const agentId = randomUUID();
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => {},
        current: () => ({ provider: "pi", cwd: workdir, status: "running", activeTurn: null, pendingPermissions: [], archivedAt: null, title: "Pi Test" }),
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];
  const hooks = new Map<string, any>();
  const unregister = registerTaskTools(
    { addHook(name: string, handler: any) { hooks.set(name, handler); return () => { hooks.delete(name); }; } } as unknown as PluginServerContext,
    store, undefined, { autoInstallAgyPlugin: false, piExtensionPath },
  );
  t.after(async () => {
    await unregister();
    for (const task of await store.list(agentId)) {
      if (isActiveTask(task)) await store.stop(agentId, task.id);
    }
    await rm(root, { recursive: true, force: true });
  });

  const opened = await hooks.get("agent.open.before")({
    request: { agentId, provider: "pi", cwd: workdir, workspaceId: "ws-1", title: "Pi Test", purpose: "interactive", env: { BASE: "1" }, tools: [] },
  }, { paseo });
  assert.equal(opened.env.BASE, "1");
  assert.equal(opened.env.PASEO_BACKGROUND_TASKS_SOCKET, join(store.root, "mcp.sock"));
  assert.match(opened.env.PASEO_BACKGROUND_TASKS_TOKEN, /^[a-f0-9]{64}$/);
  assert.equal(opened.env.PASEO_BACKGROUND_TASKS_AGENT_ID, agentId);
  assert.equal((await stat(piExtensionPath)).mode & 0o777, 0o600);

  const extMod = await import(`${pathToFileURL(piExtensionPath).href}?t=${Date.now()}`);
  assert.equal(typeof extMod.default, "function");

  // Standalone Pi (outside Paseo): silent, registers nothing.
  const prevEnv = {
    socket: process.env.PASEO_BACKGROUND_TASKS_SOCKET,
    token: process.env.PASEO_BACKGROUND_TASKS_TOKEN,
    agentId: process.env.PASEO_AGENT_ID,
    btAgentId: process.env.PASEO_BACKGROUND_TASKS_AGENT_ID,
  };
  t.after(() => {
    if (prevEnv.socket === undefined) delete process.env.PASEO_BACKGROUND_TASKS_SOCKET; else process.env.PASEO_BACKGROUND_TASKS_SOCKET = prevEnv.socket;
    if (prevEnv.token === undefined) delete process.env.PASEO_BACKGROUND_TASKS_TOKEN; else process.env.PASEO_BACKGROUND_TASKS_TOKEN = prevEnv.token;
    if (prevEnv.agentId === undefined) delete process.env.PASEO_AGENT_ID; else process.env.PASEO_AGENT_ID = prevEnv.agentId;
    if (prevEnv.btAgentId === undefined) delete process.env.PASEO_BACKGROUND_TASKS_AGENT_ID; else process.env.PASEO_BACKGROUND_TASKS_AGENT_ID = prevEnv.btAgentId;
  });

  delete process.env.PASEO_BACKGROUND_TASKS_SOCKET;
  delete process.env.PASEO_BACKGROUND_TASKS_TOKEN;
  delete process.env.PASEO_AGENT_ID;
  delete process.env.PASEO_BACKGROUND_TASKS_AGENT_ID;
  const standaloneRegistered: any[] = [];
  const standaloneHooks: any[] = [];
  extMod.default({
    registerMcpServer: (...args: any[]) => standaloneRegistered.push(args),
    on: (...args: any[]) => standaloneHooks.push(args),
  });
  assert.equal(standaloneRegistered.length, 0);
  assert.equal(standaloneHooks.length, 0);

  // Paseo Pi session: registers direct MCP server and before_agent_start guidance hook.
  process.env.PASEO_BACKGROUND_TASKS_SOCKET = opened.env.PASEO_BACKGROUND_TASKS_SOCKET;
  process.env.PASEO_BACKGROUND_TASKS_TOKEN = opened.env.PASEO_BACKGROUND_TASKS_TOKEN;
  process.env.PASEO_BACKGROUND_TASKS_AGENT_ID = opened.env.PASEO_BACKGROUND_TASKS_AGENT_ID;
  const registered: any[] = [];
  const piHooks = new Map<string, any>();
  extMod.default({
    registerMcpServer: (name: string, config: any) => registered.push({ name, config }),
    on: (event: string, handler: any) => piHooks.set(event, handler),
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, "paseo-background-tasks");
  assert.equal(registered[0].config.exposure, "direct");
  assert.equal(registered[0].config.command, process.execPath);
  assert.deepEqual(registered[0].config.args, [join(store.root, "mcp-stdio.cjs")]);
  assert.equal(registered[0].config.env.PASEO_BACKGROUND_TASKS_SOCKET, "${PASEO_BACKGROUND_TASKS_SOCKET}");
  assert.equal(registered[0].config.env.PASEO_BACKGROUND_TASKS_TOKEN, "${PASEO_BACKGROUND_TASKS_TOKEN}");
  assert.equal(registered[0].config.env.PASEO_BACKGROUND_TASKS_AGENT_ID, "${PASEO_BACKGROUND_TASKS_AGENT_ID}");

  const beforeStart = piHooks.get("before_agent_start");
  assert.equal(typeof beforeStart, "function");
  const patched = beforeStart({ systemPrompt: "Base prompt." });
  assert.ok(patched.systemPrompt.startsWith("Base prompt.\n\n[Paseo background-tasks]"));
  assert.equal(beforeStart({ systemPrompt: patched.systemPrompt }), undefined);

  // End-to-end stdio MCP using PASEO_BACKGROUND_TASKS_AGENT_ID without PASEO_AGENT_ID.
  const client = startMcpClient(join(store.root, "mcp-stdio.cjs"), {
    PASEO_BACKGROUND_TASKS_SOCKET: opened.env.PASEO_BACKGROUND_TASKS_SOCKET,
    PASEO_BACKGROUND_TASKS_TOKEN: opened.env.PASEO_BACKGROUND_TASKS_TOKEN,
    PASEO_AGENT_ID: "",
    PASEO_BACKGROUND_TASKS_AGENT_ID: agentId,
  });
  t.after(() => client.close());
  const init = await client.request("initialize", { protocolVersion: "2025-11-25" });
  assert.match(init.result.instructions, /task_start/);
  const listed = await client.request("tools/list");
  assert.deepEqual(listed.result.tools.map((tool: any) => tool.name), ["task_start", "task_stop", "task_list"]);
  const started = await client.request("tools/call", {
    name: "task_start",
    arguments: { command: "printf 'pi-direct-ok\\n'", timeoutSeconds: 60, label: "Pi Direct" },
  });
  assert.notEqual(started.result.isError, true);
  assert.equal(started.result.structuredContent.task.provider, "pi");
});
