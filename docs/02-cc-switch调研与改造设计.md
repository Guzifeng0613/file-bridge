# cc-switch 机制调研与 termux-file-bridge v0.8.0 改造设计

> 调研对象：https://github.com/farion1231/cc-switch （本地克隆 depth 1，最新 main，只读）
> 在线文档：https://ccswitch.co/docs/faq-config-files.html 、https://ccswitch.co/docs/providers-switch.html
> 改造对象：`termux-file-bridge/extension.js` 第 617–929 行现有 Claude 单面板实现；本设计不修改源码，只产出规格。
> 约定：引用格式 `源码文件:行号`（相对克隆根 `src-tauri/src/`）；在线结论附 URL。
> 标注「需实测」的条目表示 cc-switch 源码/文档未直接证实，落地前要在对应 CLI 上验证。

---

## 1. cc-switch 真实机制

### 1.1 数据存储位置

| 内容 | 位置 | 依据 |
|---|---|---|
| 供应商配置、MCP、提示词、Profile、代理配置等 **SSOT** | SQLite：`~/.cc-switch/cc-switch.db`（表 `providers` / `provider_endpoints` / `mcp_servers` / `profiles` / `proxy_config` 等） | 文档 faq-config-files「Database Contents」表；`config.rs:326-328` `get_default_app_config_dir()` = `~/.cc-switch` |
| 设备级设置、当前直连指针、各工具上次写入状态 | `~/.cc-switch/settings.json`、`~/.cc-switch/live-state.json`（本机专属，不云同步） | 文档 faq-config-files「Directory Structure」；`live/engine.rs:44-46` |
| 官方 Codex 登录暂存（切到第三方前备份，切回官方时还原） | `~/.cc-switch/codex-login-stash.json` | 文档 faq-config-files；`services/provider/codex_direct.rs:294-306` |
| 首次写入前的原文件字节级备份 | `~/.cc-switch/backups/live-first-write/`（每文件只备份一次，附 `.source` 记原路径） | `live/engine.rs:53-55`、`live/engine.rs:165-185` |
| 目标 CLI 配置文件 | Claude `~/.claude/settings.json`；Codex `~/.codex/config.toml` + `~/.codex/auth.json`；Gemini `~/.gemini/.env` + `~/.gemini/settings.json` | `config.rs:104-110`、`config.rs:311-324`；`codex_config.rs:323-333`；`gemini_config.rs:9-20`、`gemini_config.rs:289-291` |

要点：**供应商定义存在 cc-switch 自己的 DB/状态目录；客户端配置文件只是「投影」**。切换 = 把选中供应商的关键字段投影覆盖到客户端文件的关键字段上，其余字节不动。

### 1.2 切换流程（Direct 直连模式）

1. 用户在卡片点「Switch」，后端先拿该应用的进程内写锁（不可重入，所有写入方共用）：`live/engine.rs:187-189`。
2. 读出当前 live 配置，与上一家供应商的投影做差，生成 **JsonPatch / TomlEdit / DotenvPatch**（只含关键字段的 set/remove）：`services/provider/claude_direct.rs:69-96`；`live/project/codex.rs:798-860`；`live/project/gemini.rs:100-119`。
3. 第一次写该文件前，把原文件字节备份到 `backups/live-first-write/`：`live/engine.rs:165-185`。
4. 先在目标目录旁写临时文件（fsync），再原子替换；含 Key 的文件按 `0600` 写：`live/engine.rs:149-157`。
5. 同一次操作里提交 live 文件改动与「当前供应商指针」（记在 DB / live-state）。
6. 写完后按应用类型做收尾：Claude 有墓碑清扫（见 1.3）；Codex 两文件（auth.json + config.toml）同事务，第二步失败回滚第一步：`codex_config.rs:973-1033`。
7. 写入前若目标 JSON/TOML 解析失败：Claude 读取侧把「不存在/读不了/解析不了」当空对象，但**写入本身会失败**（`claude_direct.rs:38-46`）；Codex 在写出前先用 `toml::from_str` 校验目标文本，解析不过就报错不写（`codex_config.rs:1014-1016`）。

### 1.3 各工具生效方式

| 工具 | 生效方式 | 依据 |
|---|---|---|
| Claude Code | **热重载，无需重启**。Claude Code 进程把 settings.json 的 `env` 增量 `Object.assign(process.env, env)`：新增/改值下一条请求即生效；但**从文件删掉的键仍留在已运行进程里**。cc-switch 因此在切走时先把要删的路由键写成空串（「墓碑」），等运行中的会话读到后，再由后台线程（TTL 10 秒，失败按 2s/10s/60s/300s 重试）把空串删掉；崩溃/退出未删完的，启动时按墓碑记录补删 | 文档 providers-switch「Activation Methods → Claude Code」；`live/project/claude.rs:116-147`；`services/provider/claude_direct.rs:127-154`、`423-452` |
| Codex | **必须重启 CLI/桌面应用**（CLI 退出重跑；桌面 ⌘Q 重开） | 文档 providers-switch「Codex」 |
| Gemini CLI | **必须重启**。`.env` 与 `settings.json` 只在启动时读取，运行中的会话不接新 Key/端点/模型 | 文档 providers-switch「Gemini CLI」；`live/project/gemini.rs:1-9` 注释 |

> Routing / Aggregation 模式下配置文件不再改写，只改本地代理的路由目标；本扩展 v0.8.0 只实现 Direct 模式，代理模式不做。

### 1.4 「关键字段 / 非托管字段」划分原则

源码注释明确（`live/floor.rs:1-11`）：关键字段回答「请求发到哪、凭什么鉴权、哪个模型名、说哪种协议」，切换时一律清空再写目标值；其余键归用户和客户端，cc-switch 不写也不删。划分方式：

