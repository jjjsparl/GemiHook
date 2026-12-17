# Specification — magpie-gemini-shell

## 1. Shared Types（共享类型）

所有模块使用 Node.js `>=22` 原生 ESM（`.mjs`）与 JSDoc 类型契约，禁止跨模块隐式修改入参对象。

```ts
export interface PluginOptions {
  baseURL: string;            // 默认 "[http://127.0.0.1:18083/v1](http://127.0.0.1:18083/v1)"，仅允许 loopback 或显式合法 HTTP(S) URL
  manageBackend: boolean;     // 默认 true
  backendDataDir: string;     // 默认 "~/.local/share/magpie-gemini-web"（严格只读，禁止写入）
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
  apiKey: string;             // 来自 secrets.json，严禁写入日志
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
```

## 2. 模块契约

### 2.1 `lib/config.mjs`（配置与守卫）
- `requireCond(cond, msg)`：前置不变量守卫，不满足立即抛 `Error(msg)`。
- `normalizeBaseURL(raw)`：去尾斜杠、强制 `http:`/`https:` 协议；非法 URL 立即抛错。
- `parseOptions(raw = {})`：校验全部 `PluginOptions` 字段类型与数值边界，拒绝未知选项或越界数字（含 `thinkingTimeoutMs <= requestTimeoutMs` 不变量检查）。
- `readLocalBackendInfo(dataDir, runtimeDir = ".local")`：只读解析 `<dataDir>/config.json` 与 `<dataDir>/secrets.json`，将 `pidFile` 与 `lockFile` 绑定到 `<runtimeDir>`（确保与只读 `dataDir` 完全解耦），返回 `LocalBackendInfo`；缺失或 JSON 损坏时抛可读错误，且错误文本绝不包含 `apiKey`。

### 2.2 `lib/backend-manager.mjs`（18083 托管与对账）
- `probeHealth(origin, timeoutMs = 1500)`：探测 `GET <origin>/v1/models`（或根路径），连接可达返回 `true`，`ECONNREFUSED`/超时返回 `false`。
- `reconcilePid(info, probeFn, isAliveFn)`：
  1. 先探端口健康：若健康则直接复用现有实例并返回 `{ state: "reused" }`，绝不干扰或误杀已有进程。
  2. 若端口不健康且 `<runtimeDir>/backend.pid` 指向已亡进程：清理陈旧 PID 文件并返回 `{ state: "stale_cleaned" }`。
  3. 若端口不健康但 PID 指向进程仍存活（启动中或 Windows PID 复用）：等待短暂宽限窗口并二次探活；若仍不健康且非本插件活跃子进程则清理陈旧 PID 标记并交由 `ensureBackend` 拉起，绝不盲目强杀未知进程。
- `ensureBackend(info, deps)`：使用进程内 single-flight Promise 互斥锁 + `<runtimeDir>/backend.lock` 原子锁文件（`O_CREAT | O_EXCL`），确保并发冷启动最多触发一次 `spawn(binPath, args, { detached: true, stdio: "ignore" })`；写 `<runtimeDir>/backend.pid` 后轮询健康直至就绪（默认上限 15s），超时关闭本次拉起的子进程、清理 PID 与锁文件并抛错。全程不对 `backendDataDir` 执行任何写或删操作。

### 2.3 `lib/usage-limit.mjs`（账号额度耗尽 502→429、本地 IP 限流 `ip_slot_full` 归一化与成对一致性快照只读）
- `isUsageLimitHint(msg)`：匹配 `/no content frame|usage limit|quota|resource.?exhausted/i`（**注意**：不再把 `rate.?limit` 直接视为账号额度耗尽，避免与本地 IP 限流混淆）。
- `isIpSlotFullHint(status, bodyText)`：匹配 `status === 429` 且错误体含 `ip_slot_full`、`direct IP slot full`、`limit reached (configure proxies to scale)`、`本地 RPH 限额` 或 `本地 RPM 限额` 任一特征。
- `normalizeIpSlotFull(res, bodyText)`：`bodyText` 为调用方已从 `res.clone()` 读出的错误体，本函数不再二次消费 `res`。`Retry-After` 统一规则只有一句：上游 `Retry-After` 能解析成正整数秒或合法 HTTP-date 就原样透传，不再夹进 `[60,3600]`；缺失或非法时才用 `ipSlotFullRetryAfterMs`（默认 `900000ms` = 15 分钟；因生产报错为 RPH 每小时 80 窗口，60 秒回退会一分钟一撞使槽位更满）。`parseOptions` 仅校验 `ipSlotFullRetryAfterMs` 范围 `[1000, 3600000]`，禁止第二次夹紧。返回 HTTP `429`、`code: "ip_slot_full"`、`Retry-After` 头与中文可读提示（指明细为本地直连 IP 的 RPM/RPH 限额触发，可等冷却或配代理池扩容，不要重复重试）；不查询 `gemini.db`。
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
