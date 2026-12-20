# Paseo 后台任务插件

为 Codex / Pi / Antigravity (`agy`) 提供统一的后台任务工具、完整日志存储和实时日志面板。agent 默认只读取最后几行，你可以查看同一任务保存的全部输出。后台任务入口仅显示通过 `task_start` 启动的任务。

需要 Paseo >= 0.15.4 和 Linux daemon。Pi 会由插件在首次打开会话时自动写入 `~/.pi/agent/extensions/paseo-background-tasks.js` 扩展，通过本地 Unix socket 桥接以 `exposure: "direct"` 直接将 `task_start` / `task_logs` / `task_stop` / `task_list` 暴露为顶层工具（避免 Pi 默认 `codemode` 隐藏工具导致模型注意不到），并为老会话自动补齐指引；Antigravity (`agy`) 会自动安装 `~/.gemini/config/plugins/paseo-background-tasks` MCP 插件（因为当前 Paseo 内置的 `antigravity-provider` 尚未转发 `mcpServers`）。两者在非 Paseo 环境下均自动静默、不暴露工具。

```sh
paseo plugin install git:amos-llm/background-tasks
```

首次使用 Paseo 插件时，在 `~/.paseo/config.json` 顶层设置 `"pluginsEnabled": true`，再执行 `paseo reload`。

## 使用

新建 Codex / Pi / Antigravity (`agy`) agent 时，插件会在保留原有指令的基础上加入明确的执行规则：服务、watcher、构建、测试、类型检查、依赖安装、后台任务、可能耗时或需要完整日志的命令必须使用 `task_start`。即使模型打算等待命令完成，或预计很快结束，也适用；不能改用内置 shell（包括 `exec_command`、`run_command` 等）的前台执行、后台执行或 yield 功能。耗时不确定时也使用 `task_start`。普通 shell 用于文件查看、搜索、Git 查看和编辑等短操作；检查代码与运行构建/测试应拆开调用。工具被延迟加载时，规则要求先搜索 Paseo 或 `paseo-background-tasks` 的 `task_start`。

这些规则和工具描述仍依赖模型遵守。当前 SDK 没有拦截 Codex / Pi / Antigravity 内置 shell 调用的 hook，插件不能保证模型每次都选择 `task_start`；硬性强制路由需要宿主或 provider 提供执行拦截能力。绕过该工具的命令不会出现在后台任务入口中，也无法事后补回日志。

例如直接说“启动 npm run dev，我要看实时完整日志”，也可明确指定“用 task_start 启动 npm run dev”。工具在会话打开时由 Paseo 注入，不需要单独部署 MCP 服务。安装或重载插件后，在会话空闲时发送下一条消息以使工具生效。启动指引仅在创建 agent 时加入并随配置保留，已有 agent 不会自动补写；已有会话可以明确指定工具，或新建 agent 获得指引。

| 工具 | 参数和行为 |
| --- | --- |
| `task_start` | `command`、`timeoutSeconds`、可选 `cwd` / `label` / `instruction` / `notifyOnExit`；后台执行原始命令，返回任务 ID、状态及最后 20 行；默认完成后自动唤醒所属 agent |
| `task_logs` | `taskId`、`tailLines`（默认 20）、可选 `filter` / `before`；返回任务状态、时间戳、退出码、指令、通知状态及保存日志的末尾或更早页面 |
| `task_stop` | `taskId`、可选 `deleteLogs`（默认 `false`）；取消待发完成通知并终止任务；`deleteLogs=true` 时一并删除磁盘记录和日志 |
| `task_list` | 可选 `offset` / `limit`；列出当前 agent 的运行中及历史受管任务 |

传给 `task_start` 的命令应保持前台运行，不要自行追加 `&` 或仅为减少 agent 输出而添加 `| tail` / `| grep`。输出筛选交给 `task_logs`：`filter` 是区分大小写的字面文本，只影响读取结果，原始日志不会改变。每次查询最多搜索一个 64 KiB 日志页面；返回 `before`、`hasEarlier` 和扫描范围，继续传入 `before` 可搜索更早内容。返回给模型的日志文本最多 16 KiB。