- 整前缀归属：`ANTHROPIC_*`、`AWS_*`、`VERTEX_REGION_*`（Claude）；`GOOGLE_*`（Gemini）——`live/floor.rs:28-30`、`live/floor.rs:172-173`。
- 同前缀下混有无关开关的，**不能**按前缀匹配，必须按白名单列名：如 `CLAUDE_CODE_USE_*`、`GEMINI_*`（`live/floor.rs:13-17`、`live/floor.rs:167-171`）。

---

## 2. 三个应用的关键字段精确规格

### 2.1 Claude Code — `~/.claude/settings.json`

路径：`config.rs:311-324`（`settings.json`；旧安装兼容 `claude.json`）。结构：顶层 `env` 对象 + 顶层若干托管键。

#### 2.1.1 `env` 里 cc-switch 实际托管的键

**按前缀整体归属（`live/floor.rs:30`）**：`ANTHROPIC_`、`AWS_`、`VERTEX_REGION_`。

**按名列出的关键字段（`live/floor.rs:33-44`）**：

| 键 | 用途 | 备注 |
|---|---|---|
| `CLAUDE_CODE_SUBAGENT_MODEL` | 子代理模型 | |
| `CLOUD_ML_REGION` | Vertex 区域 | |
| `GOOGLE_APPLICATION_CREDENTIALS` | Vertex 凭据路径 | |
| `CLAUDE_CODE_OAUTH_TOKEN` / `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` / `CLAUDE_CODE_OAUTH_SCOPES` | 订阅登录长期 token | |
| `CLAUDE_CODE_API_KEY_HELPER_TTL_MS` | 配合顶层 `apiKeyHelper` | |

**协议选择器白名单（`live/floor.rs:18-26`）**：`CLAUDE_CODE_USE_BEDROCK`、`CLAUDE_CODE_USE_VERTEX`、`CLAUDE_CODE_USE_FOUNDRY`、`CLAUDE_CODE_USE_GATEWAY`、`CLAUDE_CODE_USE_MANTLE`、`CLAUDE_CODE_USE_ANTHROPIC_AWS`、`CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD`。
> `CLAUDE_CODE_USE_POWERSHELL_TOOL`、`USE_NATIVE_FILE_SEARCH`、`USE_COWORK_PLUGINS`、`USE_CCR_V2` 等同前缀功能开关**不**托管（`live/floor.rs:15-17`、`live/floor.rs:259-265`）。

**常见 `ANTHROPIC_*` 键（来自预设与热卸载清单，`live/project/claude.rs:128-147`；预设样本 `src/config/claudeProviderPresets.ts:87-97`）**：

| 键 | 说明 |
|---|---|
| `ANTHROPIC_BASE_URL` | 端点 |
| `ANTHROPIC_AUTH_TOKEN` | 走 `Authorization: Bearer` 的凭据（Codex 系、Copilot 默认） |
| `ANTHROPIC_API_KEY` | 走 `x-api-key` 的凭据；两种 Key 字段二选一，预设可用 `apiKeyField` 声明（`claudeProviderPresets.ts:36-38`） |
| `ANTHROPIC_MODEL` | 主模型 |
| `ANTHROPIC_SMALL_FAST_MODEL` | 小快模型 |
| `ANTHROPIC_DEFAULT_OPUS_MODEL` / `..._NAME` / `..._DESCRIPTION` | Opus 档模型 ID / 显示名 / 描述 |
| `ANTHROPIC_DEFAULT_SONNET_MODEL` / `..._NAME` / `..._DESCRIPTION` | Sonnet 档 |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` / `..._NAME` / `..._DESCRIPTION` | Haiku 档 |
| `ANTHROPIC_DEFAULT_FABLE_MODEL` / `..._NAME` / `..._DESCRIPTION` | Fable 档（较新档位） |
| `ANTHROPIC_CUSTOM_HEADERS` | 自定义头 |

**供应商独有（兼容开关/窗口值）env 键（`live/floor.rs:87-116`）**：切入时写入；切走时只删「上一家带进来且值没被改过」的：
`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`、`CLAUDE_CODE_DISABLE_ARTIFACT`、`ENABLE_TOOL_SEARCH`、`CLAUDE_CODE_DISABLE_THINKING`、`DISABLE_INTERLEAVED_THINKING`、`CLAUDE_CODE_ALWAYS_ENABLE_EFFORT`、`CLAUDE_CODE_EXTRA_BODY`、`CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING`、`CLAUDE_CODE_SUBAGENT_MODEL_FORCE`、`CLAUDE_CODE_AUTO_MODE_SERVER`、`CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_CODE_AUTO_COMPACT_WINDOW`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS`、`CLAUDE_CODE_DISABLE_1M_CONTEXT`、`CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT`、`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY`。

**顶层托管键（`live/floor.rs:60-80`）**：`apiKeyHelper`、`apiBaseUrl`、`primaryModel`、`smallFastModel`、`apiKey`、`model`、`fallbackModel`、`modelOverrides`、`modelPicker`、`advisorModel`、`awsAuthRefresh`、`awsCredentialExport`、`gcpAuthRefresh`。

#### 2.1.2 本扩展现状对照（需注意）

现有 `extension.js:697-711` 写入以下键，其中**部分不在 cc-switch 托管清单内**，落地时逐条核实：

