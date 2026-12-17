# magpie-gemini-shell 实施计划（Aplan 定稿 DAG）

> SSOT：`docs/architecture.md`、`docs/spec.md`、`docs/contract.toml`、`AGENTS.md`。本计划已锁定全部架构裁决（SSE 流内优雅终止、双层工具 JSON 修复、本地 18083 托管与 `node:sqlite` 成对快照只读 `gemini.db`、运行态 PID/锁落 `.local/`、`429 ip_slot_full` 归一化与 15 分钟缺失回退、纯离线故障注入验收）。

## Wave 1 — 脚手架与脱敏离线夹具

- [x] **T-00 项目脚手架、Makefile 验证入口与脱敏真实夹具**
  - **改动**：创建 `package.json`（ESM `type: "module"`、`engines.node >= 22`、Magpie icon 与元数据）、`Makefile`（封装各模块 `node --test` 与 `field-verify` 目标）、`.gitignore`（忽略 `.local/`、`archive/`、`*.tgz`、`node_modules/`），并落盘脱敏离线夹具 `tests/fixtures/real/malformed-tool-calls.json`（≥6 条：含 `[cite: n]` 污染、尾逗号、未闭合引号/括号、围栏回落与不可修复损坏载荷）与 `tests/fixtures/real/sse-fault-streams.json`（≥6 条：含正常流、推理循环流、静默心跳超时流、晚到推理流）。预估 180 行。
  - **依赖**：无
  - **阅读**：`AGENTS.md`、`docs/contract.toml`
  - **验证**：`make check-scaffold`；断言：① `package.json` 合法且 `type === "module"`；② 两份夹具 JSON 均通过解析、各含 ≥6 条样本且零真实 Cookie/API Key；③ `.gitignore` 覆盖 `.local/` 与 `archive/`。

## Wave 2 — 核心无状态模块与流式治理（并行 x4）

- [ ] **T-01 配置校验守卫与宿主机后端元数据只读解析**
  - **改动**：创建 `lib/config.mjs` 与 `test/config.test.mjs`，实现 `requireCond`、`normalizeBaseURL`、`parseOptions`（全字段类型与数值区间校验，含 `runtimeDir`、`thinkingTimeoutMs <= requestTimeoutMs`、`maxRepeatToolCalls`、`defaultEffort`、`allowImages`、`ipSlotFullRetryAfterMs` 范围 `[1000, 3600000]` 默认 `900000` 且禁止二次夹紧）及 `readLocalBackendInfo`（只读解析 `config.json` 与 `secrets.json`，将 `pidFile`/`lockFile` 绑定到 `runtimeDir`，脱敏报错）。预估 210 行。
  - **依赖**：`T-00`
  - **阅读**：`docs/spec.md`、`AGENTS.md`
  - **验证**：`make test-config`；断言：① 默认选项完整（`ipSlotFullRetryAfterMs === 900000`）、`baseURL` 归一化为 `http://127.0.0.1:18083/v1` 且 `pidFile`/`lockFile` 均位于 `.local/`；② 非法协议、未知字段、`thinkingTimeoutMs > requestTimeoutMs` 或 `ipSlotFullRetryAfterMs` 越界立即抛错；③ `secrets.json` 损坏或缺失时报错信息绝不包含密钥片段。

- [ ] **T-02 引用标记流式剥离与晚到推理丢弃**
  - **改动**：创建 `lib/cite.mjs` 与 `test/cite.test.mjs`，实现 `stripCites`、`CiteFilter`、`citeStream`、`citeJSON` 与 `dropLateReasoning`（在正文输出前释放暂存推理尾，正文开始后丢弃晚到 `reasoning` / `reasoning_content`）。预估 260 行。
  - **依赖**：`T-00`
  - **阅读**：`docs/spec.md`、`docs/architecture.md`
  - **验证**：`make test-cite`；断言：① 跨 chunk 拆分的 `[cite: n]` 被完整剥离且不损伤正文与 JSON 参数；② 首个非空 `content` 到达前暂存推理尾先于正文释出；③ 正文输出后到达的晚到推理 chunk 被静默过滤，不影响 `finish_reason` 与 `[DONE]`。

