# Specification — magpie-gemini-shell

## 1. Shared Types（共享类型）

所有模块使用 Node.js `>=22` 原生 ESM（`.mjs`）与 JSDoc 类型契约，禁止跨模块隐式修改入参对象。

```ts
export interface PluginOptions {
  baseURL: string;            // 默认 "[http://127.0.0.1:18083/v1](http://127.0.0.1:18083/v1)"，仅允许 loopback 或显式合法 HTTP(S) URL
  manageBackend: boolean;     // 默认 true
  backendDataDir: string;     // 默认 "~/.local/share/magpie-gemini-web"（既有安装只读：快照与 backend-manager 零写入；仅首次缺失文件时 provision 可创建，见 §2.9）
  runtimeDir: string;         // 默认 ".local"（插件自身运行态目录，存放 backend.pid 与锁文件）
  thinkingTimeoutMs: number;  // 默认 90000，合法范围 [5000, 600000]
  requestTimeoutMs: number;   // 默认 180000，合法范围 [10000, 600000]
  loopDetect: boolean;        // 默认 true
  loopWindowLines: number;    // 默认 12，滑动窗口行数 [4, 64]
  loopRepeatThreshold: number;// 默认 4，窗口内归一化行重复触发阈值 [2, 20]
  repairToolJson: boolean;    // 默认 true
  maxRepeatToolCalls: number; // 默认 3，连续相同工具调用上限 [1, 20]
  defaultEffort: "" | "low" | "medium" | "high"; // 默认 ""
  stripCitations: boolean;    // 默认 true
  allowTools: boolean;        // 默认 true
  allowImages: boolean;       // 默认 true
  ipSlotFullRetryAfterMs: number; // 默认 900000（15 分钟），仅在上游 429 ip_slot_full 的 Retry-After 缺失或非法时使用，parseOptions 校验 [1000, 3600000]
}

export interface LocalBackendInfo {
  origin: string;             // e.g. "[http://127.0.0.1:18083](http://127.0.0.1:18083)"
  baseURL: string;            // e.g. "[http://127.0.0.1:18083/v1](http://127.0.0.1:18083/v1)"
  configPath: string;         // <backendDataDir>/config.json（ensureBackend spawn 时传给 -config）
  apiKey: string;             // 来自 secrets.json，严禁写入日志
  adminToken?: string;        // 可选：secrets.json 含 adminToken 时读出（供 admin API 鉴权，严禁写入日志/错误）；旧 secrets 可能缺此项
  binPath: string;            // <backendDataDir>/bin/gemini-web2api-go.exe（只读可执行）
  pidFile: string;            // <runtimeDir>/backend.pid（落插件自身运行态目录，绝不写宿主机数据目录）
  lockFile: string;           // <runtimeDir>/backend.lock（跨进程互斥锁文件）
  dbPath: string;             // <backendDataDir>/gemini.db（严格只读）
}

export interface UsageWindow {
  name: string;               // "5 hours" | "7 days" | 其他窗口名
  used: number;               // 0..100
  resetsAt: string;           // ISO-8601 时间戳
}

export interface SseAbortEvent {
  code: "thinking_loop_detected" | "thinking_timeout";
  message: string;
  elapsedMs: number;
  repeatedLine?: string;
}

export interface ToolRepairOutcome {
  repaired: boolean;
  source: "tool_calls" | "content_fence" | "passthrough";
  toolCalls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

export interface RepeatGuardOutcome {
  triggered: boolean;
  repeatCount: number;
  signature: string;
  action: "pass" | "inject_stop_hint";
}

export interface ProvisionResult {
  installed: boolean;         // 本次是否新写入了二进制
  verified: boolean;          // 磁盘二进制 SHA-256 与固定清单一致
  version: string;            // 固定后端版本（如 "4.35.0-magpie.1"）
  binPath: string;            // <dataDir>/bin/gemini-web2api-go(.exe)
  createdConfig: boolean;     // 本次是否新建了 config.json
  createdSecrets: boolean;    // 本次是否新建了 secrets.json
}

export interface ParsedCookie {
  cookie: string;             // 规范化 "k=v; k=v" 头字符串
  authuser: number;           // 默认 0，范围 0..9
}

export interface LoginResult {
  id: number;                 // 后端账号池中的账号 id
  detail: string;             // 后端 check 返回的可读说明
}
```

