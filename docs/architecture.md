# Architecture — magpie-gemini-shell

## 1. 系统定位与边界

`magpie-gemini-shell` 是面向 Magpie 的独立本地 ESM 插件（Node.js `>=22` / Bun 兼容），完全接管 `gemini-web` 供应商的模型发现、请求转发、SSE 流式治理、工具调用容错、429 额度转换与本地 Go 后端生命周期管理，替代原版 `magpie-gemini-web` 插件并免疫上游 `autoUpdate` 覆盖。

### 分层职责
1. **复用层（宿主机二进制，不重写）**：`~/.local/share/magpie-gemini-web/bin/gemini-web2api-go.exe`（监听 `127.0.0.1:18083`），负责 Google 网页版逆向协议、Cookie/OSID 校验、XSRF 轮换与账号池。只读复用其同目录下的 `config.json`、`secrets.json` 与 `gemini.db`（SQLite WAL 只读）。
2. **托管层（`lib/backend-manager.mjs`）**：启动前探测 `127.0.0.1:18083` 健康状态，结合 `backend.pid` 存活核验与进程内 single-flight 互斥锁，以 `detached: true` 拉起本地 Go 二进制并做启动后健康对账（`reconcile`）；遇到 `unreachable` 时单次加锁自愈重试。
3. **前置拦截层（`lib/repeat-guard.mjs`）**：在请求转发前扫描 `messages` 历史中连续相同的 `(tool_name, canonical_arguments)` 次数；达到 `maxRepeatToolCalls`（默认 `3`）时注入收尾系统指令或阻断重复死循环。
4. **流式治理管线（`lib/sse-guard.mjs`、`lib/cite.mjs`、`lib/tool-repair.mjs`）**：
   - 顺序：`upstream SSE` → `思考超时看门狗 & 推理循环滑动窗口检测` → `引用标记剥离 (stripCitations)` → `晚到推理丢弃 (dropLateReasoning)` → `工具调用双层 JSON 修复与围栏兜底转换`。
   - 状态机契约：首字节/HTTP 头发送前触发超时或 502 满额，直接返回标准 HTTP `504` / `429` JSON；HTTP `200 text/event-stream` 已下发后触发思考循环或超时熔断，立即 `abort()` 上游连接，向客户端下发一条可读错误提示 chunk + `finish_reason: "stop"` + `data: [DONE]` 后优雅关闭流。
5. **额度与限流错误转换层（`lib/usage-limit.mjs`）**：分两条路径：
   - **账号额度耗尽**：当 `/v1/chat/completions` 收到上游 `502` 且错误消息命中账号限额特征（`no content frame|usage limit|quota|resource_exhausted`）时，只读查询一次 `gemini.db` 对应账号的 5 小时 / 7 天额度窗口；若任一窗口 `>= 100%`，转换为 HTTP `429`（`code: "usage_limit_reached"`）、`Retry-After` 头及 `Asia/Shanghai` 中文重置时间。
   - **本地 IP 限流（RPM/RPH）**：当上游 `gemini-web2api-go` 因本地直接 IP 槽位已满返回 HTTP `429` 且错误体含 `ip_slot_full` / `direct IP slot full` / `limit reached (configure proxies to scale)`（或中文 `本地 RPH 限额` / `本地 RPM 限额`）时，不误判为账号额度耗尽（不查 `gemini.db`），统一归一化为 HTTP `429`（`code: "ip_slot_full"`），输出可读中文提示（说明是后端对本地直连 IP 设的 RPM/RPH 请求槽已满、默认每小时 80 次，明确不是 Google 账号额度用完，并给出等待冷却 / 换 VPN 节点 / 调 per_ip_rph / 配代理池等规避手段）。`Retry-After` 统一规则只有一句：上游 `Retry-After` 能解析成正整数秒或合法 HTTP-date 就原样透传，不再夹进 `[60,3600]`；缺失或非法时才用 `ipSlotFullRetryAfterMs`（默认 `900000ms` = 15 分钟，因为生产报错是 RPH 每小时 80 窗口，60 秒回退会一分钟一撞使槽位更满）。