| 现有写入键 | cc-switch 口径 | 处置建议 |
|---|---|---|
| `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL` / `ANTHROPIC_SMALL_FAST_MODEL` / `ANTHROPIC_DEFAULT_OPUS_MODEL` / `ANTHROPIC_DEFAULT_SONNET_MODEL` / `ANTHROPIC_DEFAULT_HAIKU_MODEL` / `CLAUDE_CODE_SUBAGENT_MODEL` | 托管（前缀/白名单） | 保留 |
| `ANTHROPIC_AUTH_TOKEN` | 托管 | 保留；可补 `ANTHROPIC_API_KEY` 二选一 |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | 独有字段（`floor.rs:108`） | 保留 |
| `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | 独有字段（`floor.rs:110`） | 保留 |
| `API_TIMEOUT_MS` | **用户键，不托管**（`floor.rs:265` 测试明确保留） | 可写但切换别家时应保留用户值，不随供应商清 |
| `MAX_THINKING_TOKENS` | **不在 cc-switch 任何清单** | 需实测：Claude Code 是否识别此变量；不识别则移除 |
| `CLAUDE_CODE_EFFORT_LEVEL` | **不在清单** | 需实测；cc-switch 独有思考相关键是 `CLAUDE_CODE_DISABLE_THINKING` / `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT` |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | **不在清单** | 需实测后保留或移除 |

#### 2.1.3 非托管字段如何保留

`permissions`、`hooks`、`enabledPlugins`、`statusLine`、`env` 里的无关键、MCP 等一律不动（`live/floor.rs:273-281` 测试；文档 faq-config-files「Claude Code Configuration」）。实现上走 JSON 深合并：只 set/remove 托管键路径，其余对象原样回写。

### 2.2 Codex — `~/.codex/config.toml`（+ `auth.json`）

路径：`codex_config.rs:323`（config 目录）、`codex_config.rs:965-967`（config.toml）、`codex_config.rs:331-333`（auth.json）。

#### 2.2.1 config.toml 托管字段

**顶层关键字段（`live/floor.rs:123-141`）**：

| 键 | 用途 | 备注 |
|---|---|---|
| `model_provider` | 选路，值为 provider id；第三方固定写 `"custom"`（`live/project/codex.rs:24` `ROUTE_ID`） | |
| `model` | 当前模型名 | |
| `review_model` | 评审模型 | |
| `model_reasoning_effort` | 思考强度档位（如 `low/medium/high/xhigh/max`） | 预设模板默认 `high`（`src/config/codexProviderPresets.ts:91`） |
| `plan_mode_reasoning_effort` | 计划模式思考强度 | |
| `model_catalog_json` | 指向 cc-switch 生成的模型目录（有模型映射时写） | `live/project/codex.rs:35` |
| `disable_response_storage` | 旧版残留清理用，不再投影 | `floor.rs:131-134` |
| `experimental_bearer_token` | 兜底写法（顶层） | 现代自定义 provider 读不到顶层，Key 放路由表 |
| `base_url` / `wire_api` | 旧形态顶层 | |
| `openai_base_url` | 把内置 openai 路由改道到别处 | |

**第三方路由表 `[model_providers.custom]`（`floor.rs:152`；模板 `codexProviderPresets.ts:84-103`；写入逻辑 `live/project/codex.rs:401-440`、`530-553`）**：

| 表内键 | 说明 |
|---|---|
| `name` | 供应商显示名 |
| `base_url` | 端点（预设模板带 `/v1`，如 `https://api.moonshot.cn/v1`） |
| `wire_api` | 协议：`responses`（OpenAI Responses）/ Chat Completions 系 / `anthropic` / `gemini_native`；判定函数 `codex_config.rs:1134-1172` |
| `experimental_bearer_token` | 第三方 Key 写这里（**不写 auth.json**） |
| `requires_openai_auth` | `true` 时回退用 auth.json 官方登录凭据；无 Key 且为 true 会被安全闸拒绝切换（`codex.rs:388-397`） |
| `env_key` | 可选：Key 经环境变量传，不落在表里（`services/provider/codex_terminal.rs:137`） |
| `http_headers` / `env_http_headers` / `query_params` | 可选自定义头/查询参数（`codex.rs:426-429`） |

**供应商独有顶层字段（`floor.rs:159-165`）**：`web_search`、`model_context_window`（上下文窗口）、`model_auto_compact_token_limit`（自动压缩阈值）、`model_supports_reasoning_summaries`、`model_verbosity`。

**嵌套在用户自己表里的受管键（`floor.rs:144-149`）**：`agents.default_subagent_model`、`agents.default_subagent_reasoning_effort`、`memories.extract_model`、`memories.consolidation_model`。

> 源码中**未出现** `model_context_window` 写进路由表的通用模板；它在顶层（独有字段）。`model_reasoning_effort` 在顶层。`model_catalog_json` 是顶层指针。

#### 2.2.2 多供应商表策略：覆盖同一个 `custom` 表，不是每一家独立表

- 第三方一律写 `[model_providers.custom]`（`codex.rs:24`）；切到官方时不写选路，已有的 `custom` 表改成休眠形态（去掉真实 Key，保留占位地址）或移除（`codex.rs:862-912`）。
- cc-switch 自己旧版写过的保留 id 表（`cc-switch`、`cc-switch-N` 等）会被识别并改名/清理；**用户自己的其他 provider 表不动**（`codex.rs:827-859`；文档 faq「`[mcp_servers]`、`[projects]`、你自己的其他 provider 表、注释和格式都保留」）。

#### 2.2.3 `~/.codex/auth.json` 的用途

- **只存 OpenAI 官方 ChatGPT 登录**（`codex login` 写入）；第三方 API Key **不写** auth.json，写 config.toml 路由表的 `experimental_bearer_token`（文档 providers-switch「Codex」；`codex.rs:11`、`371-383`）。
- 切到第三方时官方登录默认**删除**；是否保留由设置「Keep official login for direct switches」控制（默认关 = 删；Routing 模式下永远保留）。删除前把登录暂存到 `~/.cc-switch/codex-login-stash.json`，切回官方时原样还原（文档 faq「auth.json」段；`codex_direct.rs:390-394`）。
- 预设行里的 `auth: { OPENAI_API_KEY: "..." }` 只是**Key 的来源载体**：后端读出后写进路由表，不落到 auth.json（`codex.rs:371-377`；`codexProviderPresets.ts:62-67`）。

