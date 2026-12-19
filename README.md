<div align="center">

# Qwen2API · 多上游 AI 网关

![Version](https://img.shields.io/badge/version-2026.07.31.18.00-blue.svg)
[![Node.js](https://img.shields.io/badge/Node.js-18+-green.svg)](https://nodejs.org/)
![License](https://img.shields.io/badge/license-学习研究专用-lightgrey.svg)

把 **Qwen / Kimi / MiniMax / z.ai / miora** 五个网页端统一成 **OpenAI 兼容 + Anthropic 兼容** 的本地 API 网关。

</div>

> **上游项目**：本项目 fork 自 [Rfym21/Qwen2API](https://github.com/Rfym21/Qwen2API)，本仓库（`sqdft/qwen2api`）在原版单通道基础上扩展为多上游网关，并做了稳定性、安全性与可观测性改造。原版的 Qwen 网页 / Qwen CLI / 多模态 / Function Calling / 多账号轮询能力全部保留。

---

## 📑 目录

- [它是什么](#-它是什么)
- [仓库说明](#-仓库说明)
- [通道一览](#-通道一览)
- [主要特性](#-主要特性)
- [快速开始](#-快速开始)
- [通道路由规则](#-通道路由规则)
- [环境变量](#-环境变量)
- [账号绑定与维护](#-账号绑定与维护)
- [API 文档](#-api-文档)
- [会话连续性](#-会话连续性)
- [项目结构](#-项目结构)
- [已知限制](#-已知限制)
- [免责声明](#-免责声明)

---

## 🎯 它是什么

一个跑在本机的 Express 服务：对外暴露标准 OpenAI / Anthropic 接口，对内把请求翻译成各家网页端的私有协议（HTTP 逆向为主，一家走浏览器自动化），并统一处理多账号轮询、令牌刷新、流式输出、工具调用与错误映射。

任何支持 OpenAI API 的客户端（LobeChat、ChatGPT-Next-Web、Cline、Continue、OpenAI SDK、LangChain…）或 Anthropic 客户端（Claude Code、Anthropic SDK、aider…）都可以直接接入，**按模型名前缀自动分流到对应通道**，客户端侧不需要知道背后是哪一家。

---

## 📦 仓库说明

本仓库是清理后的可分享版本，只包含源码、配置模板和构建配置：

- 不包含任何账号、token、cookie、浏览器 profile 或运行日志。
- `.env`、`data/*`（除 `data_template.json`）、`.tmp/`、`logs/`、`caches/` 都在 `.gitignore` 中；首次运行需自行在面板绑定账号。
- `data/data_template.json` 只是结构模板，真实账号数据在运行时生成。
- 请勿把 `.env`、`data/`、`.tmp/` 提交到 Git。

---

## 🌐 通道一览

五个上游站点，六个接入通道（`qwen-cli` 是 Qwen 的子通道）。

| 通道 | 上游站点 | 接入方式 | 模型 id 形式 | 凭证落盘 |
|---|---|---|---|---|
| **qwen** | `chat.qwen.ai` | HTTP 接口逆向 + 无头浏览器 keeper 刷新令牌 | 上游原始 id（如 `Qwen3.6-Plus`） | `data/data.json` |
| **qwen-cli** | `portal.qwen.ai` | OAuth 设备码（需 `ENABLE_CLI=true`） | `coder-model`、`qwen3.6-plus` | 同上 |
| **kimi** | `www.kimi.com` | HTTP 接口逆向，`refresh_token` 换 access token | `kimi-<key>` 或 `kimi:<key>` | `data/kimi-accounts.json` |
| **minimax** | `agent.minimax.io` / `agent.minimax.cn` | HTTP 接口逆向（HAR 导入或绑定窗口） | `minimax-<model>` | `data/minimax-accounts.json` |
| **zai** | `chat.z.ai` | HTTP 接口逆向 + 页面内生成一次性验证码参数 | `glm-5.2`、`glm-5.3`、`x-preview-l`（可带 `zai:` 前缀） | `data/zai-accounts.json` |
| **miora** | `miora.design` | **UI 自动化**：puppeteer 驱动真实页面操作 | `miora:<id>` | `data/miora-auth.json` |

模型目录的来源各不相同：Qwen / Kimi / MiniMax / z.ai 都是**实时向上游拉取**（后三家带 5 分钟缓存，拉取失败有兜底目录），上游加减模型后网关通常无需改代码；**miora 例外**——它的模型表是本地静态定义（必须与页面下拉文案逐字一致才能点中），上游换模型时需要改 `src/providers/miora/browser.js` 的 `AGENT_MODELS`。

---

## ✨ 主要特性

**协议兼容**
- OpenAI：`/v1/chat/completions`、`/v1/models`、`/v1/responses`、`/v1/images/generations`、`/v1/images/edits`、`/v1/videos`
- Anthropic：`/v1/messages`（含流式 SSE 事件序列）
- 多模态：图片理解、视频理解、图片生成、图片编辑、视频生成
- Function Calling：`tools` / `tool_choice` 全四态，流式 `arguments` 增量分片，`tool_choice=required` 未触发时自动加强约束重试一次

**多通道调度**
- 按模型名前缀自动分流（详见[通道路由规则](#-通道路由规则)）
- 每通道独立账号池、独立轮询、独立健康统计
- `/v1/models` 逐条标注 `available` 与 `unavailable_reason`，客户端可据此避开死通道

**稳定性**
- 下游断连即取消上游请求，避免白跑完整生成并占住账号并发槽
- 流式静默期心跳（`: keepalive` 注释行），规避下游 60–120s 空闲超时误判
- 会员墙 / 风控类错误与账号冷却解耦：命中 paywall 只标记「该账号 × 该模型」，不拖累同账号其他模型
- 账号文件解析失败时**不会**用空池覆盖原文件；写入改为原子替换

**运维**
- 账号级出站代理（`account.proxy` > `PROXY_URL` > 不走代理）
- Web 管理面板：账号管理、在线测试、统计、日志、设置
- 多级 API Key：第一个为管理员密钥，其余为普通密钥
- 默认只监听回环地址，需要局域网访问时显式设置 `LISTEN_ADDRESS=0.0.0.0`

---

## 🚀 快速开始

### 环境要求

- **Node.js 18+**（用到 `AbortSignal.timeout`、`crypto.randomUUID`、`node:test`）
- **运行环境已安装 Chrome 或 Edge**：z.ai / Kimi / MiniMax 的绑定窗口、以及 miora 的页面驱动都依赖真实浏览器
- 可选：Redis（`DATA_SAVE_MODE=redis` 时需要）、PM2（多进程部署）

### 安装与启动

```bash
git clone git@github.com:sqdft/qwen2api.git
cd qwen2api

npm install

# 构建前端面板（public/dist 不入库；首次运行或前端改动后需要）
cd public && npm install && npm run build && cd ..

cp .env.example .env
# 编辑 .env：至少填 API_KEY

npm start
```

启动后访问 `http://127.0.0.1:<SERVICE_PORT>/`（默认 `3000`）。用 `API_KEY` 的**第一项**登录面板。

其他启动方式：

```bash
npm run dev              # 后端 nodemon 热重载
npm run pm2              # PM2 多进程（进程数取 PM2_INSTANCES）

# 前端开发模式（可选，Vite 默认 6868 端口）
cd public && npm run dev
```

### 跑测试

测试用 Node 内置 `node:test`，无需额外依赖：

```bash
node --test tests/
```

### 最小可用配置

```bash
SERVICE_PORT=3000
API_KEY=sk-admin-xxxx,sk-user-yyyy     # 第一项是管理员密钥
DATA_SAVE_MODE=file                    # 账号/设置持久化到 data/
PROXY_URL=http://127.0.0.1:7890        # 需要出站代理时填（可选）
```

配好密钥后，先去面板「账号管理」绑定至少一个通道的账号，再发请求。

### 部署说明

- **本地 / 常驻主机**：推荐。浏览器类通道（z.ai、miora、绑定窗口）需要真实浏览器进程与持久磁盘。
- **Docker**：见 `docker/docker-compose.yml`，记得挂载 `data/`、`logs/`、`caches/`、`.tmp/`，否则重启即掉登录态。
- **Serverless（Vercel 等）**：仓库里的 `vercel.json` 仅保证构建可跑；无状态环境只能跑 qwen 的纯 HTTP 链路，浏览器类通道不可用。

---

## 🔀 通道路由规则

分流发生在 `src/routes/chat.js` 与 `src/routes/anthropic.js`，**按以下顺序判定，命中即返回**：

| 顺序 | 条件 | 去向 |
|---|---|---|
| 1 | 命中 z.ai 白名单：`glm-5.2` / `glm-5.3` / `x-preview-l`，可带 `zai:` 前缀 | **z.ai** |
| 2 | 匹配 `^kimi[:/-]`（如 `kimi-k3`、`kimi:k3`） | **Kimi** |
| 3 | 匹配 `^minimax[:/-]`（如 `minimax-m3`） | **MiniMax** |
| 4 | 匹配 `^miora[:/-]`（如 `miora:hy3`） | **miora** |
| 5 | 其余全部 | **Qwen 网页链路** |

几点必须知道：

- **z.ai 白名单是写死的**（`src/providers/zai/models.js` 的 `ZAI_MODEL_DEFINITIONS`）。`zai:glm-4.7` 这类不在白名单里的名字**不会**进 z.ai，会掉到 Qwen 链路。加模型要改这张表。
- **miora 的 `display_name` 带前缀**（`miora:hy3`），因为它的裸名（`auto`、`hy3`）与其他通道无法区分，前端下拉靠前缀辨识。
- **`/v1/messages` 只支持 qwen / kimi / minimax / z.ai**，miora 未接入 Anthropic 适配层。
- **`/v1/responses` 目前只走 Qwen 链路**，不做多通道路由。
- **`/v1/images/*` 与 `/v1/videos` 只走 Qwen**（图片/视频生成能力是 Qwen 侧独有）。

### 模型名后缀（仅 Qwen 链路）

Qwen 通道靠模型名后缀切换能力，`/v1/models` **不会**把这些变体逐个列出来（模型列表只返回上游真实存在的模型，能力是元数据）。可用后缀：

| 后缀 | 效果 |
|---|---|
| `-thinking` | 开启深度思考，推理走 `reasoning_content` |
| `-search` | 开启联网搜索 |
| `-thinking-search` | 两者同时开启 |
| `-image` | 文生图 |
| `-image-edit` | 图片编辑 |
| `-video` | 文生视频 |
| `-deep-research` | 深度研究（上游支持时） |

示例：`Qwen3.6-Plus-thinking-search`。

> 旧版文档里的 `SIMPLE_MODEL_MAP` 已失效——现在模型列表恒为上游真实模型，不再展开能力变体。改能力请用后缀或请求体的 `chat_type` / `enable_thinking`。

---

## ⚙️ 环境变量

### 服务与安全

| 变量 | 默认 | 说明 |
|---|---|---|
| `SERVICE_PORT` | `3000` | 监听端口 |
| `LISTEN_ADDRESS` | `127.0.0.1` | 监听地址。默认只回环，需要局域网访问填 `0.0.0.0` |
| `API_KEY` | 必填 | 逗号分隔多密钥，**第一项为管理员密钥**（可进面板），其余仅能调 API |
| `PM2_INSTANCES` | `1` | PM2 进程数：`1` / 数字 / `max`（自动封顶到 CPU 核数） |
| `PM2_MAX_MEMORY` | `1G` | PM2 内存上限，超限重启 |

### 数据与缓存

| 变量 | 默认 | 说明 |
|---|---|---|
| `DATA_SAVE_MODE` | `none` | `none` 不落盘 / `file` 存 `data/` / `redis` 存 Redis |
| `REDIS_URL` | — | Redis 地址，TLS 用 `rediss://` |
| `CACHE_MODE` | `default` | 图片缓存：`default` 内存 / `file` 落 `caches/`（多进程必选） |
| `MODELS_CACHE_TTL` | `3600` | 模型目录缓存秒数，`0` = 永不过期 |
| `BATCH_LOGIN_CONCURRENCY` | `5` | 批量添加账号的登录并发数（面板可调） |
| `ENABLE_STATS_DEBUG_ARCHIVE` | `false` | `true` 时允许 `/api/debug/archiveYesterday` 归档昨日统计调试数据 |

### 行为开关

| 变量 | 默认 | 说明 |
|---|---|---|
| `OUTPUT_THINK` | `false` | 是否输出思考过程 |
| `LEGACY_REASONING_IN_CONTENT` | `false` | `false` = 推理走独立 `reasoning_content`；`true` = 旧版并入 `content` 的 `<think>` |
| `SEARCH_INFO_MODE` | `text` | 搜索来源展示格式：`table` / `text` |
| `CHAT_RETRY_COUNT` | `1` | chat 请求失败重试次数 |
| `CHAT_RETRY_BACKOFF_MS` | `400` | 重试退避毫秒 |
| `ENABLE_CLI` | `false` | 是否启用 Qwen CLI 通道初始化（OAuth 设备码需人工确认，默认关；关时 `/cli/*` 返回 503） |

### 网络

| 变量 | 默认 | 说明 |
|---|---|---|
| `PROXY_URL` | — | 全局出站代理，支持 HTTP / HTTPS / SOCKS5；账号级 `proxy` 优先 |
| `QWEN_CHAT_PROXY_URL` | `https://chat.qwen.ai` | Qwen 网页反代地址 |
| `QWEN_CLI_PROXY_URL` | `https://portal.qwen.ai` | Qwen CLI 反代地址 |
| `QWEN_KEEPER_HEADLESS` | `true` | keeper 浏览器是否无头，`false` 可显示窗口排障 |
| `QWEN_KEEPER_IDLE_MS` | `300000` | keeper 浏览器空闲关闭毫秒 |
| `QWEN_KEEPER_FAIL_BACKOFF_MS` | `120000` | keeper 刷新失败后的退避毫秒 |

### 通道专属

| 变量 | 默认 | 说明 |
|---|---|---|
| `ZAI_BASE_URL` | `https://chat.z.ai` | z.ai 站点地址 |
| `ZAI_FE_VERSION` | — | 手动对齐上游前端版本号（上游改版导致 WAF 误判时用） |
| `ZAI_ACCOUNTS` | — | 逗号分隔的 JWT，只读追加进 z.ai 池 |
| `ZAI_ORACLE_HEADLESS` | `true` | z.ai 聊天浏览器是否无头，`false` 显示窗口便于人工诊断 |
| `ZAI_ORACLE_COOLDOWN_MS` | `2000` | z.ai 两次请求最小间隔（防连续请求触发验证码），`0` 关闭 |
| `ZAI_ORACLE_ROTATE_EVERY` | `10` | 同一账号连用多少次后切换下一个 |
| `ZAI_ORACLE_COMPLETION_TIMEOUT_MS` | `180000` | 单次请求最长等待（含排队） |
| `ZAI_ORACLE_DEBUG` | — | `1` 时输出 z.ai oracle 调试日志 |
| `ZAI_ORACLE_MAX_TURNS` | `8` | 单次 z.ai 会话最大轮次 |
| `KIMI_API_BASE` | `https://www.kimi.com` | Kimi 站点地址 |
| `KIMI_TIMEOUT_MS` | `120000` | Kimi 单次请求超时 |
| `KIMI_REFRESH_TOKEN` / `KIMI_TOKEN` | — | 直接用环境变量注入 Kimi 凭证 |
| `MINIMAX_REGION` | `global` | `global` 或 `cn`（决定 API 域名） |
| `MINIMAX_API_BASE` | 按区域 | 覆盖 MiniMax API 域名 |
| `MINIMAX_STREAM_BASE` | 按区域 | 覆盖 MiniMax 流式接口域名 |
| `MINIMAX_TOKEN` | — | 直接用环境变量注入 MiniMax 凭证 |
| `MINIMAX_PROXY_URL` | 继承 `PROXY_URL` | MiniMax 专属出站代理 |
| `MINIMAX_TIMEOUT_MS` | `300000` | MiniMax 单次请求超时 |
| `MINIMAX_STREAM_HEARTBEAT_MS` | `15000` | 流式心跳间隔 |
| `MINIMAX_CONTEXT_WINDOW` | 自动最大档 | 上下文窗口，请求体 `minimax_context_window` 优先 |
| `MIORA_BROWSER_URL` | `https://miora.design/file/735251894274023` | miora 驱动打开的页面 |
| `MIORA_HEADLESS` | `true` | miora 浏览器是否无头 |
| `MIORA_TIMEOUT_MS` | `300000` | 单次补全最长等待（UI 自动化较慢，别调太小） |
| `MIORA_BRIDGE_TIMEOUT_MS` | — | `MIORA_TIMEOUT_MS` 的旧名，保留兼容 |
| `MIORA_BRIDGE_URL` | — | **兜底开关**：填了则改为转发外部 Miora Bridge，不用本地驱动 |
| `MIORA_BRIDGE_API_KEY` | — | bridge 模式下对方的 API Key |

### 日志

| 变量 | 默认 | 说明 |
|---|---|---|
| `LOG_LEVEL` | `INFO` | `DEBUG` / `INFO` / `WARN` / `ERROR` |
| `ENABLE_FILE_LOG` | `false` | 是否写文件日志 |
| `LOG_DIR` | `./logs` | 日志目录 |
| `MAX_LOG_FILE_SIZE` | `10` | 单文件上限（MB） |
| `MAX_LOG_FILES` | `5` | 保留文件数 |
| `LOG_MEMORY_LIMIT` | `2000` | 内存日志环形缓冲条数 |

---

## 🔑 账号绑定与维护

面板和大部分账号管理端点使用**管理员密钥**：`Authorization: Bearer <第一项 API_KEY>`。

### Qwen

| 端点 | 作用 |
|---|---|
| `POST /api/qwen/startBinding` | 打开登录窗口，返回绑定会话 |
| `POST /api/qwen/confirmBinding` | 登录完成后确认，抓取凭据入池 |
| `POST /api/qwen/cancelBinding` | 取消绑定 |
| `GET /api/qwen/bindingStatus` | 绑定进度 |
| `GET /api/qwen/keeperStatus` | 各账号令牌剩余有效期、浏览器状态 |
| `POST /api/qwen/keeperRefresh` | 强制刷新某账号令牌 |

账号密码登录：`POST /api/setAccount`；批量：`POST /api/setAccounts`。

### Kimi

| 端点 | 作用 |
|---|---|
| `POST /api/kimi/startBinding` → `/confirmBinding` | 绑定窗口登录并抓 `refresh_token` |
| `POST /api/kimi/addAccount` | 直接贴 `refreshToken` 入池 |
| `GET /api/kimi/getAllAccounts` | 账号列表 |
| `GET /api/kimi/health` | 池健康度 |
| `POST /api/kimi/toggleAccount` | 启用 / 停用 |
| `POST /api/kimi/deleteAccount` | 删除 |

> 免费账号只有 Instant 可用。K3 / K2.8 会返回会员墙（`resource_exhausted` + `paywall.upgradeTo`），网关会标记「该账号 × 该模型」不可用并返回 403，**不会**因此冷却整个账号。

### MiniMax

| 端点 | 作用 |
|---|---|
| `POST /api/minimax/startBinding` → `/confirmBinding` | 绑定窗口登录 |
| `POST /api/minimax/importHar` | 导入 HAR 文件直接取凭证 |
| `POST /api/minimax/prepare` | 准备/初始化账号 |
| `POST /api/minimax/openWeb` | 打开该账号的常驻 profile 网页（签到用） |
| `POST /api/minimax/checkIn` | 执行签到 |
| `GET /api/minimax/health` | 池健康度 |

每个账号有独立常驻 profile（`.tmp/minimax-profiles/`），删掉等于掉登录态。

### z.ai

| 端点 | 作用 |
|---|---|
| `POST /api/zai/startBinding` → `/confirmBinding` | 独立窗口登录，从 localStorage 提 JWT |
| `GET /api/zai/getAllAccounts` | 账号列表 |
| `POST /api/zai/updateAccountToken` | 手动更新 JWT |
| `POST /api/zai/refreshFeVersion` | 重新对齐上游前端版本号 |
| `POST /api/zai/clearWafBlock` | 清除 WAF 拦截标记 |
| `GET /api/zai/binding.pac` | 绑定窗口用的 PAC（把 z.ai 流量直连，绕过系统代理） |

### miora

| 端点 | 作用 |
|---|---|
| `GET /api/miora/status` | 登录态是否有效、浏览器路径、运行模式 |
| `POST /api/miora/bind` | 打开持久 profile 窗口，抓整份 Cookie + localStorage |
| `POST /api/miora/bind/cancel` | 取消绑定 |

miora 只有**一份**登录态（不像其他通道有账号池），凭证存 `data/miora-auth.json`，核心是 localStorage 里的 `authToken`。

### 通用

| 端点 | 作用 |
|---|---|
| `GET /api/getAllAccounts` | 全部账号（含各通道伪账号视图） |
| `POST /api/updateAccountProxy` | 修改账号级代理 |
| `POST /api/refreshAccount` / `/refreshAllAccounts` | 刷新令牌 |
| `GET /api/accountStats` / `/statsHistory` | 调用统计 |
| `GET /api/settings` | 当前设置 |
| `POST /api/addRegularKey` / `/deleteRegularKey` | 增删普通密钥 |
| `GET /api/logs` / `DELETE /api/logs` / `GET /api/logs/download` | 日志读写与下载 |

---

## 📖 API 文档

### 认证

```http
Authorization: Bearer sk-your-api-key
```

也接受 `x-api-key` 头。第一个 `API_KEY` 是管理员密钥（可访问面板），其余只能调 API。

```bash
curl -H "Authorization: Bearer sk-admin-xxxx" http://127.0.0.1:3000/v1/models
```

### 模型列表

```http
GET /v1/models          # 需认证
GET /models             # 免认证，供面板/探活使用
```

返回字段：

| 字段 | 含义 |
|---|---|
| `id` | 请求 `model` 时直接用它 |
| `name` | 上游原始模型名，便于对照日志 |
| `upstream_id` | 不带能力后缀的上游 id |
| `display_name` | 展示名 |
| `owned_by` | 所属通道：`qwen` / `kimi` / `minimax` / `zai` / `miora` |
| `available` | 该模型此刻是否可用（模型级判断优先于通道级） |
| `unavailable_reason` | 不可用原因，如「Kimi 会员墙」「z.ai 登录态失效」 |

```json
{
  "object": "list",
  "data": [
    {
      "id": "glm-5.2",
      "name": "GLM-5.2",
      "upstream_id": "glm-5.2",
      "display_name": "GLM-5.2",
      "object": "model",
      "created": 1790208000,
      "owned_by": "zai",
      "available": true,
      "unavailable_reason": null
    }
  ]
}
```

合并结果有 60s 缓存（stale-while-revalidate）：先返回旧值，后台静默刷新。冷启动单来源最多等 10s，不会跟着最慢的上游走。

### 聊天对话

```http
POST /v1/chat/completions
Content-Type: application/json
Authorization: Bearer sk-your-api-key
```

```json
{
  "model": "Qwen3.6-Plus",
  "messages": [
    { "role": "system", "content": "你是一个有用的助手。" },
    { "role": "user", "content": "你好，请介绍一下自己。" }
  ],
  "stream": false,
  "temperature": 0.7,
  "max_tokens": 2000
}
```

响应为标准 OpenAI 结构。推理内容默认走 `message.reasoning_content`（`LEGACY_REASONING_IN_CONTENT=true` 时并入 `content`）。

跨通道调用只需换 `model`：

```json
{ "model": "kimi-k3", "messages": [...] }
{ "model": "minimax-m3", "messages": [...] }
{ "model": "glm-5.2", "messages": [...] }
{ "model": "miora:hy3", "messages": [...] }
```

**Qwen 链路的额外请求字段：**

| 字段 | 说明 |
|---|---|
| `chat_type` | `t2t` / `search` / `t2i` / `t2v` / `image_edit`，覆盖模型名后缀推断 |
| `enable_thinking` | 布尔，强制开关思考 |
| `thinking_budget` | 思考预算（上限 38912） |

### Function Calling

`/v1/chat/completions` 支持完整 OpenAI 工具协议，各通道行为一致：

- 自动把 `tools[]` 压成 TS 风格签名注入提示词，节省约 70% token
- 流式先发 `function.name` + 空 `arguments` 头块，随后按 32 字符切片下发 `arguments`
- 历史里的 `assistant.tool_calls` 与 `role:"tool"` 自动折叠回链，`tool_call_id` 精确关联
- `tool_choice` 四态：`"auto"` / `"required"` / `{type:"function",function:{name}}` / `"none"`
- `required` 或指定函数时，首次没触发工具调用会自动追加强约束提示重试一次

```json
{
  "model": "qwen3-coder-plus",
  "stream": true,
  "messages": [{ "role": "user", "content": "查一下北京的天气" }],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "获取城市天气",
        "parameters": {
          "type": "object",
          "properties": { "city": { "type": "string" } },
          "required": ["city"]
        }
      }
    }
  ],
  "tool_choice": "required"
}
```

流式片段：

```
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_xxx","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"city\":\"Beijing\"}"}}]}}]}
data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}
data: [DONE]
```

### Responses API

```http
POST /v1/responses
Authorization: Bearer sk-your-api-key
```

兼容 OpenAI Responses 形态（`input` / `instructions` / `input_text` / `input_image` 等），内部转换为 chat completions 处理。**当前只走 Qwen 链路**。

### Anthropic Messages API

```http
POST /v1/messages
Content-Type: application/json
Authorization: Bearer sk-your-api-key
```

支持通道：**qwen / kimi / minimax / z.ai**（miora 未接入）。按 model 前缀分流，规则与 chat 一致。

> 这是**兼容桥接层**，不是 Anthropic 官方等价实现。`system`、多轮 `messages`、`tools`、`thinking` 等字段为**近似兼容**；不支持或仅近似支持的字段会通过响应头显式提示，而不是静默忽略。

关键兼容性：

| 字段 | 状态 | 行为 |
|---|---|---|
| `model` / `messages.text` / `messages.image` | Supported | 正常映射 |
| `stream` | Supported | 返回 Anthropic 风格 SSE 事件序列 |
| `system` / 多轮 `messages` | Partial | 合并进提示前缀，非原生 system 层 |
| `tools[]` / `tool_choice` | Partial | 提示词 + XML 模拟，不是上游原生工具执行 |
| `thinking` | Partial | 接受旧式 `{type:"enabled",budget_tokens:N}` 并近似映射 |
| `max_tokens` / `stop_sequences` / `temperature` / `top_p` / `top_k` / `metadata` / `service_tier` / `container` / `output_config` | Ignored with warning | 接受但不生效，通过响应头提示 |
| `mcp_servers` / `context_management` | Not supported yet | 仅提示风险 |

提示用响应头：

- `X-Qwen2API-Anthropic-Compatibility`
- `X-Qwen2API-Anthropic-Warnings`

```json
{
  "model": "qwen3-coder-plus",
  "max_tokens": 1024,
  "messages": [{ "role": "user", "content": "查广州天气" }],
  "tools": [
    {
      "name": "get_weather",
      "input_schema": {
        "type": "object",
        "properties": { "city": { "type": "string" } },
        "required": ["city"]
      }
    }
  ],
  "tool_choice": { "type": "any" }
}
```

流式事件序列：`message_start` → `content_block_start` → `content_block_delta`(`input_json_delta`) → `content_block_stop` → `message_delta` → `message_stop`。

### 图像与视频（仅 Qwen）

两种用法：

1. `/v1/chat/completions` + 模型后缀 `-image` / `-image-edit` / `-video`
2. OpenAI 风格资源端点

```http
POST /v1/images/generations     # JSON，prompt + size + response_format
POST /v1/images/edits           # multipart，image + prompt + size
POST /v1/videos                 # JSON，prompt + size
```

```json
{
  "model": "Qwen3-Omni-Flash",
  "prompt": "一只橘猫坐在木桌上看向镜头，写实风格",
  "size": "1024x1024",
  "response_format": "url"
}
```

尺寸：

- chat 链路：`1:1`、`4:3`、`3:4`、`16:9`、`9:16`
- 资源端点：`1024x1024`、`1536x1024`、`1024x1536`、`1792x1024`、`1024x1792`

`/v1/images/edits` 表单字段：`model`（可选）、`prompt`（可选）、`image`（必填，文件或 URL/data URI）、`size`、`response_format`。

### 多模态理解

```json
{
  "model": "Qwen3.5-Omni-Plus",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "这张图片里有什么？" },
        { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,..." } }
      ]
    }
  ]
}
```

视频支持 `input_video` / `video_url` / `video` 三种字段。图片会先算 SHA256 命中缓存，未命中才上传到上游 OSS。

### CLI 端点

需要 `ENABLE_CLI=true`，否则返回 503。

```http
POST /cli/v1/chat/completions
GET  /cli/v1/models
```

| 模型 id | 说明 |
|---|---|
| `coder-model` | 默认，Qwen 3.5 Plus，带思维链，256K 上下文 |
| `qwen3.6-plus` | `/cli/v1/models` 一并声明 |
| `qwen3.5-plus` | 自动重定向到 `coder-model` |
| 其他 | 原样透传给上游，不做校验 |

CLI 通道原生支持 tools 参数，与网页通道的工具调用实现路径不同。

---

## 🧵 会话连续性

Qwen 链路的本地会话与上游会话是**一对一绑定**的，持久化在 `data/upstream-chat-sessions.json`：

- 本地 `conversationId` → 上游 `chat_id`
- 会话记录里带 `seeded` 标记：`true` 表示完整历史已灌入上游，后续只发最新一轮，避免重复发送；`false` 表示需要重灌
- 上游会话失效、服务重启丢内存绑定、或用户新建会话时才创建新上游会话
- 上游 `chat_id` 获取失败时**不会**继续发 `chat_id=null` 的请求

这套机制解决的是「新建会话后仍出现旧内容」「不同会话内容串联」「切换会话后旧请求覆盖当前界面」一类问题。

---

## 📁 项目结构

```text
qwen2api/
├── src/                              # Node 后端
│   ├── server.js                     # Express 入口，挂载路由与静态面板
│   ├── start.js                      # 单进程 / PM2 集群启动
│   ├── config/index.js               # 环境变量解析（唯一配置源）
│   ├── providers/                    # 五个上游通道
│   │   ├── qwen/                     # Qwen 网页链路 + keeper
│   │   ├── kimi/                     # Kimi 账号池与令牌刷新
│   │   ├── minimax/                  # MiniMax 账号池、签到、HAR 导入
│   │   ├── zai/                      # z.ai 浏览器 oracle、验证码、流式输出
│   │   └── miora/                    # miora 页面自动化
│   ├── controllers/                  # chat / responses / anthropic / models / 图像视频
│   ├── routes/                       # OpenAI、Anthropic、各通道管理 API
│   ├── middlewares/                  # API Key 校验、请求归一化
│   ├── models/                       # Qwen 模型目录
│   └── utils/                        # 账号池、代理、日志、会话存储等
├── public/                           # Vue 3 + Vite 管理面板
│   ├── src/views/                    # dashboard / chat / statistics / logs / settings / auth
│   ├── src/components/               # 面板组件
│   └── dist/                         # 本地构建产物（gitignore，服务启动时使用）
├── data/
│   └── data_template.json            # 账号数据结构模板
├── tests/                            # node:test 用例
├── scripts/                          # 模型检测 / 指纹注入 / z.ai 手动验证 / 视觉回归
├── docker/                           # Dockerfile 与 compose
├── .github/workflows/                # Docker 镜像构建
├── .env.example                      # 环境变量模板
└── README.md
```

本地运行时目录（`gitignore`，不随仓库发布）：

```text
.env                  # 本地配置（含 API_KEY；不要提交）
data/*                # 账号、token、cookie、会话绑定（data_template.json 除外）
.tmp/                 # 浏览器 profile（登录态 + 设备指纹，勿删）
logs/                 # 运行日志
caches/               # 图片缓存（CACHE_MODE=file）
public/dist/          # 前端构建产物
node_modules/         # 后端依赖
public/node_modules/  # 前端依赖
package-lock.json     # 依赖锁文件（当前被 .gitignore 忽略）
```

> ⚠️ `.tmp/` 与 `data/` 不是缓存，是**账号登录态**。删掉 `.tmp/` 下被引用的 profile 等于对应账号掉线，必须重新绑定。删除前先确认引用关系。

---

## ⚠️ 已知限制

这些是踩过的坑，写在这里省得重复排查：

| 通道 | 现象 | 说明 |
|---|---|---|
| **qwen** | `UPSTREAM_SECURITY_CHALLENGE` / `RGV587_ERROR` | 上游 WAF 已升级到传输层指纹（TLS/HTTP2 + 每请求现场生成的 `bx-ua`）。**不是账号问题**，补请求头、重新绑定、换 cookie 都无效。判决是时段性的，通常 1 小时内自行恢复；被拦时**不要连续重试**，会延长判决 |
| **qwen-cli** | `POST /api/v1/oauth2/token` 恒 405 | `portal.qwen.ai` 本身无 WAF（假 key 返回标准 401），但拿不到票，CLI 通道暂时无法启用 |
| **kimi** | K3 / K2.8 返回 403 + 会员墙 | 免费账号只有 Instant 可用，重试无效。网关按「账号 × 模型」标记，不冷却账号 |
| **zai** | 请求被阿里云验证码拦、`F017` / `F018` | 每条请求需一次性无感验证参数，且反复测试会拉低设备信誉。冷却期内任何测试结果都不可信，建议换出口 IP 后重试 |
| **miora** | 单次补全慢、并发受限 | 走 UI 自动化：新建对话 → 切模型 → 填输入 → 回车 → 轮询 DOM。只有一个浏览器页面，请求串行排队（排队等待上限 60s），单次补全上限取 `MIORA_TIMEOUT_MS`（默认 300s）。流式是伪流式（按 80 字符切片下发，内容与最终结果一致） |
| **全部** | 面板显示正常但调用失败 | 先看 `/v1/models` 的 `unavailable_reason`，再看面板日志；多数是登录态过期而非代码问题 |

---

## ⚠️ 免责声明

1. 本项目仅供**个人学习与研究**使用，严禁用于任何商业用途。
2. 本项目不对 `chat.qwen.ai`、`www.kimi.com`、`agent.minimax.io`、`chat.z.ai`、`miora.design` 及 `portal.qwen.ai` 的服务可用性、稳定性作任何保证。
3. 使用本项目产生的一切后果由使用者自行承担，项目开发者不承担任何责任。
4. 使用者应遵守所在地区法律法规，以及各上游服务的条款与使用政策。
5. 禁止将本项目用于大规模自动化调用、恶意攻击或滥用上游服务。
6. 如有侵权，请联系作者删除。

## 🚫 禁止商用

本项目采用 **仅限个人学习与研究** 的使用许可：

- 禁止出售、出租、提供付费服务、嵌入商业产品等任何商业用途。
- 禁止用于违反任何上游服务条款的行为。
- 禁止用于大规模自动化调用、恶意攻击或滥用。