启动入口会在创建任务和执行命令前，拒绝管道下游直接使用 `grep` / `egrep` / `fgrep` / `rg` / `head` / `tail` / `sed` / `awk` 的常见写法（包括 `|&`、常见 `env` / `stdbuf` 包装和 `bash -c` / `sh -c` 字符串）。例如 `npm test 2>&1 | tail -50` 必须改为 `npm test`，再通过 `task_logs` 的 `tailLines: 50` 读取摘要；`npm run dev | grep ready` 必须改为 `npm run dev`，再用 `filter: "ready"` 查询。拒绝时不创建任务、不执行也不自动改写命令，并提示 agent 重试原命令，不要改用其他 shell 绕过。普通文件搜索、参数里的字面文本和注释不受此检查影响。

这项检查用于拦截常见日志丢失错误，并非完整 Bash 解析或执行拦截：脚本内部、动态构造的命令、其他过滤器和输出重定向仍可能丢失输出；程序自身缓冲也可能延迟日志。已有 agent 在插件重载后重新获得工具时同样受启动检查约束，但不会自动更新其持久化的启动指引。任务日志仅能保存命令实际输出到 runner 的内容。

`task_start` 成功返回后，时间线会把该工具结果显示为“后台任务已启动”卡片，展示任务名称和实时状态；点击可直接打开对应日志。任务结束后，启动卡片继续更新为最终结果，也可再次打开日志。卡片复用完成通知的样式和悬浮/聚焦反馈，不额外向 agent 发送用户消息，不影响启动工具返回给模型的完整结果。未完成、取消或失败的启动工具调用保留宿主原有展示；已创建但很快执行失败的任务会在卡片上显示实际失败状态。

`notifyOnExit` 默认开启。任务完成、失败、超时、日志达到上限或 runner 状态异常时，插件会保存待通知状态；所属 agent 空闲且没有运行中回合或待审批请求时，自动发送完成消息以启动后续回合。任务仍在运行时，agent 应继续独立工作，或结束当前回合等待通知，不要主动调用 `task_status` 检查是否完成；收到通知后直接根据其中的状态、退出码和后续指令继续。用户询问进度或需要排查异常时可以提前查询。如果 `task_start` 已返回完成结果，则无需等待通知。插件自身约每秒检查一次状态，不消耗模型回合。常驻服务的退出通知不代表服务就绪；本版本尚未提供条件 watcher。

可用 `label` 保存短任务名称、用 `instruction` 指定完成后要做的事，例如：

```json
{"command":"npm test","timeoutSeconds":600,"label":"运行测试","instruction":"检查失败项，修复后继续原任务。"}
```

完成消息包含任务 ID、名称、状态、退出码、退出信号和完整后续指令，每条最多合并 8 个结果，消息较大时自动分批；agent 根据通知继续，需要输出或更多详情时调用 `task_logs`。客户端时间线会读取保留中的任务记录，分别展示成功、失败等实际状态和退出码，点击通知可重新打开对应日志；记录删除或过期后显示不可用提示。任务在 `task_start` 返回前已经结束时，直接返回结果并记录已投递，不再额外唤醒。

手动终止任务会取消其待发通知；用户取消 agent 回合或归档会话时，也会取消此前任务的待通知状态。已发出的消息无法撤回。关闭或忙碌的会话不会被强制打断；发送时使用非中断模式处理检查空闲后的竞态。显式设置 `notifyOnExit:false` 可关闭自动续跑，该模式下需自行确认任务完成。

投递回执与 runner 元数据分开保存。插件重载、daemon 断开期间完成的任务，在重新获得 Paseo 会话或界面连接后继续补发；发送失败会退避重试，已确认投递的结果不会在正常重载后重复发送。旧版本任务不会被追溯唤醒。投递遵循日志保留期限；会话中途取消或到期清理会终止对应通知。发送成功但回执落盘前进程崩溃，仍可能重复投递；消息携带稳定事件 ID 以便识别重复，不能保证跨崩溃的严格一次投递。