## 2. 模块契约

### 2.1 `lib/config.mjs`（配置与守卫）
- `requireCond(cond, msg)`：前置不变量守卫，不满足立即抛 `Error(msg)`。
- `normalizeBaseURL(raw)`：去尾斜杠、强制 `http:`/`https:` 协议；非法 URL 立即抛错。
- `parseOptions(raw = {})`：校验全部 `PluginOptions` 字段类型与数值边界，拒绝未知选项或越界数字（含 `thinkingTimeoutMs <= requestTimeoutMs` 不变量检查）。
- `readLocalBackendInfo(dataDir, runtimeDir = ".local")`：先把 `dataDir`/`runtimeDir` 的 `~`（`~`、`~/…`）展开为 `os.homedir()`（`expandHome`），再只读解析 `<dataDir>/config.json` 与 `<dataDir>/secrets.json`，将 `pidFile` 与 `lockFile` 绑定到 `<runtimeDir>`（确保与只读 `dataDir` 完全解耦），返回 `LocalBackendInfo`；缺失或 JSON 损坏时抛可读错误，且错误文本绝不包含 `apiKey`。

### 2.2 `lib/backend-manager.mjs`（18083 托管与对账）
- `probeHealth(origin, timeoutMs = 1500)`：探测 `GET <origin>/v1/models`（或根路径），连接可达返回 `true`，`ECONNREFUSED`/超时返回 `false`。
- `reconcilePid(info, probeFn, isAliveFn)`：
  1. 先探端口健康：若健康则直接复用现有实例并返回 `{ state: "reused" }`，绝不干扰或误杀已有进程。
  2. 若端口不健康且 `<runtimeDir>/backend.pid` 指向已亡进程：清理陈旧 PID 文件并返回 `{ state: "stale_cleaned" }`。
  3. 若端口不健康但 PID 指向进程仍存活（启动中或 Windows PID 复用）：等待短暂宽限窗口并二次探活；若仍不健康且非本插件活跃子进程则清理陈旧 PID 标记并交由 `ensureBackend` 拉起，绝不盲目强杀未知进程。
- `ensureBackend(info, deps)`：使用进程内 single-flight Promise 互斥锁 + `<runtimeDir>/backend.lock` 原子锁文件（`O_CREAT | O_EXCL`），确保并发冷启动最多触发一次 `spawn(binPath, args, { detached: true, stdio: "ignore", cwd: <dataDir>, env: { ...process.env, API_KEY, ADMIN_TOKEN } })`。`args = ["-config", <dataDir>/config.json, "-db", <dataDir>/gemini.db]`（`deps.args` 可覆盖）；`API_KEY`/`ADMIN_TOKEN` 取自 `info.apiKey`/`info.adminToken`（缺省不设）——不传的话 Go 后端会退回读 `gemini.db` kv 表的旧 key 并监听默认 8083/./data，导致 18083 探活永远失败；写 `<runtimeDir>/backend.pid` 后轮询健康直至就绪（默认上限 15s），超时关闭本次拉起的子进程、清理 PID 与锁文件并抛错。全程不对 `backendDataDir` 执行任何写或删操作。

### 2.3 `lib/usage-limit.mjs`（账号额度耗尽 502→429、本地 IP 限流 `ip_slot_full` 归一化与成对一致性快照只读）