#### 2.2.4 TOML 注释/其它表保留策略

- Rust 侧用 `toml = 0.8` + `toml_edit = 0.22`（`src-tauri/Cargo.toml:49-50`）；`toml_edit` 保留注释、空白和表序，只增量改托管键/表。
- 写出前 `toml::from_str` 整份解析校验，失败不写（`codex_config.rs:1014-1016`）；auth.json 与 config.toml 两步原子写，第二步失败回滚第一步（`codex_config.rs:973-1033`）。
- Codex 自管的 MCP 配置在写出时从旧文本保留（`codex_config.rs:997-1013`）。

### 2.3 Gemini CLI — `~/.gemini/.env` + `~/.gemini/settings.json`

路径：`gemini_config.rs:18-20`（.env）、`gemini_config.rs:289-291`（settings.json）。

#### 2.3.1 `.env` 托管键（`live/floor.rs:172-187`；`live/project/gemini.rs:24-26`）

| 键 | 说明 |
|---|---|
| `GOOGLE_` 前缀全部 | 连接与鉴权（含 `GOOGLE_API_KEY`、`GOOGLE_GEMINI_BASE_URL`、`GOOGLE_GENAI_USE_VERTEXAI`、`GOOGLE_CLOUD_PROJECT` 等） |
| `GEMINI_API_KEY` | 第三方/代理 Key（显式列出，不按 `GEMINI_` 前缀） |
| `GEMINI_MODEL` | 模型名 |
| `GEMINI_API_KEY_AUTH_MECHANISM` | Key 放 `x-goog-api-key` 头还是 `Authorization: Bearer` |
| `GEMINI_CLI_CUSTOM_HEADERS` | 自定义头 |
| `GEMINI_DEFAULT_AUTH_TYPE` | 默认认证方式 |
| `GEMINI_CLI_USE_COMPUTE_ADC` | ADC 开关 |
| `CODE_ASSIST_ENDPOINT` / `CODE_ASSIST_API_VERSION` | Google 登录服务地址/版本 |

> `GEMINI_CLI_HOME`、`GEMINI_SANDBOX`、`GEMINI_SYSTEM_MD`、遥测开关等同前缀项**不**托管（`floor.rs:169-171`）。
> `GOOGLE_API_KEY` 与 `GEMINI_API_KEY` 是两个变量：cc-switch 严格校验时三者任一即可（`gemini_config.rs:268-274`）；CLI 实际优先读哪个 **需实测**。

#### 2.3.2 `settings.json` 托管键（`floor.rs:190-191`；`gemini.rs:131-137`）

| 路径 | 取值 | 说明 |
|---|---|---|
| `security.auth.selectedType` | `oauth-personal`（Google 官方）/ `gemini-api-key`（第三方、代理） | 由供应商类型决定，不读文件里的旧值（`gemini.rs:33-36`、`19-21`） |
| `model.name` | 模型名 | 对应 CLI `/model` 选择；行里没有就删除该键 |

其余字段（`mcpServers`、`model.compressionThreshold`、`security.auth.useExternal`、`ui.theme` 等）全部保留（`gemini.rs:206-217` 测试）。

#### 2.3.3 `.env` 行级合并策略（保注释/行序/用户变量）

- **不是** parse→serialize 往返（那会丢注释、空行、无效行、重复定义并重排）。先按 `gemini_floor_env` 清掉命中行，再追加/写入目标键；注释、空行、无关行原样保留（`gemini.rs:3-4`；`gemini_config.rs:95-134`）。
- 定向删除按「键名 + 值」双匹配：只删扩散出去的那一份；同名不同值的用户行保留；重复定义只删命中那条（`gemini_config.rs:101-103`、`542-555`）。
- 解析宽容：跳过空行、注释、无效行；认 `export KEY=VALUE`；去引号与行内注释口径同 dotenv（`gemini_config.rs:25-80`）。
- 两个文件在同一次操作里一起更新（文档 faq「Gemini CLI Configuration」）。

---

## 3. cc-switch 内置预设清单（节选，来自 `src/config/`）

> 字段以预设 `settingsConfig` / `config` 为准；端点与模型为预设默认值，Key 留空由用户填。

### 3.1 Claude Code（`claudeProviderPresets.ts`）

| 预设 | 端点 | 默认模型 | 备注 |
|---|---|---|---|
| Claude Official | （不写端点） | — | `env: {}`，走本机 OAuth 登录态（`...:100-115`） |
| TokenPlus | `https://api.tokenplus.cn` | `deepseek/deepseek-v4.1-flash-1017` | Key 字段 `ANTHROPIC_API_KEY`；另配 Sonnet/Haiku/Opus/SmallFast 档（`...:79-98`） |
| Kimi | `https://api.moonshot.cn/anthropic` | `kimi-k3.1-pro` | 四档同模型；`ANTHROPIC_AUTH_TOKEN`（`...:117-141`） |
| Kimi Global | `https://api.moonshot.ai/anthropic` | `kimi-k3.1-pro` | 海外变体（`...:143-165`） |
| PackyCode | `https://www.packyapi.net` | 预设内 | 聚合（`...:216-238`） |
| APINebula | `https://apinebula.cc` | 预设内 | 聚合（`...:239-254`） |
| AICodeMirror | `https://api.aicodemirror.net` | 预设内 | （`...:255-275`） |
| hao.ai | `https://api.hao.ai/anthropic` | 预设内 | （`...:319-337`） |

