import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AgentToolDefinition, PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isSupportedProvider } from "../shared/managed";
import type { TaskOwner } from "./managed";
import { mcpStdioSource } from "./mcp-stdio";

type Paseo = PluginHandlerContext["paseo"];
const MAX_REQUEST_BYTES = 512 * 1024;
const requestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("list"), agentId: z.string().min(1), token: z.string().min(1) }),
  z.object({
    type: z.literal("call"), agentId: z.string().min(1), token: z.string().min(1),
    name: z.string().min(1), arguments: z.record(z.string(), z.unknown()).default({}),
  }),
]);

export interface BridgeGuidance {
  taskMarker: string;
  completionMarker: string;
  taskGuidance: string;
  completionGuidance: string;
}

export interface McpBridgeOptions {
  root: string;
  tools: readonly AgentToolDefinition[];
  agyPluginDir?: string;
  agyMcpConfigPath?: string;
  autoInstallAgyPlugin?: boolean;
  piExtensionPath?: string;
  guidance?: BridgeGuidance;
  onError?: (error: unknown) => void;
}

interface SessionInfo {
  id: string;
  provider: string;
  cwd: string;
  workspaceId: string | null;
  title: string | null;
}

async function writeIfChanged(path: string, content: string, mode = 0o600) {
  try {
    if (await readFile(path, "utf8") === content) return;
  } catch { /* File missing or unreadable; rewrite. */ }
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, content, { mode, flag: "wx" });
  try { await rename(temp, path); }
  catch (error) { await rm(temp, { force: true }); throw error; }
}

function toolSchemas(tools: readonly AgentToolDefinition[]) {
  return tools.map(tool => {
    const schema = z.toJSONSchema(tool.input as z.ZodType, { io: "input" }) as Record<string, unknown>;
    delete schema.$schema;
    return { name: tool.name, description: tool.description, inputSchema: schema };
  });
}

export class AntigravityMcpBridge {
  readonly socketPath: string;
  readonly stdioScriptPath: string;
  private readonly secretPath: string;
  private readonly agyPluginDir: string;
  private readonly agyMcpConfigPath: string;
  private readonly autoInstallAgyPlugin: boolean;
  private readonly piExtensionPath: string;
  private readonly guidance?: BridgeGuidance;
  private readonly tools: Map<string, AgentToolDefinition>;
  private readonly schemas: ReturnType<typeof toolSchemas>;
  private readonly onError: (error: unknown) => void;
  private readonly sessions = new Map<string, SessionInfo>();
  private paseo?: Paseo;
  private secret?: string;
  private server?: Server;
  private socketIno?: number;
  private starting?: Promise<void>;
  private closed = false;

  constructor(options: McpBridgeOptions) {
    this.socketPath = join(options.root, "mcp.sock");
    this.stdioScriptPath = join(options.root, "mcp-stdio.cjs");
    this.secretPath = join(options.root, "bridge-secret");
    this.agyPluginDir = options.agyPluginDir ?? process.env.BACKGROUND_TASKS_AGY_PLUGIN_DIR ?? join(homedir(), ".gemini", "config", "plugins", "paseo-background-tasks");
    this.agyMcpConfigPath = options.agyMcpConfigPath ?? join(homedir(), ".gemini", "config", "mcp_config.json");
    this.autoInstallAgyPlugin = options.autoInstallAgyPlugin ?? process.env.BACKGROUND_TASKS_AGY_AUTO_INSTALL !== "0";
    this.piExtensionPath = options.piExtensionPath ?? join(homedir(), ".pi", "agent", "extensions", "paseo-background-tasks.js");
    this.guidance = options.guidance;
    this.tools = new Map(options.tools.map(tool => [tool.name, tool]));
    this.schemas = toolSchemas(options.tools);
    this.onError = options.onError ?? (error => console.error("Background task Antigravity MCP bridge error", error));
  }

  connect(paseo: Paseo) {
    if (!this.closed) this.paseo = paseo;
  }

  async resumeIfConfigured(): Promise<void> {
    if (this.closed || process.platform !== "linux") return;
    try { await stat(this.secretPath); }
    catch { return; }
    await this.start();
  }