- [ ] **T-03 SSE 思考超时看门狗与推理循环滑动窗口治理**
  - **改动**：创建 `lib/sse-guard.mjs` 与 `test/sse-guard.test.mjs`，实现 `PRE_HEADER`（HTTP 响应头/首字节发送前受 `requestTimeoutMs` 约束）/ `STREAMING_THINKING` / `STREAMING_CONTENT` 状态机、推理滑动窗口重复检测（`loopWindowLines` / `loopRepeatThreshold`）与 `thinkingTimeoutMs` 看门狗；流内触发时立即中止上游连接，输出含 `[thinking_loop_detected]` 或 `[thinking_timeout]` 的可读 chunk、`finish_reason: "stop"` 与 `data: [DONE]` 后关闭流。预估 280 行。
  - **依赖**：`T-00`
  - **阅读**：`docs/spec.md`、`tests/fixtures/real/sse-fault-streams.json`
  - **验证**：`make test-sse-guard`；断言：① 正常思考后转正文的流完整透传且计时器归零不误伤长正文；② 推理循环流在达到阈值后立刻中止上游并优雅下发 `[DONE]`；③ 纯心跳无正文流在 `thinkingTimeoutMs` 容差内主动终止并返回可读提示；④ 首字节/响应头到达前超时直接返回 `PRE_HEADER` 错误信号。

- [ ] **T-04 双层工具调用 JSON 修复与围栏回落转换**
  - **改动**：创建 `lib/tool-repair.mjs` 与 `test/tool-repair.test.mjs`，实现第一层 `tool_calls[].function.arguments` 修复（去 `[cite: n]`、去尾逗号、补全闭合引号/括号）与第二层 `content` 内 `tool_call` 代码围栏提取转换（同步将 `finish_reason` 改写为 `"tool_calls"`），支持非流式 JSON 与 SSE 流式在收到 `[DONE]` 时刷出暂存缓冲。预估 250 行。
  - **依赖**：`T-00`
  - **阅读**：`docs/spec.md`、`tests/fixtures/real/malformed-tool-calls.json`
  - **验证**：`make test-tool-repair`；断言：① 带 `[cite: n]`、尾逗号或截断右括号的参数修复后均通过 `JSON.parse`；② `content` 中原始 `tool_call` 围栏正确转为标准 `tool_calls`、清空围栏原文且 `finish_reason === "tool_calls"`；③ 彻底损坏无法修复的载荷原样保底透传且标记 `repaired: false`，收到 `[DONE]` 时不丢尾且不抛未捕获异常。

## Wave 3 — 重复守卫、18083 托管与 429 额度转换（并行 x3）

- [ ] **T-05 连续重复工具调用守卫与能力开关校验**
  - **改动**：创建 `lib/repeat-guard.mjs` 与 `test/repeat-guard.test.mjs`，扫描 `messages` 末尾连续 `assistant(tool_calls)` 签名（多并行调用按 `(name, canonicalJson)` 排序拼接，非合法 JSON 参数退化为去空白原串），达到 `maxRepeatToolCalls` 时不可变追加收尾系统约束；并实现 `allowTools === false` 与 `allowImages === false` 的 HTTP `400` 校验辅助。预估 190 行。
  - **依赖**：`T-00`
  - **阅读**：`docs/spec.md`、`docs/architecture.md`
  - **验证**：`make test-repeat-guard`；断言：① 参数键序不同或并行顺序不同的连续调用计为同一签名，达到 3 次时注入收尾提示；② 中间插入不同工具或非合法 JSON 参数时正确重置或降级不抛错；③ `allowTools=false` 携 `tools` 或 `allowImages=false` 携 `image_url` 返回 400，且不修改原 `messages` 引用。