输入框上方的 Pill 使用短标签 `后台任务 N/M`（运行中数量 / 任务总数），避免宿主限宽裁剪数量；完整的“运行中 N · 已完成 M”及其他状态数量放在展开后的列表顶部，支持换行；弹层标题保持“后台任务”。启动中的任务计入运行中，总数包含当前会话保留的全部任务记录（含成功、失败、终止及未知状态），已完成仅统计成功任务；失败（含超时、日志上限及采集错误）、已终止和状态未知在展开后的统计中单独计数，详情也可打开列表查看。Pill 使用终端图标，显示标题和数量。失败、状态未知或刷新失败在展开后的列表中说明。数量随任务状态更新，刷新失败时保留上次统计；没有保留中的任务记录时隐藏入口。列表分为“运行中”和“最近结束”，后者显示最近 20 条记录及日志保留天数。点击任务直接在右侧栏打开日志，终止按钮独立于条目点击。通过其他 shell 工具启动的命令不计入数量，也不出现在列表中。任务名称优先使用 label，常见命令自动生成简短名称，原命令作为次级信息展示；状态使用颜色圆点和文字共同区分。任务条目、完成通知及操作按钮提供悬浮高亮、按下反馈和键盘聚焦描边；禁用项不显示可点击反馈。

侧栏只显示选中任务的日志，不包含任务管理页、任务列表或返回列表按钮；没有独立的任务面板或命令中心入口。再次从列表点击另一个任务，即切换侧栏中的日志。任务结束后，已打开的日志继续显示最终状态和输出。完整命令、目录、超时时限和日志容量信息始终展开显示；运行中的任务显示预计超时时间，结束后显示结束时间。不提供折叠操作。日志工具栏直接提供暂停/跟随、搜索、复制；搜索仅筛选当前已加载的日志，并明确提示范围。日志使用固定字号。不提供手动删除日志功能，终止任务只停止进程，保留任务记录和日志。

日志每 500ms 增量刷新，支持历史分页、跟随滚动、暂停跟随和复制已加载内容。暂停不影响任务状态更新，查看旧日志时也能看到任务完成或新输出提示。应用进入后台时暂停日志轮询。显示窗口最多 2 MiB，加载更早内容时暂停跟随，可继续加载较新内容或回到底部；显示裁剪不会删除磁盘日志。显示层处理 ANSI 颜色/标题序列和 `\r` 进度行，磁盘文件保留原始字节。

历史任务可以从“最近结束”或时间线完成通知重新打开；磁盘日志仍按保留策略保存，agent 可通过受管工具读取。

## 执行和日志边界

受管命令通过 `/bin/bash -c` 在 **daemon 主机上以插件进程的用户权限**执行，使用 daemon 环境及指定工作目录，stdin 关闭。不会读取交互式/login shell 配置，不自动继承 Codex 内置 shell 的沙箱或审批设置；工具遵循 Paseo 的工具启用门禁。安装插件意味着同时信任该执行能力。

每个任务由独立 Node runner 启动：环境支持时优先通过 `systemd-run --user --scope` 运行在独立的 cgroup v2 scope（`paseo-bt-<id>.scope`）中，脱离 `paseo.service` 的进程生命周期，并可终止 `setsid` 脱离进程组的后代进程；不支持时自动回退到独立命令进程组。runner 将 stdout/stderr 收到的原始数据合并写入私有日志文件，磁盘写入有背压，agent 是否读取不影响采集。插件/客户端退出或插件重载后，runner 继续工作，状态、退出码和完成事件写入磁盘供事件通知和重连恢复。不依赖 npm 安装目录或旧的插件 bundle。**主机重启后不会重新执行命令**；runner 异常退出时将任务持久化为“状态未知”终态（记录结束时间并按保留期清理），不猜测退出码。

“完整日志”指 runner 收到的 stdout/stderr 内容，不设大小上限，按保留期限自动清理。程序不打印、缓冲输出、重定向到其他文件、原命令自身做了过滤时，插件无法恢复未收到的内容。stderr 和 stdout 按 runner 接收顺序合并，不保证重建程序内部跨流写入的精确顺序。该功能用于文本日志，不提供 PTY、交互输入或完整终端仿真。

终止及超时先发 SIGTERM，3 秒后升级为 SIGKILL（cgroup 模式下覆盖整个 scope 内所有后代进程；回退到进程组模式时按身份校验终止同组进程，脱离进程组的子进程不保证可安全终止）。命令 shell 退出但同组/同 cgroup 子进程仍运行时，任务继续保持运行中。会话归档时会自动停止该会话仍在运行的任务并取消待发通知；取消回合时仅取消本回合启动的任务的待发通知。

新任务必须在 `task_start` 中明确通过 `timeoutSeconds` 指定执行时限，范围为 1 至 604800 秒（7 天），不提供默认超时；超时状态为 `timed_out`。长期运行的服务和 watcher 也受此限制，应按需设置合适的时限。已有任务继续使用启动时的配置。