- `fetchBackendSlotUsage({origin, adminToken, fetchFn, timeoutMs})`：读后端 `/admin/api/usage` 的 `items[]`（`name`/`rph`/`limit_rph`/`rpm`/`limit_rpm`），为每个槽生成 `aside:true` 窗口 `本机 IP 槽 RPH/RPM（name）`，`used = rph/limit_rph*100`（一位小数），`display` 形如 `rph/limit_rph 每小时|每分钟 · 非账号额度`；非 200 / 异常返回 null。`auth.usage()` 经 `deps.slotReader` 注入或直接用 `info.origin`+`adminToken` 调它，把结果追加到 `windows`（失败不致命、不阻断额度卡）；`aside` 窗口只上卡片、不进智能路由，明确区别于 Google 账号额度。
- `isUsageLimitHint(msg)`：匹配 `/no content frame|usage limit|quota|resource.?exhausted/i`（**注意**：不再把 `rate.?limit` 直接视为账号额度耗尽，避免与本地 IP 限流混淆）。
- `isIpSlotFullHint(status, bodyText)`：匹配 `status === 429` 且错误体含 `ip_slot_full`、`direct IP slot full`、`limit reached (configure proxies to scale)`、`本地 RPH 限额` 或 `本地 RPM 限额` 任一特征。
- `normalizeIpSlotFull(res, bodyText)`：`bodyText` 为调用方已从 `res.clone()` 读出的错误体，本函数不再二次消费 `res`。`Retry-After` 统一规则只有一句：上游 `Retry-After` 能解析成正整数秒或合法 HTTP-date 就原样透传，不再夹进 `[60,3600]`；缺失或非法时才用 `ipSlotFullRetryAfterMs`（默认 `900000ms` = 15 分钟；因生产报错为 RPH 每小时 80 窗口，60 秒回退会一分钟一撞使槽位更满）。`parseOptions` 仅校验 `ipSlotFullRetryAfterMs` 范围 `[1000, 3600000]`，禁止第二次夹紧。返回 HTTP `429`、`code: "ip_slot_full"`、`Retry-After` 头与中文可读提示（说明是后端对本地直连 IP 设的 RPM/RPH 请求槽已满、默认每小时 80 次，明确不是 Google 账号额度用完，并给出等待冷却 / 换 VPN 节点 / 调后端 config.json 的 per_ip_rph / 加代理池等规避手段，提醒重复重试只会更快撞满）；不查询 `gemini.db`。
- `readUsageWindows(dbPath, accountMeta, runtimeDir)`：使用 Node.js 内置 `node:sqlite` 读取 `gemini.db` 账号池（零第三方依赖）。**成对一致性快照只读协议**（不是“复制两个文件就声称一致”）：
  1. 在 `<runtimeDir>` 下新建一次性临时副本目录；**只复制 `gemini.db` 与 `gemini.db-wal`，不复制 `-shm`**；**先复制 `gemini.db-wal`，再复制 `gemini.db`**。
  2. 只打开副本目录中的 `gemini.db` 副本；`-shm`/`-wal` 只允许由 SQLite 在副本目录生成，宿主机 `backendDataDir` 绝对零写入。
  3. 打开后校验：若存在 WAL 则校验副本的 WAL salt 与副本头一致，并执行完整性检查（`PRAGMA quick_check` / `integrity_check`），再读取账号窗口。
  4. 副本打开失败、salt 对不上或完整性检查不通过 → 清理副本目录后**整对重新复制一次并重试**；仍失败则本轮不查额度，原样透传上游响应（**fail open**），禁止猜一个窗口。
  5. 读取完毕后（无论成败）**整个副本目录删除**，不残留副本及 `-shm`/`-wal`。
  6. 明确契约边界：这是**最佳努力快照**，不声称与正在写入的 Go 进程线性一致；也不使用 `immutable=1`（会漏掉 WAL 中最新额度）或直接 `mode=ro` 打开宿主机库（会在宿主机目录生成 `-shm`/`-wal`）。
