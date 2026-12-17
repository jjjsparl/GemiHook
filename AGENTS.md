# AGENTS.md — magpie-gemini-shell 工程宪章

## 1. 三区隔离
- **共享事实区（入 Git）**：`docs/`、`index.mjs`、`lib/`、`test/`、`tests/fixtures/real/`、`package.json`、`Makefile`、`PLAN.md`、`AGENTS.md`。
- **本机运行态（入 `.gitignore`）**：`.local/`、`.apipe/`、`.afield/`、`node_modules/`、`*.tgz`、`tmp/`。
- **只读追溯区（入 `.gitignore`）**：`archive/`（仅归档历史快照与原始日志，禁止运行时写入）。
- **宿主机外部共享数据目录（只读复用，禁止破坏）**：`~/.local/share/magpie-gemini-web/` 下的 `config.json`、`secrets.json`、`gemini.db` 与 `bin/gemini-web2api-go.exe`。

## 2. 四条工程模式
1. **`require()` 前置守卫**：配置解析、URL 归一化、鉴权读取与流状态迁移入口统一做参数与不变量断言，非法输入在边界立即抛错，禁止静默降级。
2. **SQLite WAL 成对快照只读 + 跨进程锁语义**：宿主机 `gemini.db` 严禁直接打开写入；使用内置 `node:sqlite` 在 `.local/` 临时副本目录中复制 `gemini.db` + `gemini.db-wal`（先 wal 后 db，不复制 `-shm`），校验 salt 与完整性 fail-open 后读取并清理副本目录；托管进程启停通过 `<runtimeDir>/backend.pid` + 进程内 single-flight 互斥锁 + `<runtimeDir>/backend.lock` 原子锁文件防止双实例抢占 18083 端口；`backend.pid` 与 `backend.lock` 绝不写入 `~/.local/share/magpie-gemini-web/`。
3. **先记意图再外部写 + `reconcile()`**：拉起 `gemini-web2api-go.exe` 前先核对端口健康与 `<runtimeDir>/backend.pid` 存活状态，启动后写 PID 并做健康对账（`reconcile`），异常退出时清理陈旧 PID 与锁文件。
4. **纯离线故障注入矩阵**：所有单元测试与验收套件均在纯离线 mock HTTP/SSE/子进程环境中可复现（循环推理流、静默心跳超时流、502 空帧满额、畸形 `tool_call` JSON、重复调用死循环、18083 连接拒绝自愈），严禁依赖外网或真实 Google Cookie 跑单测。

## 3. 技术栈与红线
- 运行时：Node.js `>=22`（原生 ESM `.mjs` + 内置 `node:test`，零第三方运行时依赖，兼容 Magpie Bun/Node 加载）。
- 严禁在回复、日志或测试夹具中泄露 Cookie、OSID、XSRF、API Key 等凭证。
- 本仓库不改动原版 `magpie-gemini-web` 目录，也不重新启用原版自动更新。