后台任务界面仅查询 `task_start` 登记的任务，不扫描或展示 Codex / Pi / Antigravity 内置 shell、pi-background 等其他工具启动的进程。外部命令不会自动转为受管任务，也无法事后补回完整日志或退出码。

## 存储和配置

默认数据目录为 `$PASEO_HOME/background-tasks`；未设置 `PASEO_HOME` 时使用 `~/.paseo/background-tasks`。按 agent ID 的 SHA-256 和随机任务 ID 分目录，目录权限 0700，日志/元数据权限 0600。不会把执行环境变量写入元数据。任务访问和终止均检查归属，日志 RPC 不接受任意文件路径。

下列环境变量配置在 **启动 daemon 的环境中**；修改后重启 daemon。

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `BACKGROUND_TASKS_DATA_DIR` | 见上文 | 持久化数据目录，重载后必须保持一致 |
| `BACKGROUND_TASKS_MAX_CONCURRENT` | `8` | 当前主机最多同时运行的受管任务数 |
| `BACKGROUND_TASKS_RETENTION_DAYS` | `7` | 已结束任务及日志保留天数 |
| `BACKGROUND_TASKS_DISABLE_CGROUP` | 关闭 | 设为 `1` 可禁用 `systemd-run --user --scope` cgroup 隔离，强制使用进程组模式 |
| `BACKGROUND_TASKS_AGY_AUTO_INSTALL` | 启用 | 设为 `0` 可禁用自动写入 Antigravity MCP 插件清单（改为自行用 `agy mcp add` 指向 `$PASEO_HOME/background-tasks/mcp-stdio.cjs`） |
| `BACKGROUND_TASKS_AGY_PLUGIN_DIR` | `~/.gemini/config/plugins/paseo-background-tasks` | Antigravity MCP 插件清单目录 |

不设单任务日志大小上限或总预算；日志写入失败会停止任务并记录错误（标记 `logTruncated`）。已结束记录（含持久化为 `unknown` 终态的记录）每分钟清理；运行中任务不按期限删除。

## 本地开发

```sh
git clone git@github.com:amos-llm/background-tasks.git
cd background-tasks
npm ci --ignore-scripts
npm run typecheck
npm test
paseo plugin install "$PWD"
```

本地源码修改后：`paseo plugin reload background-tasks`。卸载：`paseo plugin remove background-tasks`。

重载或卸载插件不会自动终止独立 runner，也不会删除持久化日志。卸载前按需停止受管任务，数据目录和 `~/.gemini/config/plugins/paseo-background-tasks` 可在确认没有存活任务后手动清理。

测试覆盖完整输出与模型摘要分离、UTF-8 游标、启动进程退出后的独立运行、TERM-resistant 子进程、超时、日志上限、并发配额、保留期、runner 异常恢复、会话隔离和 Pi/Codex 共用工具回调。真实 Codex 会话已验证演示任务，真实 Pi 1.5.0 + DeepSeek 会话已验证五个工具、完整输出、筛选/分页和任务终止。

自动完成投递测试使用真实 runner 和磁盘记录，模拟 Paseo 消息边界，覆盖忙闲切换、成功/失败合并、重载恢复、已投递去重、手动终止和回合取消、待审批/关闭/归档状态、失败重试、UTF-8 与消息容量，以及初始结果已完成时避免额外唤醒。2026-11-18 已在真实 Paseo 0.15.4 的 Pi / Codex 会话验证自动续跑，并验证运行中重载后的失败通知恢复及手动终止不唤醒；见[真实宿主验证记录](docs/live-wake-validation.md)。

`npm run test:ui` 使用真实客户端贡献代码、React Native Web 和独立 Chrome 做浏览器回归，覆盖 320/390px 窄屏、点击运行中条目在桌面侧栏打开日志、切换与恢复选中任务、终止按钮独立操作、启动卡片显示、实时状态与日志跳转、完成后保留历史入口、失败通知重新打开日志、暂停/搜索/复制、暂停期间状态更新、详情和终止后保留日志，以及加载旧日志期间回到底部。需要 Node 22+ 和 Chrome/Chromium，可用 `CHROME_BINARY` 指定可执行文件。测试模拟 Paseo 宿主和 RPC 边界，结束时输出截图目录；不连接或修改正在运行的 Paseo 会话。原生客户端和宿主侧栏的实际效果仍需设备验收。