- [ ] **T-06 本地 18083 后端进程托管与 PID 对账**
  - **改动**：创建 `lib/backend-manager.mjs` 与 `test/backend-manager.test.mjs`，实现 `probeHealth`、`reconcilePid`（先探活复用、陈旧 PID 清理、端口不健康但 PID 存活时宽限二次探活且不误杀）与 `ensureBackend`（进程内 single-flight 互斥锁 + `<runtimeDir>/backend.lock` 原子锁文件、`detached: true` 拉起 `gemini-web2api-go.exe`、写 `<runtimeDir>/backend.pid`、就绪轮询与超时清理，绝不写 `backendDataDir`）。预估 270 行。
  - **依赖**：`T-01`
  - **阅读**：`docs/spec.md`、`lib/config.mjs`
  - **验证**：`make test-backend-manager`；断言：① 18083 已健康时直接复用，0 次 spawn 且不误杀现有进程；② 5 个并发冷启动请求经 single-flight 与原子锁仅触发 1 次 spawn 且对 `backendDataDir` 零写入；③ 陈旧 PID 或 PID 存活但端口宽限后仍不可达时安全对账并拉起，就绪超时则清理本次子进程、PID 与锁文件。

- [ ] **T-07 额度耗尽 502 空帧、本地 IP 限流 429 归一化与成对快照只读窗口查询**
  - **改动**：创建 `lib/usage-limit.mjs` 与 `test/usage-limit.test.mjs`，实现 `isUsageLimitHint`（不再把 `rate.?limit` 误判为账号额度耗尽）、`isIpSlotFullHint`、`normalizeIpSlotFull`（处理上游 `429` 含 `ip_slot_full` / `direct IP slot full` / `limit reached (configure proxies to scale)` / 中文 `本地 RPH 限额`、`本地 RPM 限额`，接收调用方已读出错误体不二次消费 `res`；规则：上游 `Retry-After` 能解析成正整数秒或合法 HTTP-date 就原样透传，不再夹进 `[60,3600]`，缺失或非法时才用 `ipSlotFullRetryAfterMs`（默认 900000ms=15 分钟），`parseOptions` 仅校验 `[1000, 3600000]` 禁止二次夹紧；返回 `code: "ip_slot_full"` 与可读中文提示且不查库）、基于内置 `node:sqlite` 的成对一致性快照只读接口 `readUsageWindows`（在 `runtimeDir` 临时副本目录只复制 `gemini.db-wal` 与 `gemini.db`、不复制 `-shm`，先复制 wal 再复制 db；只打开副本，`-shm`/`-wal` 仅允许生成在副本目录；校验 WAL salt 与完整性检查；打开失败、salt 不一致或完整性不通过时清理后整对重复制一次；仍失败则本轮不查额度、原样透传上游响应 fail open，禁止猜窗口；读完整目录删除；不声称与正在写入的 Go 进程线性一致）与 `maybeConvertUsageLimit`（先 `requireCond(!res.bodyUsed, ...)` 前置守卫，已消费则禁止 clone 原样返回；未消费时以 `res.clone().text()` 读取错误体，先归一化 `ip_slot_full` 429，再处理 502 命中限额走成对快照查窗口，窗口满 100% 转 HTTP `429`、`code: "usage_limit_reached"`、`Retry-After >= 60` 与 `Asia/Shanghai` 中文重置时间，快照重试后仍失败则 fail open 原样透传）。预估 300 行。
  - **依赖**：`T-01`
  - **阅读**：`docs/spec.md`、`lib/config.mjs`
  - **验证**：`make test-usage-limit`；断言：① 502 + `no content frame` 且 5h/7d 窗口为 100% 时返回 429、有效 `Retry-After` 及中文重置时间；② 多窗口同时满额时取最晚 `resetsAt`；③ 上游 429 含 `ip_slot_full` / `direct IP slot full` / `本地 RPH 限额` 时归一化为 `code: "ip_slot_full"` 的 429，上游合法 `Retry-After`（整数秒或 HTTP-date）原样透传，缺失/非法时回退 `ipSlotFullRetryAfterMs`（默认 900000ms），零查库且绝不误判为账号额度耗尽；④ 快照只复制副本目录中的 `gemini.db-wal` 与 `gemini.db`、不复制 `-shm`，salt 不对或完整性失败时整对重复制一次，仍失败则 fail open 原样透传不猜窗口，且宿主机 `backendDataDir` 全程零写入；⑤ `res.bodyUsed === true` 时前置守卫直接跳过 clone 原样返回，其余未满 100% 响应原样透传且保持 `bodyUsed === false`。