- `maybeConvertUsageLimit(res, getAuth, reader)`：统一处理两类错误；先以 `requireCond(!res.bodyUsed, ...)` 做前置守卫（若响应体已被消费，禁止调用 `clone()`，直接原样返回 `res` 交下游处理）；未消费时通过 `res.clone().text()` 读取错误体，确保决定原样透传时返回给下游的 `res` 保持 `bodyUsed === false`：
  1. `isIpSlotFullHint` 命中 → 走 `normalizeIpSlotFull(res, bodyText)` 返回 `code: "ip_slot_full"` 的 429（不查库）。
  2. `status === 502` 且 `isUsageLimitHint` 命中 → 走 `readUsageWindows` 成对一致性快照查窗口；若快照读取或完整性校验重试后仍失败则 fail open 原样返回 `res`；若存在 `used >= 100` 窗口 → 取最晚 `resetsAt` 窗口，返回 HTTP `429`、`code: "usage_limit_reached"`、`Retry-After >= 60` 与 `Asia/Shanghai` 中文重置时间。
  3. 其余响应原样返回 `res`。

### 2.4 `lib/cite.mjs`（引用剥离与晚到推理清理）
- `stripCites(text)`：剥离 `[cite: ...]` 与残缺引用尾缀，保留普通文本与合法 JSON 结构。
- `citeStream(body, opts)` & `citeJSON(text)`：对 SSE `content` / `reasoning_content` / `reasoning` / `tool_calls[].function.arguments` 流式剥离引用标记，并在正文出现前释放暂存推理尾。
- `dropLateReasoning(body)`：一旦某 choice 已输出非空 `content` 或 `tool_calls`，丢弃后续到达的 `reasoning` / `reasoning_content` 字段。

### 2.5 `lib/sse-guard.mjs`（思考循环检测与超时熔断）
- **状态机契约**：
  - `PRE_HEADER`：上游尚未返回 HTTP 响应头/首字节前即超时（受 `requestTimeoutMs` 约束）或连接出错 → 直接返回标准 HTTP `504` / `502` OpenAI Error JSON，不进入流式阶段。
  - `STREAMING_THINKING`：已向客户端发送 HTTP `200 text/event-stream`，正在接收 `reasoning` / `reasoning_content` 或空心跳但尚无任何非空 `content` 或 `tool_calls`：
    - 看门狗计时达 `thinkingTimeoutMs` → 立即 `upstreamController.abort()`，向流内输出可读错误 chunk（含 `[thinking_timeout]`）+ `finish_reason: "stop"` + `data: [DONE]` 后优雅关闭流。
    - 滑动窗口（最近 `loopWindowLines` 条非空归一化推理行）内同一行出现次数 `>= loopRepeatThreshold` → 立即 `upstreamController.abort()`，向流内输出可读错误 chunk（含 `[thinking_loop_detected]`）+ `finish_reason: "stop"` + `data: [DONE]` 后优雅关闭流。
  - `STREAMING_CONTENT`：一旦收到首个非空 `content` 或 `tool_calls` 增量，停止思考超时看门狗与推理循环熔断，进入正常透传（后续单次 chunk 读空闲仍受 `requestTimeoutMs` 保护）。

### 2.6 `lib/tool-repair.mjs`（双层工具 JSON 修复）
- 第一层：拦截 `tool_calls[].function.arguments`，剥离残留 `[cite: n]` 标记，修复尾部多余逗号、缺失闭合引号/花括号/方括号，保证 `JSON.parse()` 通过。
- 第二层：当上游 Go 未能解析而回落为 `content` 里的 ```` ```tool_call ... ``` ```` 围栏文本时，提取并修复 JSON，转换为标准 OpenAI `tool_calls` 结构、清空原围栏文本，并将对应 choice 的 `finish_reason` 改写为 `"tool_calls"`（避免客户端因 `"stop"` 跳过工具执行）。
- 流式收敛：在收到上游（或 `sse-guard` 熔断注入的）`data: [DONE]` 或流结束信号时，必须立即刷新（flush）任何暂存缓冲，禁止丢尾。
- 不可修复兜底：对彻底损坏无法修复的载荷保留原文并标记 `repaired: false`，严禁抛未捕获异常导致整个流崩溃。

