import { randomUUID } from "node:crypto";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isActiveTask, isSupportedProvider, taskIdSchema, taskLogsInput, taskStartInput } from "../shared/managed";
import { ManagedTaskStore } from "./managed";
import { AntigravityMcpBridge, type McpBridgeOptions } from "./mcp-bridge";
import { TaskCompletionNotifier } from "./notifications";

const taskGuidanceMarker = "[Paseo background-tasks]";
const completionGuidanceMarker = "[Paseo task completion notifications]";
const completionGuidance = `${completionGuidanceMarker}
task_start defaults to notifyOnExit=true and automatically resumes this agent when idle with the task state, exit code, exit signal, and saved instruction. Do not sleep or poll task_logs waiting for completion; continue independent work or end the turn. Use task_logs only when you need output or details (or when notifyOnExit=false).`;
const taskGuidance = `${taskGuidanceMarker}
IMPORTANT: ALWAYS use task_start (direct tool mcp__paseo-background-tasks__task_start or task_start on the paseo / paseo-background-tasks MCP server; discover it if lazy-loaded) instead of bash/run_command/exec_command for servers, watchers, builds, tests, typechecks, installs, background jobs, or any command needing full user-visible logs — even when waiting in the foreground.
Call task_start with { command, timeoutSeconds, label?, instruction?, cwd? }. Use the normal shell only for short inspection, search, Git, or edit commands. Pass the original foreground command and explicit timeoutSeconds without &, nohup, redirection, or output-filtering pipes (| tail, | grep, etc.); filter only your view via task_logs. Commands run on the Linux daemon host outside the provider shell sandbox.
${completionGuidance}`;

export type RegisterTaskToolsOptions = Partial<Omit<McpBridgeOptions, "root" | "tools">> & {
  enableAntigravityBridge?: boolean;
};

