import type { PluginServerContext, PluginHandlerContext } from "@getpaseo/plugin/server";
import { isSupportedProvider, listManagedTasks, readTaskLog, stopManagedTask } from "./shared/managed";
import { ManagedTaskStore } from "./server/managed";
import { registerTaskTools } from "./server/tools";
import { TaskCompletionNotifier } from "./server/notifications";

export default function contribute(server: PluginServerContext) {
  const managed = new ManagedTaskStore();
  const notifier = new TaskCompletionNotifier(managed);
  const removeTools = registerTaskTools(server, managed, notifier);
  void removeTools.bridge?.resumeIfConfigured().catch(error => console.error("Background task Antigravity MCP bridge startup failed", error));
  async function checkAgent(agentId: string, paseo: PluginHandlerContext["paseo"]) {
    if (process.platform !== "linux") throw new Error("受管后台任务需要 Linux 主机");
    removeTools.connect(paseo);
    const agent = paseo.agents.ref(agentId);
    await agent.refresh();
    if (!agent.current() || !isSupportedProvider(agent.current()!.provider)) throw new Error("会话不可用");
  }
  server.handle(listManagedTasks, async ({ agentId }, { paseo }) => {
    if (process.platform !== "linux") return { tasks: [], supported: false, retentionDays: managed.retentionDays };
    await checkAgent(agentId, paseo);
    return { tasks: await managed.list(agentId), supported: true, retentionDays: managed.retentionDays };
  });
  server.handle(readTaskLog, async ({ agentId, taskId, ...options }, { paseo }) => {
    await checkAgent(agentId, paseo);
    return managed.readLog(agentId, taskId, options);
  });
  server.handle(stopManagedTask, async ({ agentId, taskId }, { paseo }) => {
    await checkAgent(agentId, paseo);
    return { stopped: await managed.stop(agentId, taskId) };
  });
  const cleanupTimer = setInterval(() => { void managed.cleanup().catch(error => console.error("Background task cleanup failed", error)); }, 60_000);
  cleanupTimer.unref();
  return () => { const drained = removeTools(); clearInterval(cleanupTimer); return drained; };
}