### 2.7 `lib/repeat-guard.mjs`（连续重复调用守卫）
- 扫描 `body.messages` 末尾连续的 `assistant(tool_calls)` → `tool` 回合；单条 `assistant` 含多个并行 `tool_calls` 时，将其按 `(name, canonicalJson(arguments))` 排序后拼接为该回合的规范签名；若历史 `arguments` 非合法 JSON，则退化为去空白后的原始字符串参与签名，不抛异常。
- 连续相同签名次数 `>= maxRepeatToolCalls` 时，在请求体末尾追加一条系统收尾约束（不可变返回新 `messages` 数组，不修改调用方原引用），返回 `{ triggered: true, repeatCount, action: "inject_stop_hint" }`。
- 前置开关校验：当 `allowTools === false` 且请求携带非空 `tools` 时返回 HTTP `400`；当 `allowImages === false` 且请求 `messages` 携带图片内容块（`image_url`）时返回 HTTP `400`。

### 2.8 `lib/forward.mjs` & `./index.mjs`（转发编排与插件注册）
- `forwardManaged`：应用 `defaultEffort`（仅当请求未显式指定 `reasoning_effort`）、执行 `repeat-guard` 与 `allowTools`/`allowImages` 校验、转发至 `18083`；命中 `unreachable` 且 `manageBackend === true` 时触发单次 `ensureBackend` 并重试；串联 `maybeConvertUsageLimit` 与 `sse-guard → cite → dropLateReasoning → tool-repair` 管线。
- `./index.mjs`：导出 `GeminiWebShellPlugin`（及默认导出），向 Magpie 注册 `provider.id = "gemini-web"`、`models`、`auth`（复用本地 18083 key）与 `usage` 卡片，启动时非阻塞预热 `ensureBackend()`。

### 2.9 `lib/provision.mjs`（新机后端自举：下载校验 + 数据目录初始化）
让**没装过原版插件的商店新用户**也能开箱即用：在 `backendDataDir` 不存在/缺文件时自动补齐，然后交给 `backend-manager` 托管启动。
- `BACKEND_RELEASE`（`lib/backend-release.json`，随包携带的固定清单）：`version`、`repository`、`tag`、`binaries`（`darwin-arm64` / `darwin-x64` / `linux-x64` / `linux-arm64` / `win32-x64` / `win32-arm64` 各自 `asset` + `sha256`），固定版本 `4.35.0-magpie.1`（与原版插件编译产物一致，来源 `BUKOWSKIREAL/magpie-gemini-web` release `backend-v4.35.0-magpie.1`）。
- `sha256File(path)`：流式/一次性 `createHash("sha256")` 计算文件哈希（64 位小写 hex）。
- `binaryAsset(platform, arch, manifest)`：返回 `{ url, sha256, asset }`；不支持的平台对立即抛可读错误（含可用平台列表）。
- `ensureProvisioned(dataDir, options = {})`：先把 `~` 展开为 `os.homedir()`，幂等，**只操作 `dataDir`**（这是新机首次安装，允许写入；已有文件一律不覆盖）：
  1. **先只读预检**：若 `config.json`、`secrets.json` 与二进制三者均存在且有效（配置 host/port 合法、secrets 有 apiKey、二进制 SHA-256 匹配清单）→ 直接返回 `{ installed: false, verified: true, createdConfig: false, createdSecrets: false }`，**不执行任何 `mkdirSync`/`chmod`/写入**。否则 `mkdirSync(dataDir, { recursive: true, mode: 0o700 })` 与 `dataDir/bin`（仅在 dataDir 或 bin 尚不存在时创建）。
  2. `config.json` 不存在 → 写入 `{ host: "127.0.0.1", port: 18083, log_requests: false, multi_turn: false, temporary_chat: true, strict_model: true }`（`createdConfig: true`）；已存在 → 只读解析校验（host 非 `127.0.0.1` / port 非法 → 抛错，不擅自改写；缺失 `strict_model` 等字段不作要求）。
  3. `secrets.json` 不存在 → 生成 `{ apiKey: "gw_" + randomBytes(32).hex, adminToken: randomBytes(32).hex }`，`mode: 0o600` 写入（`createdSecrets: true`）；已存在 → 只读校验 `apiKey` 为非空字符串即视为可用（`adminToken` 可选，缺失时为 undefined），绝不覆盖已有文件。
  4. 二进制 `bin/gemini-web2api-go(.exe)`：存在且 `sha256File` 等于清单 → 通过（`installed: false, verified: true`）；**已存在但哈希不符 → 绝不替换，直接抛 `provision stage: verify` 可读错误**（保留旧文件原样）；不存在 → 用 `options.fetchFn ?? fetch`（带 `AbortSignal.timeout(options.downloadTimeoutMs ?? 120000)`）下载到 `bin/*.tmp-<random>`，先校验 HTTP 2xx 与 SHA-256，哈希不符/非 2xx/超时 → 删除临时文件并抛可读错误（不留半截文件、不碰已有文件）；通过后 `renameSync` 原子落盘 + `chmod 0o700`（`installed: true, verified: true`）。**已有 `config.json`、`secrets.json`、二进制三者齐全且有效时，`ensureProvisioned` 对 `dataDir` 零写入**（只读检查）。
  5. 任一步失败 → 本轮新创建的 `config.json`/`secrets.json` 保留（无害且幂等），抛带阶段信息（`provision stage: config|secrets|download|verify`）的错误；错误信息绝不含 `apiKey`/`adminToken`。
  6. 返回 `ProvisionResult`。