### 3.2 Codex（`codexProviderPresets.ts`）

| 预设 | 端点 / 形态 | 默认模型 | 备注 |
|---|---|---|---|
| OpenAI Official | `auth: {}`，`config: ""` | — | `providerType: codex_oauth`，走 ChatGPT 登录，无静态 Key（`...:231-246`） |
| GitHub Copilot | `https://api.githubcopilot.com` | `gpt-6-astra` | `requiresOpenAiAuth: false`；OAuth；自带模型目录（`...:247-303`） |
| Kimi | `https://api.moonshot.cn/v1` | `kimi-k3.1-pro` | `wire_api="responses"`，`requires_openai_auth=true`，`model_reasoning_effort="high"`（`...:305-373`） |
| Kimi Global | `https://api.moonshot.ai/v1` | 同 Kimi | 海外（`...:374-417`） |
| PackyCode / APINebula / AICodeMirror / PatewayAI / Modelflare / hao.ai / StringAI / FennoAI / RunAPI / ModelGo / OpenModel / BuyToken / 88API 等 | 各自 base_url | 预设内 | 同模板生成 |

第三方模板标准 TOML（`codexProviderPresets.ts:84-103`）：

```toml
model_provider = "custom"
model = "<model>"
model_reasoning_effort = "high"

[model_providers.custom]
name = "<name>"
base_url = "<base_url>"
wire_api = "responses"
requires_openai_auth = true
```

### 3.3 Gemini CLI（`geminiProviderPresets.ts`）

| 预设 | 端点 | 默认模型 | 备注 |
|---|---|---|---|
| Google Official | （不写端点） | — | `env: {}`，`selectedType=oauth-personal`（`...:48-67`） |
| PackyCode | `https://www.packyapi.net` | `gemini-3.8-flash` | 不预置 Key（`...:68-94`） |
| APINebula | `https://apinebula.cc` | `gemini-3.8-flash` | 带 `GEMINI_API_KEY` 占位（`...:95-115`） |
| AICodeMirror | `https://api.aicodemirror.net` | `gemini-3.8-flash` | （`...:116-141`） |
| PatewayAI | `https://api.pateway.ai` | `gemini-3.8-flash` | （`...:142-163`） |
| hao.ai | `https://api.hao.ai/gemini` | `gemini-3.8-flash` | （`...:164-186`） |
| StringAI | `https://www.string.ink` | `gemini-3.8-flash` | （`...:187-209`） |
| FennoAI | `https://api.fenno.ai` | `gemini-3-flash-preview` | （`...:210-233`） |

### 3.4 「上下文窗口 / 思考强度 / 最大输出」落到哪个字段

| 维度 | Claude Code | Codex | Gemini CLI |
|---|---|---|---|
| 上下文窗口 | `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（独有，`floor.rs:108`） | `model_context_window`（顶层独有，`floor.rs:161`）；压缩阈值 `model_auto_compact_token_limit`（`floor.rs:162`） | cc-switch 不管窗口值 |
| 思考强度 | `CLAUDE_CODE_DISABLE_THINKING` / `DISABLE_INTERLEAVED_THINKING` / `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT`（`floor.rs:97-99`）；**不写** `MAX_THINKING_TOKENS`/`EFFORT_LEVEL` | `model_reasoning_effort`（顶层托管，`floor.rs:129`） | 不托管 |
| 最大输出 | `CLAUDE_CODE_MAX_OUTPUT_TOKENS`（独有，`floor.rs:110`） | 无对应托管键 | 不托管 |
| 模型分档 | `ANTHROPIC_DEFAULT_OPUS/SONNET/HAIKU/FABLE_MODEL` + `ANTHROPIC_MODEL` + `ANTHROPIC_SMALL_FAST_MODEL` | 顶层 `model`（+ `review_model`、目录 `model_catalog_json`） | `GEMINI_MODEL`（env）+ `model.name`（settings.json） |

---

## 4. 边界与安全（cc-switch 做法 → 本扩展对照要求）

1. **解析失败不写入**：JSON/TOML 读不了或解析不过时，读取侧容错成空对象，但写出前校验不过就中止、不覆盖原文件（`claude_direct.rs:38-46`；`codex_config.rs:1014-1016`）。
2. **首次写前备份**：每个文件第一次被本扩展改写前，把原文件字节复制到备份目录，每文件只备一次；附 `.source` 记原路径（`engine.rs:165-185`）。
3. **保留用户字段**：只改托管键/表；用户手改的无关键、注释、空行、行序、其它 provider 表、MCP、hooks、permissions、插件、状态行全部不动。
4. **原子写入 + 权限**：先写同目录临时文件并 fsync，再 rename 替换；含 Key 的文件 Unix 权限 `0600`，目录 `0700`（`engine.rs:149-157`；`gemini_config.rs:157-189`）。
5. **密钥存放**：Key 只存本机 `context.globalState`（不进工作区、不上云）；落盘到 CLI 配置文件时按上面的字段写入，不写进日志/状态栏/面板回显（面板只显示掩码：前 4 + 后 4，现状 `extension.js:681`）。
6. **官方 OAuth 切回**：
   - Claude 官方预设 `env: {}`：不写 Base URL/Key，删掉第三方路由键，回到本机登录态（`claudeProviderPresets.ts:100-115`；测试 `claude_direct.rs:517-549`）。
   - Codex 官方：不写 `model_provider`，`custom` 表去 Key 休眠；auth.json 的官方登录按设置保留或暂存还原（`codex_direct.rs:390-394`）。
   - Gemini 官方：`selectedType=oauth-personal`，清掉 `GOOGLE_*`/`GEMINI_API_KEY` 等 env 键（`gemini.rs:61-65`）。
7. **写锁**：同一应用的切换、编辑、删预设等所有写路径串行化，避免并发写坏配置（`engine.rs:187-189`）。扩展单进程内可用 Promise 队列实现。
8. **坏文件自愈**：配置文件被外部写坏（如半截 JSON）时，本扩展只报错提示，不强行重写覆盖；备份目录可找回上一版。

---

## 5. termux-file-bridge v0.8.0 改造设计（可照此写代码）

> 现状：`extension.js:617-929` 只有 Claude 一个面板；globalState 键 `aiKeys` / `aiOverrides` / `aiCustom` / `aiRemoved`（Claude 专用）；预设 8 个（`AI_PRESETS`，`extension.js:627-650`）；测试 S43–S58（`test_extension.js:516-597`）。
> 目标：面板内三个应用 Tab（Claude Code / Codex / Gemini CLI），各自独立供应商列表、激活态检测、写入器；**v0.7.0 旧数据不丢**。

### 5.1 数据结构（globalState）

#### 5.1.1 新键（建议命名空间 `ai.v1`）

```js
// ai.v1 = {
//   claude:  { providers: [...], keys: {<id>: key}, removed: [<id>] },
//   codex:   { providers: [...], keys: {...}, removed: [...] },
//   gemini:  { providers: [...], keys: {...}, removed: [...] },
// }
```

各应用 provider 对象形状：

```js
// Claude
{ id, name, category, base, authField: 'AUTH_TOKEN'|'API_KEY',
  fast, opus, timeoutMs,
  models: [{ name, contextK, thinking: 'off'|'low'|'medium'|'high', maxOutput }],
  source: 'preset'|'override'|'custom' }

