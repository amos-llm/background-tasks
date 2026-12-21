import { createHash } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { isActiveTask, isSupportedProvider } from "../shared/managed";
import { ManagedTaskStore } from "./managed";

type Paseo = PluginHandlerContext["paseo"];
const FALLBACK_POLL_MS = 30_000;

export class TaskCompletionNotifier {
  private paseo?: Paseo;
  private timer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  private unwatch?: () => void;
  private watching = false;
  private disposed = false;
  private readonly held = new Map<string, number>();
  private readonly retries = new Map<string, { attempts: number; after: number }>();

  constructor(private readonly store: ManagedTaskStore, private readonly onError: (error: unknown) => void = error => console.error("Background task notification failed", error)) {}

  connect(paseo: Paseo | undefined) {
    if (this.disposed || !paseo) return;
    this.paseo = paseo;
    if (!this.watching) {
      this.watching = true;
      void this.store.watchEvents(() => this.wake()).then(stop => {
        if (this.disposed) stop();
        else this.unwatch = stop;
      }).catch(this.onError);
    }
    this.schedule(25);
  }

  wake() {
    if (this.disposed || !this.paseo) return;
    if (this.flushing) {
      this.schedule(50);
      return;
    }
    void this.flush().finally(() => this.schedule(this.nextDelay()));
  }

  // Do not wake an owner before its task_start tool has returned its initial result.
  hold(agentId: string) {
    this.held.set(agentId, (this.held.get(agentId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.held.get(agentId) ?? 1) - 1;
      if (count) this.held.set(agentId, count); else this.held.delete(agentId);
    };
  }

  private nextDelay() {
    const now = Date.now();
    let delay = FALLBACK_POLL_MS;
    for (const retry of this.retries.values()) {
      delay = Math.min(delay, Math.max(50, retry.after - now));
    }
    return delay;
  }

  private schedule(delay: number) {
    if (this.disposed || !this.paseo) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().finally(() => this.schedule(this.nextDelay()));
    }, delay);
    this.timer.unref();
  }

  flush(): Promise<void> {
    if (this.disposed || !this.paseo) return Promise.resolve();
    if (this.flushing) return this.flushing;
    this.flushing = this.deliver(this.paseo).catch(this.onError).finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  private async deliver(paseo: Paseo) {
    const groups = new Map<string, Awaited<ReturnType<ManagedTaskStore["pendingCompletions"]>>>();
    for (const completion of await this.store.pendingCompletions()) {
      const group = groups.get(completion.agentId) ?? [];
      group.push(completion); groups.set(completion.agentId, group);
    }
    for (const [agentId, completions] of groups) {
      if (this.disposed) return;
      if (this.held.has(agentId) || (this.retries.get(agentId)?.after ?? 0) > Date.now()) continue;
      try {
        const agent = paseo.agents.ref(agentId);
        await agent.refresh();
        const current = agent.current();
        if (current?.archivedAt) {
          await this.store.cancelNotifications(agentId);
          await this.store.stopAll(agentId);
          this.retries.delete(agentId);
          continue;
        }
        if (!current) {
          const attempts = Math.min((this.retries.get(agentId)?.attempts ?? 0) + 1, 6);
          this.retries.set(agentId, { attempts, after: Date.now() + Math.min(60000, 1000 * 2 ** (attempts - 1)) });
          continue;
        }
        if (!isSupportedProvider(current.provider) || current.status !== "idle" || current.activeTurn || current.pendingPermissions?.length) continue;
        const events: { eventId: string; taskId: string }[] = [];
        for (const { task } of completions) {
          const current = await this.store.get(agentId, task.id);
          if (current.notificationStatus !== "pending" || isActiveTask(current)) continue;
          events.push({ eventId: `task-completed:${task.id}`, taskId: task.id });
          if (events.length === 8) break;
        }
        if (!events.length || this.disposed || this.held.has(agentId)) continue;
        // Refresh again after reading logs. The non-interrupting mode also guards
        // the race where a user starts a turn just after this snapshot.
        await agent.refresh();
        const latest = agent.current();
        if (!latest || latest.archivedAt || latest.status !== "idle" || latest.activeTurn || latest.pendingPermissions?.length || this.disposed) continue;
        const ready: { eventId: string; taskId: string; task: Awaited<ReturnType<ManagedTaskStore["get"]>> }[] = [];
        for (const event of events) {
          const task = await this.store.get(agentId, event.taskId);
          if (task.notificationStatus !== "pending" || isActiveTask(task)) continue;
          const candidate = [...ready, { ...event, task }];
          if (ready.length && Buffer.byteLength(completionMessage(candidate.map(item => item.task))) > 32768) break;
          ready.push({ ...event, task });
        }
        if (!ready.length || this.disposed) continue;
        const messageId = `background-tasks:${createHash("sha256").update(ready.map(event => event.eventId).join("\n")).digest("hex")}`;
        await agent.send(completionMessage(ready.map(event => event.task)), { messageId, activeTurnBehavior: "steer" });
        for (const event of ready) {
          await this.store.settleNotification(agentId, event.taskId, "delivered").catch(this.onError);
        }
        this.retries.delete(agentId);
      } catch (error) {
        const attempts = Math.min((this.retries.get(agentId)?.attempts ?? 0) + 1, 6);
        this.retries.set(agentId, { attempts, after: Date.now() + Math.min(60000, 1000 * 2 ** (attempts - 1)) });
        this.onError(error);
      }
    }
  }

  async dispose() {
    this.disposed = true;
    clearTimeout(this.timer); this.timer = undefined;
    this.unwatch?.(); this.unwatch = undefined;
    await this.flushing;
  }
}

function completionMessage(tasks: Awaited<ReturnType<ManagedTaskStore["get"]>>[]) {
  const results = tasks.map(({ id, label, state, exitCode, exitSignal, instruction, logPath }) => ({ taskId: id, label: label ?? null, state, exitCode, exitSignal, instruction: instruction ?? null, logPath }));
  return `后台任务已完成：${tasks.map(task => task.id).join(", ")}。请根据以下结果和后续指令继续；需要查看或检索输出时请直接只读访问对应的 logPath。\n${JSON.stringify({ results })}`;
}