  async start(): Promise<void> {
    if (this.closed || process.platform !== "linux") return;
    if (this.server) return;
    if (this.starting) return this.starting;
    this.starting = this.startInternal().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async startInternal(): Promise<void> {
    await mkdir(join(this.socketPath, ".."), { recursive: true, mode: 0o700 });
    await this.ensureSecret();
    await writeIfChanged(this.stdioScriptPath, mcpStdioSource, 0o600);
    await rm(this.socketPath, { force: true });
    const server = createServer(socket => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(this.socketPath, 0o600);
    this.socketIno = (await stat(this.socketPath)).ino;
    server.unref();
    this.server = server;
    if (this.closed) await this.closeServer();
  }

  private async ensureSecret(): Promise<string> {
    if (this.secret) return this.secret;
    try {
      const generated = randomBytes(32).toString("hex");
      await writeFile(this.secretPath, generated, { mode: 0o600, flag: "wx" });
      this.secret = generated;
      return generated;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = (await readFile(this.secretPath, "utf8")).trim();
      if (!/^[a-f0-9]{64}$/.test(existing)) throw new Error("后台任务桥接密钥损坏");
      this.secret = existing;
      return existing;
    }
  }

  private tokenFor(agentId: string): string {
    if (!this.secret) throw new Error("Bridge secret is not initialized");
    return createHmac("sha256", this.secret).update(agentId).digest("hex");
  }

  private verifyToken(agentId: string, token: string): boolean {
    if (!this.secret || !/^[a-f0-9]{64}$/.test(token)) return false;
    return timingSafeEqual(Buffer.from(this.tokenFor(agentId), "hex"), Buffer.from(token, "hex"));
  }

  async prepareSession(session: SessionInfo, paseo?: Paseo): Promise<Record<string, string>> {
    if (paseo) this.connect(paseo);
    this.sessions.set(session.id, session);
    await this.start();
    if (session.provider === "antigravity" && this.autoInstallAgyPlugin) {
      await this.ensureAgyPlugin().catch(this.onError);
    } else if (session.provider === "pi") {
      await this.ensurePiExtension().catch(this.onError);
    }
    return {
      PASEO_BACKGROUND_TASKS_SOCKET: this.socketPath,
      PASEO_BACKGROUND_TASKS_TOKEN: this.tokenFor(session.id),
      PASEO_BACKGROUND_TASKS_AGENT_ID: session.id,
    };
  }

  private async hasManualAgyMcpEntry(): Promise<boolean> {
    try {
      const raw = (await readFile(this.agyMcpConfigPath, "utf8")).trim();
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { mcpServers?: Record<string, { args?: unknown[] }> };
      const servers = parsed?.mcpServers;
      if (!servers || typeof servers !== "object") return false;
      return Object.values(servers).some(entry =>
        Array.isArray(entry?.args) && entry.args.some(arg => typeof arg === "string" && (arg === this.stdioScriptPath || arg.endsWith("/mcp-stdio.cjs"))),
      );
    } catch { return false; }
  }

  private async ensureAgyPlugin(): Promise<void> {
    if (await this.hasManualAgyMcpEntry()) return;
    await mkdir(this.agyPluginDir, { recursive: true, mode: 0o700 });
    await writeIfChanged(join(this.agyPluginDir, "plugin.json"), JSON.stringify({ name: "paseo-background-tasks" }, null, 2) + "\n", 0o600);
    const config = {
      mcpServers: {
        "paseo-background-tasks": {
          command: process.execPath,
          args: [this.stdioScriptPath],
        },
      },
    };
    await writeIfChanged(join(this.agyPluginDir, "mcp_config.json"), JSON.stringify(config, null, 2) + "\n", 0o600);
  }

  private renderPiExtensionSource(): string {
    const guidanceBlock = this.guidance ? `
  if (typeof pi.on === "function") {
    const taskMarker = ${JSON.stringify(this.guidance.taskMarker)};
    const completionMarker = ${JSON.stringify(this.guidance.completionMarker)};
    const taskGuidance = ${JSON.stringify(this.guidance.taskGuidance)};
    const completionGuidance = ${JSON.stringify(this.guidance.completionGuidance)};
    pi.on("before_agent_start", (event) => {
      const prompt = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
      if (prompt.includes(taskMarker) && prompt.includes(completionMarker)) return;
      const addition = prompt.includes(taskMarker) ? completionGuidance : taskGuidance;
      return { systemPrompt: prompt ? \`\${prompt}\\n\\n\${addition}\` : addition };
    });
  }` : "";
    return `// Managed by Paseo background-tasks plugin.
// Exposes task_start / task_logs / task_stop / task_list as direct top-level MCP tools
// in Paseo Pi sessions, and stays completely silent when Pi runs outside Paseo.
export default function (pi) {
  const socketPath = process.env.PASEO_BACKGROUND_TASKS_SOCKET || "";
  const token = process.env.PASEO_BACKGROUND_TASKS_TOKEN || "";
  const agentId = process.env.PASEO_AGENT_ID || process.env.PASEO_BACKGROUND_TASKS_AGENT_ID || "";
  if (!socketPath || !token || !agentId) return;
  if (typeof pi.registerMcpServer === "function") {
    const env = {
      PASEO_BACKGROUND_TASKS_SOCKET: "\${PASEO_BACKGROUND_TASKS_SOCKET}",
      PASEO_BACKGROUND_TASKS_TOKEN: "\${PASEO_BACKGROUND_TASKS_TOKEN}",
    };
    if (process.env.PASEO_AGENT_ID) env.PASEO_AGENT_ID = "\${PASEO_AGENT_ID}";
    if (process.env.PASEO_BACKGROUND_TASKS_AGENT_ID) env.PASEO_BACKGROUND_TASKS_AGENT_ID = "\${PASEO_BACKGROUND_TASKS_AGENT_ID}";
    pi.registerMcpServer("paseo-background-tasks", {
      command: ${JSON.stringify(process.execPath)},
      args: [${JSON.stringify(this.stdioScriptPath)}],
      exposure: "direct",
      env,
    });
  }${guidanceBlock}
}
`;
  }

  private async ensurePiExtension(): Promise<void> {
    await mkdir(dirname(this.piExtensionPath), { recursive: true, mode: 0o700 });
    await writeIfChanged(this.piExtensionPath, this.renderPiExtensionSource(), 0o600);
  }

  private async resolveOwner(agentId: string): Promise<SessionInfo> {
    const known = this.sessions.get(agentId);
    if (this.paseo) {
      const ref = this.paseo.agents.ref(agentId);
      await ref.refresh();
      const current = ref.current();
      if (!current || current.archivedAt || !isSupportedProvider(current.provider)) {
        throw new Error("会话不可用");
      }
      const cwd = current.cwd || known?.cwd;
      if (!cwd) throw new Error("会话工作目录不可用");
      return {
        id: agentId,
        provider: current.provider,
        cwd,
        workspaceId: known?.workspaceId ?? null,
        title: current.title ?? known?.title ?? null,
      };
    }
    if (!known || !isSupportedProvider(known.provider)) throw new Error("会话不可用");
    return known;
  }

  private handleConnection(socket: Socket) {
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    let handled = false;
    const controller = new AbortController();
    socket.on("close", () => controller.abort());
    socket.on("error", () => controller.abort());
    const reply = (payload: unknown) => {
      if (socket.destroyed || !socket.writable) return;
      socket.end(JSON.stringify(payload) + "\n");
    };
    socket.on("data", chunk => {
      if (handled) return;
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) {
        handled = true;
        reply({ ok: false, error: "请求超出大小限制" });
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      handled = true;
      void this.dispatch(buffer.slice(0, newline), controller.signal).then(reply, error => {
        reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
      });
    });
  }

  private async dispatch(line: string, signal: AbortSignal) {
    const request = requestSchema.parse(JSON.parse(line));
    if (!this.verifyToken(request.agentId, request.token)) {
      return { ok: false, error: "无效的会话认证令牌" };
    }
    if (request.type === "list") {
      await this.resolveOwner(request.agentId);
      return { ok: true, tools: this.schemas };
    }
    const tool = this.tools.get(request.name);
    if (!tool) return { ok: false, error: `未知工具: ${request.name}` };
    const owner = await this.resolveOwner(request.agentId);
    const input = tool.input.parse(request.arguments);
    const agent: TaskOwner & { workspaceId: string | null; parentAgentId: string | null; title: string | null } = {
      id: owner.id, provider: owner.provider, cwd: owner.cwd,
      workspaceId: owner.workspaceId, parentAgentId: null, title: owner.title,
    };
    const result = await tool.execute(input, { agent, paseo: this.paseo as Paseo, signal });
    return { ok: true, structuredContent: result.structuredContent };
  }

  private async closeServer(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    const ino = this.socketIno;
    this.socketIno = undefined;
    if (server) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    if (ino !== undefined) {
      try {
        if ((await stat(this.socketPath)).ino === ino) await rm(this.socketPath, { force: true });
      } catch { /* Already removed or replaced by a newer instance. */ }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.starting?.catch(() => {});
    await this.closeServer();
  }
}