// Codex
{ id, name, category, baseUrl, wireApi: 'responses'|'chat'|'anthropic'|'gemini_native',
  reasoningEffort: 'low'|'medium'|'high'|'xhigh'|'max', contextWindowK,
  models: [{ name, contextK, reasoning: '...' }],
  source: 'preset'|'override'|'custom' }

// Gemini
{ id, name, category, baseUrl, authType: 'oauth'|'api-key',
  models: [{ name }],
  source: 'preset'|'override'|'custom' }
```

`keys` 只存密钥；`removed` 存被用户删掉的预设 id；`source` 区分内置预设、预设被编辑的覆盖项、用户自定义项。

#### 5.1.2 v0.7.0 数据兼容与迁移

- 旧键保持只读兼容：`aiKeys`（Claude 密钥表）、`aiOverrides`（Claude 预设覆盖）、`aiCustom`（Claude 自定义）、`aiRemoved`（Claude 删预设）。
- 首次加载时做一次性迁移（幂等）：
  1. 读旧四键；把 `aiOverrides[id]`、`aiCustom[]`、`aiRemoved[]`、`aiKeys` 折叠进 `ai.v1.claude`；
  2. 写入 `ai.v1`；**不删旧键**（回滚/排查用）；之后读取优先 `ai.v1`，缺失字段回退旧键。
- 迁移后 Claude 既有面板数据（密钥、覆盖、自定义、删除记录）必须全部可见可用，对应测试沿用 S43–S58 口径。

### 5.2 每应用 Writer 精确算法

公共前置：读文件 → 解析校验 → 校验不过：不写、弹错、结束；通过则先备份（若该文件未备过）→ 内存中算出新内容 → 临时文件 + rename 落盘 + `0600`。

#### 5.2.1 Claude Writer（JSON merge，`~/.claude/settings.json`）

1. `JSON.parse`；失败 → 报错不写（现状 `extension.js:665-667` 容错读 `{}`，但写出前必须再校验一次原文件可解析）。
2. 托管 env 键清单（按 2.1.1）：`ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`（二选一，按 `authField`）、`ANTHROPIC_MODEL`、`ANTHROPIC_SMALL_FAST_MODEL`、`ANTHROPIC_DEFAULT_OPUS_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL`、`ANTHROPIC_DEFAULT_HAIKU_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL`、`CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS`。
3. 写入目标值；上一家有而目标没有的托管键 → `delete`（不是留空串；墓碑机制 v0.8.0 可简化，理由：code-server/Termux 场景 CLI 多为新开会话。若要对齐热重载，可留二期）。
4. 非托管顶层键与 `env` 非托管键原样保留（`permissions`/`hooks`/`enabledPlugins`/`statusLine`/`API_TIMEOUT_MS`/`OTHER` 等）。
5. `API_TIMEOUT_MS`：随供应商写，但切别家时不删除用户手改值（cc-switch 口径是用户键）。
6. `MAX_THINKING_TOKENS`、`CLAUDE_CODE_EFFORT_LEVEL`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`：**先标注需实测**；一期保留现有写法但在代码注释中标注非 cc-switch 托管键。

#### 5.2.2 Codex Writer（TOML 读改写，`~/.codex/config.toml`）

扩展当前为单文件 `extension.js`、无 npm 依赖（`package.json` 无 `dependencies`）。两条路线，一期选 **A**：

- **路线 A（推荐，无依赖，文本级改写，保注释）**：
  1. 按行解析为结构：顶层 `key = value` 行；`[section]` 表头；表内行；注释行；空行。
  2. 托管顶层键：`model_provider`、`model`、`model_reasoning_effort`、`review_model`、`model_catalog_json`、`openai_base_url`。逐键定位现有行 → 改值；不存在且需写 → 插在文件顶部托管区；目标没有且是本扩展上一次写的 → 删行（用户自建的同名键不动，按 5.2.3 标记区分）。
  3. `[model_providers.custom]` 表：定位该表（不存在则在文件末尾追加）；表内写 `name`、`base_url`、`wire_api`、`experimental_bearer_token`、`requires_openai_auth`；用户在该表内手改的其它键保留。
  4. 切官方：删 `model_provider` 行；`custom` 表去 `experimental_bearer_token`（休眠）或整表移除（二选一，建议去 Key 休眠，对齐 cc-switch）。
  5. 注释、`[mcp_servers.*]`、`[projects.*]`、用户自建 provider 表逐字保留。
  6. 写出前用一个极简 TOML 行解析器自检：表头配对、字符串引号闭合；过不了不写。
