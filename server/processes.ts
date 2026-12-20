import { readdir, readFile, readlink } from "node:fs/promises";

export interface ProcessInfo {
  pid: number; ppid: number; group: number; start: string; state: string;
  args: string[]; agentId: string; threadId: string; toolId: string; cwd: string; managedTaskId?: string;
}
export function parseStat(value: string) {
  // comm may contain spaces and closing parentheses.
  const fields = value.slice(value.lastIndexOf(")") + 2).trim().split(/\s+/);
  return { state: fields[0], ppid: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
}
export async function readProcess(pid: number): Promise<ProcessInfo | null> {
  try {
    const root = `/proc/${pid}`;
    const [stat, environment, command, cwd] = await Promise.all([
      readFile(`${root}/stat`, "utf8"), readFile(`${root}/environ`, "utf8"),
      readFile(`${root}/cmdline`, "utf8"), readlink(`${root}/cwd`).catch(() => ""),
    ]);
    const env = Object.fromEntries(environment.split("\0").map((item) => {
      const split = item.indexOf("="); return [item.slice(0, split), item.slice(split + 1)];
    }));
    return { pid, ...parseStat(stat), args: command.split("\0").filter(Boolean), cwd,
      agentId: env.PASEO_AGENT_ID ?? "", threadId: env.CODEX_THREAD_ID ?? "", toolId: env.CODEX_TOOL_CALL_ID ?? "",
      managedTaskId: env.PASEO_MANAGED_TASK_ID ?? "" };
  } catch { return null; }
}
export async function snapshot(): Promise<ProcessInfo[]> {
  const names = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  const result: ProcessInfo[] = [];
  for (let offset = 0; offset < names.length; offset += 64) {
    const batch = await Promise.all(names.slice(offset, offset + 64).map((name) => readProcess(Number(name))));
    result.push(...batch.filter((item): item is ProcessInfo => item !== null));
  }
  return result;
}