- `readLocalBackendInfo` 需要能读 `adminToken`：`LocalBackendInfo` 增加可选 `adminToken` 字段（`secrets.json` 含 `adminToken` 时读出，缺失不报错、为 undefined；用于 admin API 鉴权；绝不允许出现在错误消息或日志里）。登录流程拿不到 `adminToken` 时返回脱敏的「secrets.json 缺少 adminToken，请在 18083 admin 页管理」可读错误，禁止自动改写 secrets.json。
- 插件启动入口（`./index.mjs`）：当 `manageBackend === true` 且 `readLocalBackendInfo` 失败（`config.json`/`secrets.json` 不存在）→ 先异步非阻塞 `ensureProvisioned(backendDataDir, …)`，成功后重新读取 info 并 `ensureBackend`；不阻塞插件对象返回。`config.json` 存在但内容损坏 → 不自动覆盖，日志报脱敏后的可读错误。

### 2.10 `lib/login.mjs` + `./index.mjs` auth（零配置首启登录）
- `parseCookieInput(input)`：接受 (a) 完整 Cookie 请求头（可带 `cookie:` 前缀、首尾引号）、(b) DevTools Application 面板逐行 tab 分隔（name, value, domain, …，只保留 `google.com` / `gemini.google.com` 域）、(c) Cookie-Editor 风格 JSON 数组 `[{name,value,domain}]`、(d) `{cookie, authuser}` 对象；返回 `ParsedCookie`。
  - 必须含 `REQUIRED_COOKIES = ['SID','HSID','SSID','APISID','SAPISID','__Secure-1PSID','OSID']`，缺任一项抛可读错误并列出缺失项（中文提示：从 Network 面板复制 gemini.google.com 请求的完整 cookie 行）；cookie 名须匹配 `/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/`，值不得含控制字符或 `;`；同名取第一个；`authuser` 默认 0，仅接受 `0..9` 整数或数字字符串（`/u/N/app` 的 N），非法抛错。
  - 规范化输出 `k=v; k=v`；错误消息绝不包含 cookie 值。