- **路线 B（折衷，若可加依赖）**：引入 `toml`/`@iarna/toml` 之类纯 JS 库序列化——代价是**注释和格式会丢**，需在文档/设置里告知用户；不推荐一期采用。
- `auth.json`：一期**不创建、不修改、不删除**第三方 Key（对齐 cc-switch：第三方 Key 只进 config.toml）。官方登录态文件保持原样；切到第三方时不碰它（暂存/还原逻辑二期）。

#### 5.2.3 Gemini Writer（`.env` 行级 merge + `settings.json` merge，`~/.gemini/`）

**.env**（对齐 `gemini_config.rs:106-134`）：
1. 逐行扫描：跳过空行/注释；认 `export KEY=VALUE`；解析 `KEY=VALUE`。
2. 先清命中托管键（`GOOGLE_*`、`GEMINI_API_KEY`、`GEMINI_MODEL`、`GEMINI_API_KEY_AUTH_MECHANISM`、`GEMINI_CLI_CUSTOM_HEADERS`、`GEMINI_DEFAULT_AUTH_TYPE`、`GEMINI_CLI_USE_COMPUTE_ADC`、`CODE_ASSIST_ENDPOINT`、`CODE_ASSIST_API_VERSION`）的旧行；删除按「键+值」双匹配，同名不同值的用户行保留。
3. 目标键值写入：优先复用文件中同键行位置，否则追加到文件末尾；保留其它行、注释、空行、行序。
4. 官方 OAuth 卡：不写 `GEMINI_API_KEY`/`GOOGLE_API_KEY`/端点，只清第三方托管行。

**settings.json**：
1. `JSON.parse`，失败不写。
2. 只改 `security.auth.selectedType`（`oauth-personal` / `gemini-api-key`）与 `model.name`；所在对象其它键、`mcpServers` 等全部保留。
3. 两个文件同一次 apply 内先后写；settings.json 写失败时 .env 不回滚以外的动作需提示用户（一期不做跨文件事务，注释标明）。

#### 5.2.4 apply 前校验 / 失败回滚

- 校验：端点 URL 可解析；必填模型名非空；第三方卡必须有 Key（官方/OAuth 卡豁免）；Codex `wire_api` 在枚举内；Gemini 非 OAuth 卡必须有 Key 变量。
- 回滚：写出前已备份；单文件写入失败（临时文件 rename 失败等）保留原文件不变；面板弹错并提示备份路径。
- 备份目录：`~/.termux-file-bridge/backups/`（结构 `backups/live-first-write/<哈希>-<文件名>` + `.source`，对齐 `engine.rs:165-185`）。

### 5.3 面板 UI 与入口设计

#### 5.3.1 面板结构

- 顶部三个 Tab：**Claude Code / Codex / Gemini CLI**；Tab 标题旁显示当前激活供应商名。
- 每 Tab 内：供应商卡片列表（沿用现有卡片样式 `extension.js:845-903`）：
  - 头部：名称、分类徽章、激活徽章（「当前 · 模型 · 窗口 · 思考」）、密钥掩码徽章、连通状态。
  - 端点行。
  - 模型芯片：点击即 apply（带该模型的窗口/思考/输出参数）。
  - 操作行：设密钥/改密钥、测连通、编辑、删除、恢复默认、自定义供应商（Codex/Gemini 同构）。
- 面板顶部按钮：刷新、添加自定义供应商、恢复默认预设；附注当前应用配置文件路径与「需重启」提示（Claude 可热重载；Codex/Gemini 切换后提示重启 CLI）。

#### 5.3.2 激活态检测（读各自配置文件判断，不靠 globalState 猜测）

- Claude：读 `~/.claude/settings.json` 的 `env.ANTHROPIC_BASE_URL` + `env.ANTHROPIC_MODEL`，与供应商 `base` + 模型匹配；无 Base URL 视为「官方/未配置」。
- Codex：解析 `config.toml` 顶层 `model_provider`；若为 `custom`，读 `[model_providers.custom].base_url` 匹配供应商；无 `model_provider` 视为官方。
- Gemini：读 `.env` 的 `GOOGLE_GEMINI_BASE_URL` / `GEMINI_API_KEY` 有无；读 `settings.json` 的 `security.auth.selectedType` 与 `model.name` 匹配。

#### 5.3.3 测连通（三家请求格式不同）

| 应用 | 请求 | 鉴权 | 备注 |
|---|---|---|---|
| Claude | `POST {base}/v1/messages`，body `{model, max_tokens:1, messages:[{role:'user',content:'ping'}]}` | `x-api-key` 与 `Authorization: Bearer` 都带 + `anthropic-version: 2023-06-01`（现状 `extension.js:719-737`） | 200 即通；401/404 显示状态码与片段 |
| Codex | 优先 `GET {base_url}/models`（Bearer Key）；不行再 `POST {base_url}/chat/completions` 或 `/responses`（按 `wire_api`） | `Authorization: Bearer <key>` | 具体哪家上游认哪个端点 **需实测**；一期用 `/models` 探针，失败给出状态码 |
| Gemini | `GET {base_url}/v1beta/models?key=<key>`；备选头 `x-goog-api-key: <key>` / `Authorization: Bearer <key>` | 二选一 | 头名与 query 参数支持度 **需实测** |