export function registerTaskTools(
  server: PluginServerContext,
  store: ManagedTaskStore,
  notifier = new TaskCompletionNotifier(store),
  options: RegisterTaskToolsOptions = {},
) {
  // open.before can attach tools, but SDK 0.15.4 cannot change the session prompt
  // there. Add durable guidance at creation so it is present before the first turn
  // and survives resume. Children may inherit it, so avoid appending it twice.
  const removeGuidance = server.addHook("agent.create.before", async ({ request }) => {
    if (process.platform !== "linux" || !isSupportedProvider(request.config.provider) || request.config.internal) return;
    const prompt = request.config.systemPrompt ?? "";
    if (prompt.includes(taskGuidanceMarker) && prompt.includes(completionGuidanceMarker)) return;
    const guidance = prompt.includes(taskGuidanceMarker) ? completionGuidance : taskGuidance;
    return {
      ...request,
      config: { ...request.config, systemPrompt: prompt ? `${prompt}\n\n${guidance}` : guidance },
    };
  });
  const activeTurns = new Map<string, string>();
  const tools = [
    defineAgentTool({
      name: "task_start",
      description: "REQUIRED for servers, watchers, builds, tests, typechecks, installs, background jobs, or commands needing full user-visible logs (even for foreground waits). Returns immediately with a task ID, state, and latest 20 lines. If running with notifyOnExit=true, wait for the completion notification instead of polling task_logs; set instruction for what to do next and label for a short name. Pass the original foreground command and explicit timeoutSeconds without &, nohup, redirection, or output-filtering pipes (grep/rg/head/tail/sed/awk are rejected before execution; filter only your view via task_logs). Runs on the Linux daemon host outside the provider shell sandbox; logs are retained for 7 days by default.",
      input: taskStartInput,
      async execute(input, { agent, signal, paseo }) {
        if (signal.aborted) throw new Error("工具调用已取消");
        const release = notifier.hold(agent.id);
        notifier.connect(paseo);
        try {
          const task = await store.start(agent, input, activeTurns.get(agent.id) ?? null);
          // A cancellation hook can run before a queued start has created its
          // record. Check the tool signal again while delivery is still held.
          if (signal.aborted) await store.settleNotification(agent.id, task.id, "cancelled");
          const page = await store.tail(agent.id, task.id);
          if (!isActiveTask(page.task) && page.task.notificationStatus === "pending") {
            await store.settleNotification(agent.id, task.id, "delivered");
            page.task.notificationStatus = (await store.get(agent.id, task.id)).notificationStatus;
          }
          const text = !isActiveTask(page.task) ? "Task already finished; its result is included below. No additional completion wake is needed."
            : page.task.notificationStatus === "pending" ? "Running in the background. Completion will automatically resume this agent when idle with the state, exit code, exit signal and saved instruction. Continue other work or finish this turn; do not poll task_logs waiting for completion."
              : "Running in the background with automatic completion delivery disabled. Check task_logs before dependent work.";
          // Some MCP clients use only text when it is supplied, ignoring the
          // structured payload. Keep guidance and task facts in one SDK-rendered result.
          return { structuredContent: { ...page, message: text } };
        } finally { release(); }
      },
    }),
    defineAgentTool({
      name: "task_logs", description: "Read a managed task's current status (state, timestamps, exit code, saved instruction, notification status) and the tail of its saved log. Optional literal filter affects only this response, never the full saved log. Searches one bounded 64 KiB page; use the returned before cursor to read/search older pages. Do not call merely to poll a running task with notifyOnExit=true.",
      input: taskLogsInput,
      async execute(input, { agent }) { return { structuredContent: await store.tail(agent.id, input.taskId, input) }; },
    }),
    defineAgentTool({
      name: "task_stop", description: "Cancel pending completion notification and stop the task (SIGTERM, then SIGKILL after 3 seconds if needed). Logs remain available unless deleteLogs=true.",
      input: z.object({
        taskId: taskIdSchema,
        deleteLogs: z.boolean().default(false).describe("When true, also delete the task record and saved logs from disk after stopping."),
      }),
      async execute({ taskId, deleteLogs }, { agent }) {
        if (deleteLogs) return { structuredContent: await store.deleteTask(agent.id, taskId) };
        return { structuredContent: { stopped: await store.stop(agent.id, taskId), deleted: false } };
      },
    }),
    defineAgentTool({
      name: "task_list", description: "List this agent's managed background tasks, including completed tasks whose logs are retained. Output is paginated and does not include log contents.",
      input: z.object({ offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(20) }),
      async execute({ offset, limit }, { agent }) {
        const tasks = await store.list(agent.id);
        return { structuredContent: { tasks: tasks.slice(offset, offset + limit), total: tasks.length } };
      },
    }),
  ];
  const bridge = options.enableAntigravityBridge !== false && process.platform === "linux"
    ? new AntigravityMcpBridge({
        root: store.root,
        tools,
        guidance: {
          taskMarker: taskGuidanceMarker,
          completionMarker: completionGuidanceMarker,
          taskGuidance,
          completionGuidance,
        },
        ...options,
      })
    : undefined;
  const removeTools = server.addHook("agent.open.before", async ({ request }, context) => {
    if (process.platform !== "linux" || !isSupportedProvider(request.provider) || request.purpose === "history") return;
    if (context?.paseo) {
      notifier.connect(context.paseo);
      bridge?.connect(context.paseo);
    }
    let env = request.env;
    if ((request.provider === "antigravity" || request.provider === "pi") && bridge) {
      const bridgeEnv = await bridge.prepareSession({
        id: request.agentId, provider: request.provider, cwd: request.cwd,
        workspaceId: request.workspaceId ?? null, title: request.title ?? null,
      }, context?.paseo);
      env = { ...request.env, ...bridgeEnv };
    }
    return { ...request, env, tools: [...request.tools, ...tools] };
  });
  const removeTurnBefore = server.addHook("agent.turn.before", async ({ agent, turnId }) => {
    if (process.platform !== "linux" || !isSupportedProvider(agent.provider)) return;
    activeTurns.set(agent.id, turnId ?? randomUUID());
  });
  const removeTurn = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    if (process.platform !== "linux" || !isSupportedProvider(agent.provider)) return;
    const currentTurn = turnId ?? activeTurns.get(agent.id) ?? null;
    activeTurns.delete(agent.id);
    if (outcome.kind === "canceled" && currentTurn) {
      await store.cancelNotifications(agent.id, { turnId: currentTurn });
    }
    notifier.connect(paseo);
    notifier.wake();
    bridge?.connect(paseo);
  });
  const removeArchive = server.addHook("agent.archive.after", async ({ agent }) => {
    activeTurns.delete(agent.id);
    await store.cancelNotifications(agent.id);
    await store.stopAll(agent.id);
  });
  const dispose = async () => {
    removeTools(); removeGuidance(); removeTurnBefore(); removeTurn(); removeArchive();
    activeTurns.clear();
    await Promise.all([notifier.dispose(), bridge?.close()]);
  };
  return Object.assign(dispose, {
    connect(paseo: Parameters<TaskCompletionNotifier["connect"]>[0]) {
      notifier.connect(paseo);
      if (paseo) bridge?.connect(paseo);
    },
    bridge,
  });
}