- `adminCall(origin, adminToken, method, path, body, options)`：`Authorization: Bearer <adminToken>`，`AbortSignal.timeout(options.timeoutMs ?? 60000)`，返回解析后的 JSON；HTTP 非 2xx → 抛带后端 `error` 字段的可读错误；超时 → 抛「后端 N 秒内没完成检测，多半连不上 Google」；`adminToken` 不得出现在错误消息中。
- `importCookie(origin, adminToken, parsed, options = {})` → `POST <origin>/admin/api/cookies`，body `{ label: options.label ?? "Magpie <YYYY-MM-DD>", cookie: parsed.cookie, note: "Added by Magpie one-click setup", authuser: parsed.authuser }`；必须拿到整数 `id`（否则抛错）；随后 `POST <origin>/admin/api/cookies/<id>/check`；check 失败/`ok !== true`/抛错 → 尽力 `DELETE <origin>/admin/api/cookies/<id>` 回滚，再抛可读原因（保留 `detail`）。**DELETE 失败不得盖住原始 check 原因**：错误消息 = 脱敏后的原 check 原因 + `; rollback failed`；所有错误消息先剔除 cookie 值、`adminToken` 与 `apiKey`。成功返回 `LoginResult`。
- `./index.mjs` auth 增补（保留现有 `api` 方法）：
  1. **oauth「一键配置本地 Gemini Web（推荐）」**：`prompts` 为 `[{ type:"text", key:"authuser", placeholder:"0" }]`（可选账号索引）；`authorize(inputs)`：**整个 authorize 包在 try/catch 内，任何异常都返回 `{ type:"failed", error: 脱敏后的可读消息 }`，绝不把含密钥/原始异常对象抛给 Magpie**；若 `manageBackend` → `await ensureProvisioned`（下载带 `downloadTimeoutMs`，默认 120s 上限）+ `await ensureBackend`（受 `readyTimeoutMs` 15s 上限）+ 重新读取 info，**authorize 总时限 ≤ 180s**；超时/失败返回 `{ type:"failed", error }` 让用户重试而非卡死 10 分钟连接。成功返回 `{ url: "https://gemini.google.com/app", method: "code", instructions: 中文无痕窗口取 Cookie 步骤（含必须含 OSID、直接关闭无痕窗口不要点退出登录）, callback(code) { parseCookieInput(code) → importCookie → 返回 { type:"success", key: info.apiKey, metadata: { baseURL, account: id, email? } } ；任何失败返回 { type:"failed", error: 脱敏后的可读消息 } } }`。
  2. **api「连接已有后端（地址 + API key）」**：authorize 返回 `{ type:"success", key: inputs.key, metadata:{ baseURL: normalizeBaseURL(inputs.baseURL || 选值) } }`。
  3. 保留现有「连接本地 Gemini Web（API key）」api 方法（读取本地 secrets 的 apiKey）。
  4. 新增的 `oauth`/`api` 方法不得阻塞；`loader`/`usage`/`models` 行为不变。

### 2.11 上架打包（`./package.json`、`./README.md`、`./LICENSE`）
- `package.json`：`name: "magpie-gemini-shell"`、`version: 0.2.0`、去掉 `"private": true`、补 `description`、`license: "MIT"`、`keywords`（`magpie-plugin`/`magpie`/`gemini`/`gemini-web`）、`repository`、`homepage`、`bugs`、`files`（`index.mjs`、`lib/`、`README.md`、`LICENSE`）、`engines.node >=22`、`scripts`（`test`、`field-verify`、`check`）、`magpie.icon`。**零 dependencies** 红线不变。
- `README.md`：中文为主（可含简短英文节），包含：功能概览、安装（Magpie 插件市场搜索 `magpie-gemini-shell` 或本地 `.tgz` 安装）、首次使用三步（自动下载后端 → 无痕窗口复制 cookie 一键登录 → 选模型）、配置项表（与 §1 PluginOptions 一一对应）、已知局限（无原生 FC、无服务端 thinking budget）、安全说明（cookie 只存本机 `~/.local/share/magpie-gemini-web`，不透明上报）、致谢原版 `magpie-gemini-web`（MIT）。
- `LICENSE`：MIT，含 `Powered by Alma` 徽章不得写进 LICENSE；README 文末按品牌约定附 `[![Powered by Alma](https://alma.now/badge.svg)](https://alma.now)`。
- 新代码文件属于 `lib/` 核心：需同步登记进 `docs/contract.toml` `[structure].core_whitelist` 并调整 `max_core_lines`（现有 8 文件实测 1436 行，新增 `provision.mjs`、`login.mjs` 预算共 ≤700 行 → 上限 ≈2136，取整 `max_core_lines = 2200`；`lib/backend-release.json` 为数据清单不列入 `core_whitelist`、不计入核心行数）。