超时统一 15s（现状口径）；结果回传 `{ok, ms, msg}`，面板就地显示（沿用 `conn` 消息，`extension.js:750-757`、`907`）。

#### 5.3.4 入口提案

- 命令面板：保留 `termuxFileBridge.openAiPanel`（打开面板，默认 Claude Tab）；可另加 `termuxFileBridge.switchAiProvider` 快速切换（QuickPick 列三家供应商）。
- 状态栏：现有 AI 纯图标按钮（`extension.js:1113-1115`，prio 97）打开面板；不新增更多按钮，避免挤占状态栏。
- 设置菜单：现有菜单「打开 AI 模型切换面板」条目（`extension.js:1162`）保留；菜单内补「打开备份目录」「恢复某文件备份」入口（二期）。
- `package.json`：命令标题随 v0.8.0 改为「打开 AI 供应商切换面板（Claude / Codex / Gemini）」；预设版本号升 `0.8.0`。

### 5.4 可验收测试用例清单（沿用 `test_extension.js` mock 风格）

测试基础设施：`process.env.HOME = 临时目录`（`test_extension.js:12-16`）；mock `vscode`、webview 面板与消息回调（`test_extension.js:27-109`）；`globalState` 用 Map 模拟。新增用例在 S58 之后接续编号 S60+。

**迁移与数据兼容**
- S60 预置旧键 `aiKeys/aiOverrides/aiCustom/aiRemoved`（Claude），加载后面板供应商列表、密钥掩码、自定义项、删除记录与迁移前一致；`ai.v1` 已生成。
- S61 旧键缺失时新结构默认空，不报错。

**Claude（沿用 S43–S58 口径回归）**
- S62 无密钥 apply 被拒；设密钥后 apply 写入 Base URL/模型/Auth Token。
- S63 切供应商后上一家托管模型键被替换；`permissions`、`hooks`、`env.OTHER`、`API_TIMEOUT_MS` 等无关字段保留（对齐 S48）。
- S64 配置文件为坏 JSON（`{`）时 apply 不写、报错提示，原文件不变。
- S65 首次 apply 前在 `backups/live-first-write/` 留备份；第二次 apply 不重复备份。

**Codex**
- S66 初始 `~/.codex/config.toml` 含注释、`[mcp_servers.fetch]`、用户自建 `[model_providers.myown]`；apply 第三方后：顶层 `model_provider="custom"`、`model`、`model_reasoning_effort` 写入；`[model_providers.custom]` 表含 `name/base_url/wire_api/experimental_bearer_token/requires_openai_auth`；注释、MCP 表、`myown` 表原样保留。
- S67 切另一第三方：`custom` 表被覆盖为新端点/Key，旧表残留键清掉；`auth.json` 未被创建或修改。
- S68 切官方卡：`model_provider` 行移除；`custom` 表无 `experimental_bearer_token`；用户表保留。
- S69 config.toml 为坏 TOML（表头不配对）时 apply 不写、报错。
- S70 激活态检测：写入后 state 里 codex active 匹配对应 base_url。

**Gemini**
- S71 初始 `.env` 含注释、`GEMINI_SANDBOX=docker`、`DEBUG=1`、两行同名 Key（值不同）；apply 第三方后：托管行被替换，注释/`GEMINI_SANDBOX`/`DEBUG`/同名不同值行保留，行序不变。
- S72 settings.json 含 `mcpServers`、`model.compressionThreshold`、`security.auth.useExternal`；apply 后仅 `security.auth.selectedType` 与 `model.name` 改变，其余保留。
- S73 切官方 OAuth：`.env` 托管 Key/端点行清除；`selectedType=oauth-personal`；不写 Key。
- S74 `.env`/`settings.json` 缺失时自动创建；坏文件不写、报错。
- S75 激活态检测：按 `.env` 端点与 settings.json `selectedType` 判定 active。

**通用**
- S76 三家 apply 成功后面板收到刷新 state；连通测试假密钥返回 `ok:false`（对齐 S49）。
- S77 自定义供应商可添加/编辑/删除；预设可删除并可恢复默认（对齐 S47/S55/S56/S58 三家各一遍）。
- S78 密钥只存 globalState，不出现在状态栏文本、日志输出与面板回显（仅掩码）。

---

## 6. 不确定项（需实测 / 按官方文档核实，未编造字段）

1. `MAX_THINKING_TOKENS`、`CLAUDE_CODE_EFFORT_LEVEL`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`：**不在** cc-switch 托管清单（`floor.rs` 全量核对）；Claude Code 当前版本是否读取这些变量需实测，不识别则从写入逻辑移除。
2. Codex 连通探针端点：`/models`、`/chat/completions`、`/responses` 各上游支持不一；`wire_api` 取值枚举以 Codex CLI 本地配置文档为准（源码判定见 `codex_config.rs:1134-1172`）。
3. Gemini Key 传递方式：`?key=` query、`x-goog-api-key` 头、`Authorization: Bearer` 三者在各第三方网关上的支持度需实测；`GEMINI_API_KEY` 与 `GOOGLE_API_KEY` 的优先读取顺序需实测。
4. Codex `auth.json` 官方登录的暂存/还原、`requires_openai_auth` 回退行为：一期不实现，二期按文档 `codex_direct.rs:390-394` 口径补。
5. Claude 热卸载墓碑机制（空串过渡 + 延迟清扫）：一期可简化为直接删键；若目标运行环境 CLI 常驻，再二期补墓碑。
6. cc-switch Routing / Aggregation 模式（本地代理、格式转换、故障转移）：本扩展不实现，文档中仅作机制说明。
7. 预设清单会随上游版本更新；本设计摘录的端点/模型名以克隆 main 快照为准，打包前应核对 `src/config/*ProviderPresets.ts` 最新值。