6. **插件入口层（`./index.mjs`、`lib/config.mjs`、`lib/forward.mjs`）**：`auth.usage()` 在账号额度窗口之外另从后端 `/admin/api/usage` 取本机 IP 槽 RPH/RPM（`fetchBackendSlotUsage`），以 `aside` 窗口追加显示（如 `本机 IP 槽 RPH（直连）1/80 每小时 · 非账号额度`）；`aside` 只上供应商/账号卡片、不进智能路由，明确区别于 Google 账号额度。向 Magpie 注册 `provider.id = "gemini-web"`、`auth`（复用本地后端 API Key 与账号池）、`models` 列表与 `usage` 卡片接口。
7. **商店新机自举层（`lib/provision.mjs`、`lib/login.mjs`、`lib/backend-release.json`）**：面向没装过原版插件的 Magpie 商店新用户。`ensureProvisioned()` 在 `~/.local/share/magpie-gemini-web` 缺 `config.json`/`secrets.json`/二进制时自动创建配置与密钥（0600）、按平台从固定 release 下载 `gemini-web2api-go` 并以清单 SHA-256 校验后原子落盘（失败保留旧二进制并清理临时文件）；`auth.methods` 增加 oauth「一键配置本地 Gemini Web」流程：`parseCookieInput` 校验必需 cookie（含 `OSID`）→ `POST /admin/api/cookies` 入库 → `POST /admin/api/cookies/<id>/check`，失败则 `DELETE` 回滚。原版已存在的数据目录与账号池原样复用，不覆盖、不重复下载。

## 2. 故障恢复与对账策略（Reconcile）

- **冷启动 / 重启电脑自愈**：插件加载时异步触发一次非阻塞 `ensureBackend()`；若首个请求先于后台拉起到达并遭遇 `ECONNREFUSED` / `unreachable`，`forwardManaged` 通过 single-flight 锁执行单次 `ensureBackend()` 后重试请求，避免并发请求拉起多个 `gemini-web2api-go.exe`。
- **陈旧 PID 对账**：`reconcilePid()` 核对 `backend.pid` 指向进程是否存活且端口监听正常；若进程已亡则清理陈旧 PID 后重新拉起；若端口已健康但 PID 缺失/不同（例如手工或原插件已启动），直接复用现有实例且不强杀。
- **只读数据隔离与成对一致性快照**：对**已有安装**的宿主机 `~/.local/share/magpie-gemini-web/`，快照读取与 `backend-manager` 全程零写入（仅首次安装且缺文件时 `ensureProvisioned` 可创建 `config.json`/`secrets.json`/二进制，已有文件绝不覆盖）。查询 `gemini.db` 额度窗口时使用 Node.js 内置 `node:sqlite`，按成对一致性快照协议执行：在 `.local/` 临时副本目录中只复制 `gemini.db` 与 `gemini.db-wal`（不复制 `-shm`，先复制 `gemini.db-wal` 再复制 `gemini.db`），只打开副本目录中的 `gemini.db`（`-shm`/`-wal` 仅允许生成在副本目录）；校验 WAL salt 与 `PRAGMA quick_check`/`integrity_check`，失败或 salt 不一致则整对重复制一次，仍失败则本轮不查额度、原样透传上游响应（fail open，禁止猜测窗口）；读取完毕删除整个副本目录。这是最佳努力快照，不声称与正在写入的 Go 进程线性一致。运行态 PID/锁/日志/临时副本全部落入 `.local/`，不污染宿主机目录。

## 3. 已知局限与冻结区

- **无原生 Function Calling**：Gemini 网页版底层仅支持提示词模拟工具调用，本插件只能做输出修复与连续重复拦截，无法改变上游模型本身的指令遵循上限；重度多文件代码重构仍建议走原生 FC 通道。
- **无服务端思考预算参数**：网页版不支持服务端 `thinking_budget` 截断，本插件的 `thinkingTimeoutMs` 与循环熔断属于客户端侧主动 `abort()`，上游服务端可能仍消耗本次请求的部分额度。
- **冻结区（不在本版本范围内）**：
  1. 不重写 Google Cookie/OSID/XSRF 逆向登录协议，不内置无痕浏览器抓包器（登录仍是「无痕窗口复制 cookie」由 `lib/login.mjs` 校验入库）。
  2. 不接管 AI Studio（`lib/studio.mjs`）通道，仅聚焦 Gemini Web（`18083`）链路。
  3. 不实现自动跟随上游的后台自动更新；仅做**一次性固定版本下载**（`lib/backend-release.json` 锁定 `4.35.0-magpie.1` + SHA-256），升级随插件发版。原版插件已装好的本机仍原样复用，不触发下载或覆盖；已有二进制哈希与清单不符时不替换，直接报 `provision stage: verify` 错误。