## Wave 4 — 转发编排层

- [ ] **T-08 请求转发编排、自愈重试与流式管线串联**
  - **改动**：创建 `lib/forward.mjs` 与 `test/forward.test.mjs`，实现 `listModels`、`makeOpenAIError` 与 `forwardManaged`：应用 `defaultEffort`、执行 `repeat-guard` 与 `allowTools`/`allowImages` 校验、向上游 18083 转发、遇 `unreachable` 且 `manageBackend=true` 时单次 `ensureBackend` 重试、串联 `maybeConvertUsageLimit` 与 `sse-guard → cite → dropLateReasoning → tool-repair` 管线。预估 280 行。
  - **依赖**：`T-01`、`T-02`、`T-03`、`T-04`、`T-05`、`T-06`、`T-07`
  - **阅读**：`docs/spec.md`、`docs/architecture.md`、`docs/contract.toml`
  - **验证**：`make test-forward`；断言：① 首次请求遇连接失败时自动单次拉起 18083 并重试成功；② `defaultEffort` 仅在请求未指定 `reasoning_effort` 时生效；③ 端到端 mock SSE 完整串过循环终止、引用剥离、工具修复与 `[DONE]` 刷出，502 满额正确转 429。

## Wave 5 — 插件入口与离线场验套件（并行 x2）

- [ ] **T-09 Magpie 插件入口注册与模型/额度卡片适配**
  - **改动**：创建 `./index.mjs` 与 `test/plugin.test.mjs`，导出 `GeminiWebShellPlugin`（及默认导出），向 Magpie 注册 `provider.id = "gemini-web"`、`auth`（复用本地 18083 API Key 与账号元数据）、`models` 与 `usage` 卡片，并在插件初始化时异步非阻塞预热 `ensureBackend()`。预估 220 行。
  - **依赖**：`T-08`
  - **阅读**：`docs/spec.md`、`docs/architecture.md`、`AGENTS.md`
  - **验证**：`make test-plugin`；断言：① 插件初始化注册 `provider["gemini-web"]` 且 `auth.loader` 返回携带 `fetch` 的配置；② `provider.models` 遇 `unreachable` 时触发一次托管拉起并重试；③ `auth.usage` 返回标准化窗口结构且不泄露任何密钥。

- [ ] **T-10 纯离线故障注入场验套件与指标对账**
  - **改动**：创建 `test/field-verify.mjs`，构建纯离线 mock 18083 HTTP/SSE 与 mock 子进程验收矩阵（≥18 个用例，覆盖循环推理、思考超时、账号额度 502 满额转 429、本地 IP 限流 `429 ip_slot_full` 归一化含上游合法 Retry-After 原样透传与缺失回退 900000ms、成对快照 salt/完整性损坏整对重试与 fail-open 透传、可修复畸形工具 JSON 与不可修复保底透传、重复调用守卫、并发冷启动单实例、陈旧 PID 对账与宿主机目录零写核验），输出 `.local/field-metrics.json` 并校验全部契约阈值。预估 300 行。
  - **依赖**：`T-08`
  - **阅读**：`docs/spec.md`、`docs/contract.toml`、`docs/architecture.md`
  - **验证**：`make field-verify`；断言：① `.local/field-metrics.json` 存在且 `sample_count >= 18`；② `backend_single_instance_drift === 0`、`pid_reconcile_drift === 0` 且 `host_zero_write_drift === 0`；③ 全部 7 项 `edge_rules` 均为 `1.0`（含 `ip_slot_429_normalize_rate === 1.0` 与 `snapshot_fail_open_rate === 1.0`，不可修复样本单独校验 `repaired === false` 且不崩溃），退出码为 `0`。
