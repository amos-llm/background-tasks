import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { link, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { isActiveTask, isSupportedProvider, managedTaskSchema, taskIdSchema, taskStartInput, type LogPage, type ManagedTask } from "../shared/managed";
import { readProcess, snapshot } from "./processes";
import { runnerSource } from "./runner";
import { assertUnfilteredTaskCommand } from "./command-policy";

const execFileAsync = promisify(execFile);

const recordSchema = managedTaskSchema.omit({ logBytes: true, notificationStatus: true }).extend({
  agentId: z.string(), runnerPid: z.number().nullable(), runnerStart: z.string().nullable(),
  start: z.string().nullable(), timeoutSeconds: z.number().optional(),
  stopReason: z.string().nullable(),
  turnId: z.string().nullable().optional(),
  cgroupPath: z.string().nullable().optional(),
  // Old records predate automatic notifications and must never wake an agent retroactively.
  notifyOnExit: z.boolean().default(false),
});
type Record = z.infer<typeof recordSchema>;
export interface TaskOwner { id: string; provider: string; cwd: string }
type StartOptions = z.input<typeof taskStartInput>;
export interface TaskCompletion { agentId: string; task: ManagedTask }
export interface StoreOptions {
  root?: string; retentionDays?: number; maxConcurrent?: number; disableCgroup?: boolean;
}
function configured(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function agentKey(agentId: string) { return createHash("sha256").update(agentId).digest("hex"); }
function publicTask(record: Record, logBytes: number): ManagedTask {
  return managedTaskSchema.parse({ ...record, logBytes });
}
function utf8End(buffer: Buffer) {
  if (!buffer.length) return 0;
  let last = buffer.length - 1;
  while (last >= 0 && (buffer[last] & 0xc0) === 0x80) last--;
  if (last < 0) return buffer.length;
  const byte = buffer[last];
  const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return buffer.length - last < needed ? last : buffer.length;
}
function systemdEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid === undefined) return base;
  const runtimeDir = base.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  return {
    ...base,
    XDG_RUNTIME_DIR: runtimeDir,
    DBUS_SESSION_BUS_ADDRESS: base.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDir}/bus`,
  };
}

export class ManagedTaskStore {
  readonly root: string;
  readonly retentionDays: number;
  private readonly maxConcurrent: number;
  private readonly disableCgroup: boolean;
  private queue: Promise<unknown> = Promise.resolve();
  private cleanedAt = 0;
  private readonly index = new Map<string, Map<string, Record>>();
  private indexed?: Promise<void>;
  private readonly settledNotifications = new Set<string>();
  private cgroupSupported?: Promise<boolean>;

  constructor(options: StoreOptions = {}) {
    this.root = resolve(options.root ?? process.env.BACKGROUND_TASKS_DATA_DIR ?? join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "background-tasks"));
    this.retentionDays = options.retentionDays ?? configured("BACKGROUND_TASKS_RETENTION_DAYS", 7);
    this.maxConcurrent = options.maxConcurrent ?? configured("BACKGROUND_TASKS_MAX_CONCURRENT", 8);
    this.disableCgroup = options.disableCgroup ?? process.env.BACKGROUND_TASKS_DISABLE_CGROUP === "1";
  }
  get eventsDir() { return join(this.root, "events"); }
  private directory(agentId: string, id: string) {
    taskIdSchema.parse(id);
    return join(this.root, agentKey(agentId), id);
  }
  private putIndex(record: Record) {
    let bucket = this.index.get(record.agentId);
    if (!bucket) { bucket = new Map(); this.index.set(record.agentId, bucket); }
    bucket.set(record.id, record);
  }
  private removeIndex(agentId: string, id: string) {
    const bucket = this.index.get(agentId);
    if (bucket) {
      bucket.delete(id);
      if (!bucket.size) this.index.delete(agentId);
    }
    this.settledNotifications.delete(`${agentId}:${id}`);
  }
  private async ensureIndexed(): Promise<void> {
    if (!this.indexed) {
      this.indexed = this.scanDisk().catch(error => {
        this.indexed = undefined;
        throw error;
      });
    }
    return this.indexed;
  }
  private async scanDisk(): Promise<void> {
    let agents: string[];
    try { agents = (await readdir(this.root)).filter(name => /^[a-f0-9]{64}$/.test(name)); }
    catch (error) { if (missing(error)) return; throw error; }
    for (const key of agents) {
      let ids: string[];
      try { ids = await readdir(join(this.root, key)); }
      catch (error) { if (missing(error)) continue; throw error; }
      for (const id of ids) {
        if (!taskIdSchema.safeParse(id).success) continue;
        try {
          const entry = recordSchema.parse(JSON.parse(await readFile(join(this.root, key, id, "task.json"), "utf8")));
          if (entry.id === id && agentKey(entry.agentId) === key) this.putIndex(entry);
        } catch (error) {
          if (!missing(error)) console.error(`Skipping corrupted background task metadata ${key}/${id}:`, error);
        }
      }
    }
  }
  private async persistRecord(record: Record) {
    const dir = this.directory(record.agentId, record.id);
    const temp = join(dir, `.task-${randomUUID()}.tmp`);
    await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    try { await rename(temp, join(dir, "task.json")); }
    catch (error) { await rm(temp, { force: true }); throw error; }
    this.putIndex(record);
  }
  private async record(agentId: string, id: string): Promise<Record> {
    try {
      const record = recordSchema.parse(JSON.parse(await readFile(join(this.directory(agentId, id), "task.json"), "utf8")));
      if (record.agentId !== agentId || record.id !== id) throw new Error("任务归属不匹配");
      this.putIndex(record);
      return record;
    } catch (error) {
      if (missing(error)) {
        this.removeIndex(agentId, id);
        throw new Error("任务不存在或日志已过保留期限");
      }
      throw error;
    }
  }
  private async entries(agentId?: string): Promise<Record[]> {
    await this.ensureIndexed();
    const buckets = agentId ? [this.index.get(agentId)].filter((b): b is Map<string, Record> => Boolean(b)) : [...this.index.values()];
    const records: Record[] = [];
    for (const bucket of buckets) {
      for (const cached of [...bucket.values()]) {
        if (isActiveTask(cached)) {
          try { records.push(await this.record(cached.agentId, cached.id)); }
          catch { /* Removed or unreadable. */ }
        } else {
          records.push(cached);
        }
      }
    }
    return records;
  }
  async watchEvents(onEvent: () => void): Promise<() => void> {
    await mkdir(this.eventsDir, { recursive: true, mode: 0o700 });
    let closed = false;
    const handleFile = async (filename: string) => {
      if (closed || !taskIdSchema.safeParse(filename).success) return;
      const eventPath = join(this.eventsDir, filename);
      try {
        const raw = await readFile(eventPath, "utf8");
        const parsed = JSON.parse(raw) as { agentId?: string; taskId?: string };
        await rm(eventPath, { force: true }).catch(() => {});
        if (parsed.agentId && parsed.taskId) {
          await this.record(parsed.agentId, parsed.taskId).catch(() => {});
        }
      } catch { /* Event already consumed or incomplete. */ }
      if (!closed) onEvent();
    };
    // Drain any events written before the watcher was attached.
    try {
      const existing = await readdir(this.eventsDir);
      for (const name of existing) void handleFile(name);
    } catch { /* Ignore missing dir. */ }
    let watcher: FSWatcher | undefined;
    try {
      watcher = watch(this.eventsDir, (_type, filename) => {
        if (typeof filename === "string") void handleFile(filename);
      });
      watcher.on("error", () => {});
    } catch { /* Fallback to periodic flush if fs.watch fails. */ }
    return () => {
      closed = true;
      watcher?.close();
    };
  }
  private async bytes(record: Record) {
    try { return (await stat(join(this.directory(record.agentId, record.id), "output.log"))).size; }
    catch (error) { if (missing(error)) return 0; throw error; }
  }
  private async view(record: Record): Promise<ManagedTask> {
    const result = publicTask(record, await this.bytes(record));
    result.notificationStatus = await this.notificationStatus(record);
    if (isActiveTask(result)) {
      const runner = record.runnerPid ? await readProcess(record.runnerPid) : null;
      const alive = runner && runner.start === record.runnerStart && runner.managedTaskId === record.id && runner.agentId === record.agentId && runner.state !== "Z" && runner.state !== "X";
      if (!alive && Date.now() - record.createdAt > 5000) {
        // The runner may have finalized the metadata between our read and its exit.
        const latest = await this.record(record.agentId, record.id);
        if (!isActiveTask(latest)) return this.view(latest);
        const terminal: Record = {
          ...latest,
          state: "unknown",
          endedAt: Date.now(),
          logTruncated: true,
          error: "任务 runner 已退出，日志采集可能中断，无法确认退出码；已保存日志仍可查看",
        };
        await this.persistRecord(terminal).catch(() => {});
        const terminalView = publicTask(terminal, result.logBytes);
        terminalView.notificationStatus = result.notificationStatus;
        return terminalView;
      }
    }
    return result;
  }
  async cleanup() {
    if (Date.now() - this.cleanedAt < 60_000) return;
    this.cleanedAt = Date.now();
    const cutoff = Date.now() - this.retentionDays * 86400_000;
    for (const record of await this.entries()) {
      const current = isActiveTask(record) ? await this.view(record) : record;
      if (!isActiveTask(current) && current.endedAt !== null && current.endedAt < cutoff) {
        await rm(this.directory(record.agentId, record.id), { recursive: true, force: true });
        this.removeIndex(record.agentId, record.id);
      }
    }
    try {
      const staleCutoff = Date.now() - 5 * 60_000;
      for (const name of await readdir(this.eventsDir)) {
        const file = join(this.eventsDir, name);
        const info = await stat(file).catch(() => null);
        if (info && info.mtimeMs < staleCutoff) await rm(file, { force: true }).catch(() => {});
      }
    } catch { /* Events directory may not exist yet. */ }
  }
  async list(agentId: string) {
    await this.cleanup();
    const records = await this.entries(agentId);
    const tasks = await Promise.all(records.map(record => this.view(record)));
    return tasks.sort((a, b) => b.createdAt - a.createdAt);
  }
  async get(agentId: string, taskId: string) { return this.view(await this.record(agentId, taskId)); }

  private async notificationStatus(record: Record): Promise<NonNullable<ManagedTask["notificationStatus"]>> {
    if (!record.notifyOnExit) return "disabled";
    try {
      return z.enum(["delivered", "cancelled"]).parse(JSON.parse(await readFile(join(this.directory(record.agentId, record.id), "notification.json"), "utf8")).status);
    } catch (error) { if (missing(error)) return "pending"; throw error; }
  }
  async pendingCompletions(agentId?: string): Promise<TaskCompletion[]> {
    await this.ensureIndexed();
    const buckets = agentId ? [this.index.get(agentId)].filter((b): b is Map<string, Record> => Boolean(b)) : [...this.index.values()];
    const pending: TaskCompletion[] = [];
    for (const bucket of buckets) {
      for (const cached of [...bucket.values()]) {
        const key = `${cached.agentId}:${cached.id}`;
        if (this.settledNotifications.has(key)) continue;
        let latest: Record;
        try { latest = await this.record(cached.agentId, cached.id); }
        catch { continue; }
        if (!latest.notifyOnExit || latest.stopReason === "user") {
          if (!isActiveTask(latest)) this.settledNotifications.add(key);
          continue;
        }
        const status = await this.notificationStatus(latest);
        if (status !== "pending") {
          if (!isActiveTask(latest)) this.settledNotifications.add(key);
          continue;
        }
        const task = await this.view(latest);
        if (!isActiveTask(task) && task.notificationStatus === "pending") {
          pending.push({ agentId: latest.agentId, task });
        }
      }
    }
    return pending.sort((a, b) => a.task.createdAt - b.task.createdAt || a.task.id.localeCompare(b.task.id));
  }
  async settleNotification(agentId: string, id: string, status: "delivered" | "cancelled") {
    const record = await this.record(agentId, id);
    // A separate, write-once receipt cannot be overwritten by the independent runner.
    // In particular, a cancellation wins over a later delivery acknowledgement.
    const directory = this.directory(agentId, id);
    const temporary = join(directory, `.notification-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ status, at: Date.now() }), { mode: 0o600, flag: "wx" });
      // Publish the complete receipt atomically without replacing a competing receipt.
      try { await link(temporary, join(directory, "notification.json")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    } finally { await rm(temporary, { force: true }); }
    if (!isActiveTask(record)) this.settledNotifications.add(`${agentId}:${id}`);
  }
  async cancelNotifications(agentId: string, options: number | { before?: number; turnId?: string } = {}) {
    const before = typeof options === "number" ? options : (options.before ?? Date.now());
    const turnId = typeof options === "number" ? undefined : options.turnId;
    for (const record of await this.entries(agentId)) {
      if (!record.notifyOnExit || record.createdAt > before) continue;
      if (turnId !== undefined && record.turnId !== turnId) continue;
      await this.settleNotification(agentId, record.id, "cancelled");
    }
  }

  private probeCgroupSupport(): Promise<boolean> {
    if (this.disableCgroup || process.platform !== "linux") return Promise.resolve(false);
    if (!this.cgroupSupported) {
      this.cgroupSupported = (async () => {
        try {
          const unit = `paseo-bt-probe-${process.pid}-${randomUUID().slice(0, 8)}.scope`;
          await execFileAsync("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=${unit}`, "--", "/bin/true"], {
            timeout: 2000,
            env: systemdEnv(process.env),
          });
          return true;
        } catch {
          return false;
        }
      })();
    }
    return this.cgroupSupported;
  }

  start(owner: TaskOwner, input: StartOptions, turnId?: string | null): Promise<ManagedTask> {
    const request = this.queue.then(() => this.startUnlocked(owner, input, turnId));
    this.queue = request.catch(() => {});
    return request;
  }
  private async startUnlocked(owner: TaskOwner, input: StartOptions, turnId?: string | null) {
    if (process.platform !== "linux") throw new Error("受管后台任务需要 Linux 主机");
    if (!isSupportedProvider(owner.provider)) throw new Error("仅支持 Codex、Pi 和 Antigravity 会话");
    assertUnfilteredTaskCommand(input.command);
    const timeoutSeconds = taskStartInput.shape.timeoutSeconds.parse(input.timeoutSeconds);
    const cwd = await realpath(resolve(owner.cwd, input.cwd ?? "."));
    if (!(await stat(cwd)).isDirectory()) throw new Error("工作目录不存在");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.cleanup();
    const records = await this.entries();
    const views = await Promise.all(records.map(record => this.view(record)));
    const active = views.filter(isActiveTask);
    if (active.length >= this.maxConcurrent) throw new Error(`最多同时运行 ${this.maxConcurrent} 个受管任务`);
    const id = randomUUID();
    const dir = this.directory(owner.id, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const record: Record = {
      id, agentId: owner.id, provider: owner.provider, command: input.command, cwd,
      label: input.label, instruction: input.instruction, notifyOnExit: input.notifyOnExit ?? true,
      state: "starting", createdAt: Date.now(), endedAt: null, pid: null, start: null,
      runnerPid: null, runnerStart: null, exitCode: null, exitSignal: null,
      timeoutSeconds, turnId: turnId ?? null, cgroupPath: null,
      logTruncated: false, error: null, stopReason: null,
    };
    await this.persistRecord(record);
    // Versioned runner filenames let active jobs survive installing a newer plugin bundle.
    const hash = createHash("sha256").update(runnerSource).digest("hex").slice(0, 16);
    const runnerPath = join(this.root, `runner-${hash}.cjs`);
    const runnerTemp = `${runnerPath}.${randomUUID()}.tmp`;
    await writeFile(runnerTemp, runnerSource, { mode: 0o600, flag: "wx" });
    await rename(runnerTemp, runnerPath);
    const baseEnv = { ...process.env, PASEO_AGENT_ID: owner.id, PASEO_MANAGED_TASK_ID: id, CODEX_THREAD_ID: "", CODEX_TOOL_CALL_ID: "" };
    const useCgroup = await this.probeCgroupSupport();
    const child = useCgroup
      ? spawn("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=paseo-bt-${id}.scope`, "--", process.execPath, runnerPath, dir], {
          detached: true, stdio: "ignore", env: systemdEnv(baseEnv),
        })
      : spawn(process.execPath, [runnerPath, dir], { detached: true, stdio: "ignore", env: baseEnv });
    const started = new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
    try {
      await started;
      for (let retry = 0; retry < 150; retry++) {
        const latest = await this.record(owner.id, id);
        if (latest.state !== "starting") return this.view(latest);
        await delay(20);
      }
      throw new Error("后台任务 runner 启动超时，请在任务面板检查状态");
    } catch (error) {
      // Do not overwrite a runner that actually started while startup was timing out.
      if (!child.pid) {
        record.state = "error"; record.error = String(error); record.endedAt = Date.now();
        await this.persistRecord(record);
      }
      throw error;
    }
  }
  async stopAll(agentId: string) {
    const records = await this.entries(agentId);
    const targets = records.filter(record => isActiveTask(record) || record.state === "unknown");
    await Promise.allSettled(targets.map(record => this.stop(agentId, record.id)));
  }
  async deleteTask(agentId: string, id: string): Promise<{ stopped: boolean; deleted: boolean }> {
    const stopped = await this.stop(agentId, id);
    if (stopped) {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          const current = await this.get(agentId, id);
          if (!isActiveTask(current)) break;
        } catch { break; }
        await delay(50);
      }
    }
    await rm(this.directory(agentId, id), { recursive: true, force: true });
    await rm(join(this.eventsDir, id), { force: true }).catch(() => {});
    this.removeIndex(agentId, id);
    return { stopped, deleted: true };
  }
  async stop(agentId: string, id: string) {
    const record = await this.record(agentId, id);
    await this.settleNotification(agentId, id, "cancelled");
    if (!isActiveTask(record) && record.state !== "unknown") return false;
    const runner = record.runnerPid ? await readProcess(record.runnerPid) : null;
    if ((runner && runner.start === record.runnerStart && runner.managedTaskId === id && runner.agentId === agentId && runner.state !== "Z" && runner.state !== "X")
      || (record.state === "starting" && !record.runnerPid)) {
      await writeFile(join(this.directory(agentId, id), "stop"), "stop\n", { mode: 0o600 });
      return true;
    }
    // Recovery when a runner was killed: if running in a dedicated cgroup scope, stop every member in it.
    if (record.cgroupPath && record.cgroupPath.endsWith(`/paseo-bt-${id}.scope`)) {
      const readPids = async () => {
        try {
          return (await readFile(join(record.cgroupPath!, "cgroup.procs"), "utf8"))
            .trim().split(/\s+/).filter(Boolean).map(Number).filter(pid => pid > 0);
        } catch { return []; }
      };
      const pids = await readPids();
      if (!pids.length) return false;
      for (const pid of pids) {
        try { process.kill(pid, "SIGTERM"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      await delay(3000);
      const remaining = await readPids();
      if (remaining.length) {
        try {
          await writeFile(join(record.cgroupPath, "cgroup.kill"), "1");
        } catch {
          for (const pid of remaining) {
            try { process.kill(pid, "SIGKILL"); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
          }
        }
      }
      return true;
    }
    // Process-group recovery when cgroup is not used: only act on members bearing this task's identity.
    if (!record.pid || !record.start) return false;
    const members = (await snapshot()).filter(p => p.group === record.pid && p.state !== "Z" && p.state !== "X");
    if (!members.length || members.some(p => Number(p.start) < Number(record.start))) return false;
    const verified = await Promise.all(members.map(async p =>
      (await readFile(`/proc/${p.pid}/environ`, "utf8").catch(() => "")).split("\0").includes(`PASEO_MANAGED_TASK_ID=${id}`)));
    if (!verified.every(Boolean)) throw new Error("进程身份发生变化，无法安全终止");
    try { process.kill(-record.pid, "SIGTERM"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
    await delay(3000);
    const remaining = (await snapshot()).filter(p => p.group === record.pid && p.state !== "Z" && p.state !== "X");
    if (remaining.length && remaining.some(p => members.some(old => old.pid === p.pid && old.start === p.start))) {
      const stillOwned = await Promise.all(remaining.map(async p =>
        (await readFile(`/proc/${p.pid}/environ`, "utf8").catch(() => "")).split("\0").includes(`PASEO_MANAGED_TASK_ID=${id}`)));
      if (!stillOwned.every(Boolean)) throw new Error("进程身份发生变化，未升级终止信号");
      try { process.kill(-record.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    return true;
  }
  async readLog(agentId: string, id: string, options: { before?: number; after?: number; limit?: number } = {}): Promise<LogPage> {
    const record = await this.record(agentId, id);
    const task = await this.view(record);
    const size = task.logBytes;
    const limit = Math.min(65536, Math.max(4, options.limit ?? 32768));
    if (options.before !== undefined && options.after !== undefined) throw new Error("只能使用一个日志游标");
    const cursor = options.after ?? options.before;
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > size)) throw new Error("日志游标超出范围，请重新打开日志");
    const end = options.after === undefined ? options.before ?? size : Math.min(size, options.after + limit);
    let start = options.after ?? Math.max(0, end - limit);
    if (end <= start) return { text: "", start, end, totalBytes: size, hasEarlier: start > 0, task };
    const file = await open(join(this.directory(agentId, id), "output.log"), "r");
    try {
      const buffer = Buffer.alloc(end - start);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      let offset = 0;
      if (start > 0) while (offset < bytesRead && (buffer[offset] & 0xc0) === 0x80) offset++;
      start += offset;
      const data = buffer.subarray(offset, bytesRead);
      const length = end === size && !isActiveTask(task) ? data.length : utf8End(data);
      return { text: data.subarray(0, length).toString("utf8"), start, end: start + length,
        totalBytes: size, hasEarlier: start > 0, task };
    } finally { await file.close(); }
  }
  async tail(agentId: string, id: string, options: { tailLines?: number; filter?: string; before?: number } = {}) {
    const page = await this.readLog(agentId, id, { before: options.before, limit: 65536 });
    const lines = page.text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    let position = page.start;
    const entries = lines.map(text => {
      const entry = { text, start: position, bytes: Buffer.byteLength(text) };
      position += entry.bytes + 1;
      return entry;
    }).filter(entry => !options.filter || entry.text.includes(options.filter));
    const selected = entries.slice(-(options.tailLines ?? 20));
    let selectedBytes = selected.reduce((total, entry) => total + entry.bytes + 1, -1);
    while (selected.length > 1 && selectedBytes > 16384) selectedBytes -= selected.shift()!.bytes + 1;
    // Clip a single enormous line on a character boundary, keeping a cursor for its omitted prefix.
    const bytes = Buffer.from(selected.map(entry => entry.text).join("\n"));
    let offset = Math.max(0, bytes.length - 16384);
    while (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80) offset++;
    const text = bytes.subarray(offset).toString("utf8");
    const rawBefore = !selected.length || (options.filter && selected.length === entries.length && offset === 0)
      ? page.start
      : selected[0].start + offset;
    const before = Math.min(page.end, Math.max(page.start, rawBefore));
    return { task: page.task, text, before, hasEarlier: before > 0,
      scannedStart: page.start, scannedEnd: page.end, scannedBytes: page.end - page.start,
      displayTruncated: bytes.length > 16384 || selected.length < entries.length,
      note: "Only the latest 64 KiB page was searched. Use before to read older output; filtering never changes the saved log." };
  }
}