## 3. 契约指标公式（与 `docs/contract.toml` 一一对应）

离线验收套件（`test/field-verify.mjs`）输出 `.local/field-metrics.json`，各项指标严格按以下公式计算：

- `sample_count`：定义 = 离线故障注入矩阵执行的总用例数（覆盖循环推理、思考超时、502 满额、429 ip_slot_full 归一化、成对快照 fail-open、畸形工具 JSON、重复调用、18083 自愈与宿主机零写 8 类场景）。
- `loop_abort_rate`：公式 = `aborted_loop_cases / total_loop_cases`（循环推理样本中被主动熔断且未拖至 180s 的比例，要求 `== 1.0`）。
- `thinking_timeout_abort_rate`：公式 = `aborted_timeout_cases / total_timeout_cases`（纯心跳/思考超时样本在 `thinkingTimeoutMs` 容差内主动熔断的比例，要求 `== 1.0`）。
- `tool_repair_success_rate`：公式 = `repaired_valid_tool_cases / total_repairable_malformed_tool_cases`（仅以可修复畸形样本为分母，计算带引用标记/截断/尾逗号的 `tool_call` 及围栏回落样本修复后通过 `JSON.parse` 的比例，要求 `== 1.0`；不可修复损坏样本单独校验非崩溃保底透传且 `repaired === false`，不计入该分母）。
- `repeat_guard_block_rate`：公式 = `blocked_repeat_cases / total_repeat_cases`（达到 `maxRepeatToolCalls` 阈值的样本成功注入收尾约束的比例，要求 `== 1.0`）。
- `usage_429_conversion_rate`：公式 = `converted_429_cases / total_quota_502_cases`（窗口 100% 且 502 空帧样本转为带 `Retry-After` 的 429 的比例，要求 `== 1.0`）。
- `ip_slot_429_normalize_rate`：公式 = `normalized_ip_slot_cases / total_ip_slot_429_cases`（上游 `429 ip_slot_full` / `direct IP slot full` 样本被归一化为带 `code: "ip_slot_full"`、`Retry-After` 与中文提示的 429 且不误查 `gemini.db` 的比例，要求 `== 1.0`）。
- `snapshot_fail_open_rate`：公式 = `fail_open_passthrough_cases / total_corrupt_snapshot_cases`（成对快照首次抽取人为损坏 salt/完整性、重试复制后仍失败时，本轮不查额度且原样透传上游响应、不猜测窗口、并清理副本目录的用例比例，要求 `== 1.0`）。
- `host_zero_write_drift`：公式 = `host_dir_mutation_count`（成对快照读取全过程对宿主机 `backendDataDir` 的文件/目录改动次数，含生成 `-shm`/`-wal` 或写 `backend.pid`/`backend.lock`，要求 `== 0`）。
- `backend_single_instance_drift`：公式 = `abs(actual_spawn_count - expected_spawn_count)`（并发冷启动请求下实际拉起进程数与期望值 `1` 的偏差，要求 `== 0`）。
- `pid_reconcile_drift`：公式 = `stale_pid_leftover_count`（陈旧 PID 对账后残留无效 PID 文件、误杀健康实例或对 `backendDataDir` 产生写操作的次数，要求 `== 0`）。
- `provision_hash_reject_rate`：公式 = `hash_rejected_cases / total_bad_download_cases`（下载内容与固定清单 SHA-256 不符或 HTTP 非 2xx 时，拒绝落盘、不覆盖旧二进制、清理临时文件并抛可读错误的比例，要求 `== 1.0`）。
- `login_rollback_rate`：公式 = `rolled_back_cases / total_failed_check_cases`（cookie 入库后 `check` 返回 `ok:false` 或抛错时，调用 `DELETE /admin/api/cookies/<id>` 回滚并抛脱敏错误的比例，要求 `== 1.0`；含 DELETE 自身失败时错误消息仍保留原始 check 原因并追加 `rollback failed` 的用例）。
