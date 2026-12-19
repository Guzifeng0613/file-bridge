# Termux 文件桥（termux-file-bridge）v0.12.3

为 Termux + code-server（骁龙安卓平板免 root 场景）设计的一体化文件 / 工作区 / Git / AI 供应商管理扩展。

沙箱事实：Termux 家目录对外面（系统文件管理器 / 其他 App）不可见；外面也进不了沙箱。
因此需要一份手机文件管理器可见的镜像。**v0.10.0 起镜像默认双向同步**：工作区 ↔ 手机镜像同步增 / 改 / 删（`termuxFileBridge.twoWay` 默认 `true`）；把 `twoWay` 设为 `false` 可退回旧版单向（工作区 → 手机目录，只出不进）。**v0.10.1 起默认「手动同步优先」**：只在刚进入 VS Code（插件激活）时自动校验并双向同步一次，并显示通知进度条 + 「文件桥·同步进度」面板；之后改动默认**不会**自动同步（`termuxFileBridge.autoSync` 默认 `false`，且不启动镜像轮询定时器），需要点状态栏云图标 / 进度面板里的「立即同步」按钮 / 命令面板「立即同步」才双向同步一次。若希望手机侧改完约 2–3 秒自动回传、VS Code 保存后自动同步，把 `autoSync` 打开即可（设置项或设置菜单开关）。

---

## 零点零零九、v0.12.3：快捷键（默认仅复制手机侧目录路径 Ctrl+Shift+C，其余命令可自定义）

- **默认快捷键只有一条**：`package.json` `contributes.keybindings` 仅给 `termuxFileBridge.copyPhonePath`（复制手机侧目录路径）配置 `ctrl+shift+c`，并带 `when: "!terminalFocus"`（终端聚焦时保留 VS Code 终端自己的 Ctrl+Shift+C 复制）；其余所有文件桥命令默认都不带快捷键。
- **「文件桥·设置」新增「快捷键」区块**（位于 AI 模型切换之后，样式与其他卡片一致）：列出 17 条文件桥实质命令（复制手机侧目录路径、立即同步、打开设置、打开工作区管理、打开手机文件管理、打开 Git 仓库面板、打开 AI 模型切换、AI 模型切换 Claude/Codex/Gemini、AI 一键切换、切换存储模式、迁移到共享存储、查看同步记录/进度、开关变更自动同步、修改工作区目录、修改镜像目录），`menu` / `openWorkspaceManager` 重复别名不重复列。每行显示命令名 + 当前快捷键（「Ctrl+Shift+C（默认）」/自定义组合 /「未设置」）+「设置」按钮。
- **自绘快捷键弹层**（无原生 QuickPick / QuickInput）：录制区监听 `keydown` 并 `preventDefault`，实时显示规范化组合（如 `Ctrl+Alt+K`）；只按修饰键不完成；无修饰键的普通单键 / 单独 F 键拒绝并提示「需要包含 Ctrl/Alt/Shift 等修饰键」；Esc 取消弹层；显示当前值；与其它文件桥命令冲突时内联报错不关弹层并指出冲突命令名（前端 + 后端双校验）；若组合常见于 VS Code 内置快捷键会给出提示但仍允许保存；按钮「保存」「清除」「取消」；保存成功写盘、关闭弹层、toast 并刷新列表。
- **安全读写用户 `keybindings.json`**：通过 `context.globalStorageUri` 上两级推 User 目录（缺省回退 `~/.local/share/code-server/User/keybindings.json`），目录/文件不存在自动创建；JSONC 解析支持 BOM、`//` 与 `/* */` 注释、尾逗号，字符串内 `//` / `/* */` 不误处理；解析失败给出中文错误且绝不覆盖原文件；只增删改 `command` 为 `termuxFileBridge.*`（含负命令）的条目，保留其它条目与注释原文；临时文件 + rename 原子写。
- **自定义 / 清除 / 恢复默认**：自定义时先删除该命令旧用户条目再加 `{ "key": "...", "command": "termuxFileBridge.xxx" }`；改 `copyPhonePath` 时额外写入 `{ "key": "ctrl+shift+c", "command": "-termuxFileBridge.copyPhonePath" }` 移除默认，避免新旧键同时生效；清除会删除该命令的用户条目与负命令条目（`copyPhonePath` 回到 `Ctrl+Shift+C（默认）`，其余回到「未设置」）；区块底部「全部恢复默认」经自绘确认弹层后清空所有 `termuxFileBridge.*` 用户/负条目；另有「打开 VS Code 快捷键页」按钮（命令面板 `workbench.action.openGlobalKeybindings` 搜「文件桥」）。点击设置页「刷新」或重开面板即可读到外部修改后的 keybindings.json。
- 测试：全量 `node test_extension.js` **629 项断言全绿**；code-server + 无头 Chromium E2E 覆盖默认显示、自定义录制 Ctrl+Alt+K 写盘回显、冲突不关弹层、清除、copyPhonePath 负命令、全部恢复默认与 v0.12.2 功能回归（详见 `docs/19-v0.12.3-验收记录.md`）。

---

## 零点零零八、v0.12.2：AI 模型切换面板审计修复（测连通 / 思考强度 / 自定义模型）

- **「测连通」修复**：
  - 前端按钮按「当前激活模型」发起测试（若该供应商未激活则测第一个模型），`op:'test'` 显式带 `model`；后端未收到 `model` 时也优先回退当前激活模型，不再永远测 `models[0]`。
  - 按钮点击后显示「测试中…」并禁用防连点；测试结果按 `app:id` 存入前端 `connState`，`aiState` 重渲染（如 apply/编辑后）不会清空结果；连接结果 `conn` 携带 `model`，标题提示测试的模型。
  - 官方态统一：Claude 的 `anthropic` 预设补 `official:true`，`applyAi` 统一按 `!p.official && !key` 判密钥；Claude / Codex 官方账号态测连通分别提示「官方登录态无需 API 端点，请直接运行 claude / codex」，Gemini 官方 OAuth 提示「官方 OAuth 登录态无需 API 端点，请直接运行 gemini」。
  - Claude 测试请求改用更兼容的 `max_tokens: 16`（保留 `content-type` / `x-api-key` / `authorization` / `anthropic-version` / `accept`）；错误信息解析服务端 JSON `error.message`（截断 160 字）并显示 `HTTP <状态>：<message>`；网络/超时给出中文原因（连接被拒 / 域名解析失败 / 连接被重置 / TLS 失败 / 请求超时）。
- **「思考强度 / 上下文长度」修复**：
  - 卡片「思考强度」不再调用原生 `showQuickPick`，改为 AI 面板内自绘单选弹层（`op:'think'` + `type:'choice'`，选项：跟随模型预设 / 关 / 低 / 中 / 高，当前值预选）；点确定才写、取消不写，写入后回 `ovClose` 并刷新卡片 badge/chips。
  - 修复自定义供应商（`aiCustom`）的思考覆盖此前只写预设 `ov` 不生效的问题：自定义供应商的思考覆盖写入 `aiCustom` 对应项并清理同名 `ov`。
  - `thinkingOverride` 优先于单模型 `thinking`：卡片显示「思考覆盖: 档位」badge、模型 chip 标「（覆盖）」；编辑弹层 hint 提示当前存在覆盖、可回卡片改回「跟随模型预设」。
  - 模型编辑器归一化：`maxOutput=0`（旧 Codex/Gemini 预设「不限制」）在编辑时归一化为 32000，打开旧预设直接保存不再报「最大输出需为大于 0 的数字」；上下文/思考/最大输出/超时在编辑保存后重新打开完整回显。
  - 模型名校验改为只禁止空白/控制字符，**允许冒号**（如 `qwen3:32b`、`deepseek-r1:free`）；前端与后端一致，空名/重名报错保留并指明第几个模型；旧 spec 字符串（`name:contextK:thinking:maxOutput`）兼容路径不变。
  - 模型名称/自定义数值输入框回车不再误触发表单整体提交：改为阻止冒泡并跳到下一字段/下一张卡片/添加按钮；`＋ 添加模型`与删除按钮显式 `type=button`；删除仍至少保留 1 个模型。
- **「添加自定义供应商 / 添加模型」修复**：
  - 新增自定义供应商时 `base URL` 输入框不再预填示例值（`value` 留空），改用 placeholder 提示（Claude `https://api.example.com/anthropic`、Codex `https://api.example.com/v1`）；编辑已有供应商仍回显真实 base。
  - 逐项校验默认模型卡片（200k / 中 / 32000 / 空名称）、添加多个模型、删除、重命名、重复名/空名报错不关弹层且保留输入；自定义供应商保存后出现在列表、可设密钥、可编辑（编辑后留在 `aiCustom` 不落入预设 `ov`）、可删除。
  - Codex `wire_api`（responses / chat）与请求超时下拉在新增/编辑/回显链路正常带入；自定义供应商 `apply` 写 Claude 配置时 `CLAUDE_CODE_MAX_CONTEXT_TOKENS = contextK * 1024`、输出/思考/超时与档位一致。
- 测试：全量 `node test_extension.js` **595 项断言全绿**（新增本地 mock HTTP server 真实请求级测试：Claude 200/401/404、Codex/Gemini 200/401 与请求模型断言；新增官方态、op:think 自绘、自定义覆盖、base 留空、Codex maxOutput 归一化等断言）；code-server + 无头 Chromium + 本地 mock API E2E 通过（详见 `docs/18-v0.12.2-验收记录.md`）。

---

## 零点零零七、v0.12.1：⚙ 设置页 UI 精简与视觉优化（去冗余文字 / 自绘 switch / 卡片单选 / AI 整卡入口）

- **只优化呈现层**：仅调整「⚙ 文件桥·设置」Webview 的文案与样式，并轻度精简 AI 模型切换面板的说明长句；所有元素 id、消息协议、确认弹框逻辑、`syncOnStartup` 与同步 / 目录 / Git / AI 功能全部不动，全扩展仍 0 处 `showInputBox`。
- **删除冗余文字**：顶部 `#note` 长说明、AI 区块长 intro、C 区与 AI 区底部 `#setFoot`、最底部 `#setVer`、区块编号 A./B./C.，以及开关 / 单选标题里的内部配置键括号（twoWay / autoSync / syncOnStartup / autoOpenWorkspace / appendProjectName / conflictPolicy / mode 等）全部不再显示；原来两行「开 / 关」长文案也一并收起。
- **标题与短副标题**：四个区块标题为 同步 / 工作区与目录 / 其他 / AI 模型切换；开关只保留人话短标题 + 一行短副标题：「双向同步」→「工作区 ↔ 手机镜像」、「变更自动同步」→「关 = 仅手动同步」、「自动校验并同步」→「进 VS Code 自动同步一次」、「自动打开工作区」→「无文件夹时自动打开工作区」、「项目名子文件夹」→「镜像落到 <项目名>/ 子目录」。详细开 / 关效果仍在点击后弹出的自绘确认弹框里写清楚。
- **单选改卡片式胶囊**：冲突策略「修改时间较新者胜出 / 工作区胜出 / 镜像胜出」、存储模式「自动判断 / 镜像到手机 / 直连（共享存储）」，标题不带内部值括号，小字说明压到一行以内，选中项整卡高亮。
- **按钮短文案**：立即同步 / 同步记录 / 工作区管理 / 手机文件 / Git 面板 / 修改；C 区按钮为「打开 VS Code 设置页」；按钮 id 与功能全部保留。
- **路径三行**：加短标签 工作区目录 / 镜像目录 / 直连目录，路径文本 + 修改按钮；`#vModeEff` 一行显示当前生效模式。
- **AI 模型切换整卡入口**：4 个入口改为整块可点卡片（左侧粗体应用名 + 一行摘要「当前：供应商 · 模型」/「未配置」，一键切换显示当前标签摘要；右侧「打开 ›」），不再出现与标题重复的同名按钮；仍保留 `bAiClaude / bAiCodex / bAiGemini / bAiQuick` 四个 id 与原页面跳转逻辑（直接打开 AI 面板对应标签，不弹 QuickPick）。
- **视觉（手机端友好）**：勾选框改为自绘 switch（保留原 checkbox input id 与 change 事件）；单选卡片式胶囊；卡片圆角 10px、浅边框、section 间留白统一、副标题 12px 低饱和；按钮统一高度 ≥40px、主按钮高亮；窄屏 flex / grid 自动换行不溢出；全部颜色使用 `--vscode-*` 变量，自动适配 VS Code 深 / 浅主题。
- **AI 面板说明轻度精简**：`#note` 动态长句精简为「当前应用 · 配置 · 生效方式 · 密钥仅存本机」，不删功能按钮 / 表单 / 标签，不动布局结构；其它面板（Git / 工作区 / 文件管理）保持原样。
- 版本 `0.12.1`，全量 `node test_extension.js` **563 项断言全绿**；code-server 4.104.0 + 无头 Chromium E2E 验证设置页新 UI、4 个 AI 整卡跳转、勾选 / 单选确认弹框与 A/B/C 回归（详见 `docs/17-v0.12.1-验收记录.md`）。

---

## 零点零零六、v0.12.0：移除内置代理 + 旧版残留一次性清理 + 设置页 AI 摘要 / AI 面板「← 设置」闭环

- **移除内置代理**：旧版设置页代理区块、全部代理 Webview HTML/JS/CSS、message 协议、命令/配置项、状态栏项与 `extension.js` 里的全部旧版代理 helper（内核、环境变量写入等）已彻底删除；面板内自绘弹层规范保持不变（全扩展仍 0 处 `showInputBox`）。设置页现为 **同步 / 工作区与目录 / 其他 / AI 模型切换** 四个区块（v0.12.1 起标题不再带 A./B./C. 编号）。
- **旧版残留清理（激活时自动、幂等）**：针对手机上装过 v0.11.0 的用户：
  - 从 `~/.bashrc` 与 `~/.zshrc`（存在才处理）移除旧版写入的 shell 代理环境变量标记块（起始 / 结束标记两行及其间内容），其余内容、空行与换行风格原样保留；没有标记块不重写文件。
  - 若 `~/.termux-file-bridge/` 下的旧版代理数据目录存在：读取其中 pid 记录，**只**在 `/proc/<pid>/cmdline` 确认命令行指向本扩展 `~/.termux-file-bridge/bin/` 下旧内核文件时发 `SIGTERM`，绝不误杀手机自带或用户自己的其它代理客户端进程。
  - 删除旧版代理数据目录与 `~/.termux-file-bridge/bin/` 下的旧内核文件（`bin/` 空了也一并删除）。
  - 有旧痕迹并清理时提示一次通知「已移除旧版代理设置」；无旧痕迹完全静默；任何失败只写输出日志，不阻塞插件激活；**绝不读写 `~/.claude/settings.json`**。
- **AI 模型切换区块打磨**：
  - 设置页 4 个入口（Claude Code / Codex / Gemini CLI / 一键切换）各自显示「当前供应商 / 当前模型」摘要（从各应用真实配置文件读取：Claude `~/.claude/settings.json` 的 env、Codex `~/.codex/config.toml`、Gemini `~/.gemini/.env` + `settings.json`；没有配置显示「未配置」，一键切换显示当前标签的摘要）。
  - 4 个按钮仍是页面跳转（打开现有 AI 模型切换 Webview 面板并落到对应 tab，不是 QuickPick）；AI 面板页头新增「← 设置」按钮，点了打开/复用「文件桥·设置」面板，形成设置页 ↔ AI 面板双向导航闭环；旧 5 条 AI 命令全部保留。
- 版本 `0.12.0`，全量 `node test_extension.js` **556 项断言全绿**；code-server 4.104.0 + 无头 Chromium E2E 全流程通过（详见 `docs/16-v0.12.0-验收记录.md`）。

---

## 零点零零四、v0.10.4：⚙ 设置改为独立「文件桥·设置」页面（可勾选 + 改动弹确认）+ 移除 4 条 AI 菜单入口 + syncOnStartup

- **⚙ 设置按钮 / `termuxFileBridge.openSettings` / `termuxFileBridge.menu` 不再弹 QuickPick 菜单**，统一打开独立 Webview 面板「文件桥·设置 · v0.10.4」（与 Git 面板同风格，单实例，已有则 reveal + 刷新；`retainContextWhenHidden`）。原 QuickPick 设置菜单废弃；旧 4 条 AI 入口（Claude Code / Codex / Gemini CLI / AI 一键切换）从设置页面与快捷菜单彻底移除——`openAiPanel / openAiClaude / openAiCodex / openAiGemini / quickSwitchAi` 命令仍保留在命令面板，一个不少。
- **设置页面分区**（控件大号 tap 区域，每项都写明开启 / 关闭效果）：
  - **A. 同步**：
    - ☑ 双向同步（`twoWay`，默认开）：开 = 工作区 ↔ 手机镜像 双向同步（改 / 增 / 删都传播）；关 = 退回旧单向 工作区 → 手机镜像（手机侧改动不回传）。
    - ☑ 变更自动同步（`autoSync`，默认关）：开 = 保存 / 手机侧变动后自动同步（镜像轮询 2.5s，保存防抖约 0.9s）；关 = 仅手动点击状态栏云图标 / 同步进度面板「立即同步」才同步。
    - ☑ 进入 VS Code 时自动校验并同步（**新增 setting `termuxFileBridge.syncOnStartup`，默认 `true`**）：开 = 每次进入自动全量校验 + 双向同步一次并显示进度条 / 打开进度面板；关 = 进入时不自动同步，需手动点同步。
    - 冲突策略（`conflictPolicy`）单选：修改时间较新者胜出（`newer`，默认）/ 工作区胜出（`workspace`）/ 镜像胜出（`mirror`），带解释。
    - 按钮：**立即同步**（触发 `syncNow`，同步中按钮显示「同步中…」并禁用）、**查看同步记录/进度**（打开同步进度面板）。
  - **B. 工作区与目录**：当前工作区目录（shortPath + 当前打开项目）+「修改」；☑ 启动时自动打开干净工作区（`autoOpenWorkspace`，默认开）；当前镜像目录（有效路径 shortPath，如 `内部存储/CodeMirror/<项目名>`）+「修改」；☑ 项目名子文件夹（`appendProjectName`，默认开）；当前直连落点 `directRoot` +「修改」；存储模式（`mode`）单选 auto 自动判断 / mirror 镜像 / direct 直连，带解释；按钮：打开工作区管理 / 打开手机文件管理面板 / 打开 Git 仓库面板。
  - **C. 其他**：在 VS Code 设置页查看全部文件桥设置（`workbench.action.openSettings`，`termuxFileBridge`）；`pollMs / exclude` 等高级项说明；页脚显示版本号。
- **每次改动都有明确提示 + 弹框确认**：勾选 checkbox / 切换 radio 时控件先不生效（回弹原值），弹出面板内自绘确认弹层（标题如「开启 变更自动同步？」「关闭 变更自动同步？」，正文写清开启后会怎样 / 关闭后会怎样）；点确定才 `ConfigurationTarget.Global` 写入并 toast「已开启 / 已关闭 / 已保存」，点取消或 Esc 保持原值不写配置。修改目录仍走面板内自绘输入弹层（Enter / 软键盘确定 / 点确定提交，Esc/取消关闭，校验失败内联红字不关弹层；复用/等价 `saveWorkspaceRoot`、`saveMirrorRoot`（underShared、不可与工作区重叠、留空恢复默认）、`saveDirectRoot` 校验）。写入后刷新面板状态，并监听 `onDidChangeConfiguration`（在 VS Code 设置页直接改也会刷新面板 / 即时启停轮询）。`syncOnStartup=false` 时插件激活不再自动校验同步，也不弹启动校验进度条 / 进度面板；点状态栏云图标 / 同步面板「立即同步」/ 命令仍可手动同步。
- 版本 `0.10.4`；测试保留原 475 项并全部适配（设置 QuickPick 废弃、4 个 AI 项不在设置面板、settings 面板 HTML/勾选/确认弹层），新增 S123–S127 共 37 项断言覆盖 syncOnStartup、设置面板状态与渲染、确认后写入/取消不写/非法值、目录修改、按钮命令、单实例刷新、设置页改动联动与启动不自动同步等。

---

## 零点零零三、v0.10.3：去掉状态栏 ⚡ + Git 面板「SSH 与 GitHub / Gitee」三按钮 + 设置账户（全局/本项目）+ Gitee 支持

- **去掉状态栏 AI ⚡ 图标**：移除 `$(zap)`（`termuxFileBridge.openAiPanel` 的状态栏项），状态栏只保留 4 个文件桥图标：云同步 / `$(gear) 设置` / git 分支 / 📂 工作区管理。AI 面板入口仍保留在 ⚙ 设置菜单与命令面板（`打开 AI 模型切换面板`、Claude/Codex/Gemini 直达命令、AI 一键切换），命令一个不少。
- **「SSH 与 GitHub / Gitee」块精简为 3 个主按钮**：
  1. **生成密钥并复制 / 复制公钥**（同一按钮随状态变文案）：无 `~/.ssh/id_ed25519` 时一键 `ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519` 后立刻把 `~/.ssh/id_ed25519.pub` 全文复制到剪贴板并提示「已生成并复制公钥，请粘贴到 GitHub / Gitee 的 SSH 公钥设置页」；已有密钥时不覆盖，直接复制公钥并提示「密钥已存在，已复制公钥」。不再单独放「生成」「复制」两个按钮。
  2. **测试连通**：一次同时测试 GitHub 与 Gitee 两个 SSH 并分两行显示结果：`GitHub：已认证为 <用户名>（xx ms）` / `Gitee：已认证为 <用户名>`；解析 GitHub `Hi xxx!` 与 Gitee `Hi xxx!` / `Welcome to Gitee.com, xxx!`；失败给中文原因（超时、publickey、host key 等）。GitHub 22 端口连不上时**自动改试 `ssh.github.com:443`** 并标注「（经 443 端口）成功」，成功后自动写 `~/.ssh/config` 的 GitHub 443 标记块；不再占一个「GitHub 走 443 端口」按钮，只在已启用时提供次级小链接「撤销 GitHub 443 配置」。远程信息行 / 顶部「测连通」遇到 Gitee SSH 远程同样探测身份。
  3. **设置账户**：自绘弹层（Enter/确定提交、Esc 取消、错误内联、失败不关弹层）——「作用范围」单选 **全局**（`git config --global`，本机所有仓库）/ **本项目**（`git config --local`，仅当前仓库；当前工作区不是 Git 仓库时提示并禁用本项目）；user.name / user.email 两字段预填当前生效值（local 优先，否则 global）；保存按所选 scope 写入并刷新；提示「提交到 GitHub / Gitee 都用这个作者身份」。面板状态行分别显示「全局身份：…」「本项目身份：…」（未配置给占位提示）；旧单独「设置 Git 身份」按钮合并进「设置账户」。
- **Gitee 支持补进远程 / 克隆**：改远程 / 克隆弹层新增「平台」单选 **GitHub (github.com) / Gitee (gitee.com)**（默认 GitHub）；`owner/repo` 简写按平台 + 协议拼成 `git@github.com:owner/repo.git` / `git@gitee.com:owner/repo.git` / `https://github.com/owner/repo.git` / `https://gitee.com/owner/repo.git`；粘贴完整 GitHub/Gitee 地址自动按主机名 + 所选协议互转；HTTPS → SSH 实时提示与「换成 SSH 地址」兼容 `gitee.com`；远程协议信息行对 Gitee HTTPS 同样给「建议改远程换成 SSH」提示；测连通 SSH 身份探测按远程 host 选 GitHub / Gitee。
- 版本 `0.10.3`；测试保留原 452 项并适配（状态栏图标 5→4、SSH 区块 3 按钮、设置账户替代 Git 身份），新增 S118–S122 覆盖无 aiBar、生成并复制两分支、Gitee 解析/URL 转换/平台拼装、双平台连通文案、443 回退判定、设置账户 global/local 写入与非仓库禁用、面板静态与 Gitee 远程操作等。

---

## 零点零零二、v0.10.2：AI 自定义供应商弹层 → 结构化模型编辑器（全部点选，不再手输 spec）

用户反馈原先「模型列表：名称:上下文k:思考(off/low/medium/high):最大输出」是一行手输的 spec 字符串，很难用；要求上下文长度、思考强度这类改成勾选 / 单选，而不是手输。v0.10.2 把 Claude Code / Codex / Gemini CLI 三个应用的「添加自定义供应商」与「编辑供应商」弹层里的模型列表彻底改为**结构化模型编辑器**（存储结构与卡片显示不变）：

- **每个模型一张卡片**（点「＋ 添加模型」新增，可多个；至少保留 1 个）：
  1. **模型名称**：文本输入（如 `claude-sonnet-4-5`）；回车 / 手机软键盘「确定」可直接提交整个表单；
  2. **上下文长度**：下拉单选常用档 `32k / 64k / 128k / 200k / 256k / 512k / 1000k / 2000k`，另有「自定义…」→ 出现数字输入框填 k（如 300）；编辑旧数据若上下文不在常用档（如 272k / 1024k）自动切「自定义…」并预填；
  3. **思考强度**：横向单选大按钮 `关(off) / 低(low) / 中(medium) / 高(high)`，默认「中」，点整块按钮即选中；radio 回车不会误提交；
  4. **最大输出**：下拉 `4k / 8k / 16k / 32k / 64k / 128k`（值 4000/8000/16000/32000/64000/128000），另有「自定义…」数字输入框填 tokens；旧数据 0 等非标准值保留显示为自定义；
  5. **删除该模型**按钮（仅剩 1 个时禁用，保证至少 1 个）；
  - 新模型默认值：**上下文 200k · 思考 中 · 最大输出 32000**。
- **请求超时改下拉单选**：`1 分钟（60000 ms）/ 5 分钟（300000 ms）/ 10 分钟（600000 ms，默认）/ 20 分钟（1200000 ms）`，不再手输毫秒；若编辑的旧供应商超时不在四档内，自动追加「当前值（… ms）」选项保留原值。Codex 的 `wire_api` 仍是下拉单选，base URL 仍是文本（URL 无法枚举）。
- **校验（前端 `validateModelsUi` + 服务端 `aiFieldsToProvider` 双保险，中文红字报错、弹层不关、已填内容保留）**：空模型名、名称含空格或冒号、重名、上下文非数字或 ≤0、思考强度非法、最大输出非数字或 ≤0、模型数为 0、超时非数字或 <1000；失败都不关弹层、不落库。
- **协议**：webview 提交 `fields.models` 为结构化数组 `[{name, contextK, thinking, maxOutput}, ...]`；扩展侧优先按数组解析并数值化 / 归一化思考强度，同时**兼容旧 spec 字符串**（`a:128:high:32000, b:64:off:8000`）与旧数据；最终 `provider.models` 仍是 `[{name, contextK, thinking, maxOutput}]` 数组，卡片芯片显示不变（如 `s-pro · 256k · 思考高`）。
- **弹层交互与滚动**：弹层内容变多，`#ovBox` 限制在可视视口内（`100dvh/100vh - 16px`），字段区 `overflow-y:auto` 内部滚动并带 touch 惯性，底部「确定 / 取消」按钮固定在弹层底部始终可点（软键盘弹起也能滚动到按钮）；Enter / 软键盘「确定」提交、Esc 取消、组合态回车（IME 229）顺延、失败不关弹层全部保持。
- 版本 `0.10.2`；单元测试 **452 项断言**（原 439 项全绿，新增 13 项：S116 弹层结构/默认值/三应用/编辑预填/前端校验/滚动与防误提交，S117 服务端结构化校验各分支/数组落库/结构化编辑/旧 spec 兼容）；E2E 覆盖点选 256k/高/64k/10 分钟添加、加第二个模型再删除、编辑预填、非法空名/重名弹层内报错不关。

---

## 零点零零一、v0.10.1：默认手动同步优先（仅启动时自动一次，其余点按钮同步）

用户要求：「除了刚进 VS Code 时自动同步，其他就是我手动点击同步。」

- **默认关闭变更自动同步**：`termuxFileBridge.autoSync` 默认改为 `false`（工作区级开关仍可用 workspaceState 覆盖）。默认情况下：
  - 工作区侧保存（`onDidSaveTextDocument`）/ `FileSystemWatcher` 事件不触发同步（`schedule` 入口即检查 `autoSync()`）；
  - 镜像侧**不启动轮询定时器**（`pollMs` 默认 2500ms 的定时扫描仅在 `autoSync=true` 且 `twoWay=true` 时运行），也不挂 `fs.watch`；手机侧新建 / 修改 / 删除 / 保存静置多久都不会自动写回工作区，直到用户手动点同步；
  - 同步完成后面板 / 状态栏不会留下任何自动轮询；`syncNow` 手动同步一次即停。
- **启动自动同步保留**：插件激活后仍延迟 1200ms 自动跑一次全量校验 + 双向同步（`trigger=startup`，基于三方基线 / 首次握手，不是旧 push），照旧调用 `vscode.window.withProgress` 通知进度条、状态栏显示 `$(sync~spin) 校验 …` / `同步 …`、并自动打开「文件桥·同步进度」面板；完成后即可关闭面板，不阻塞编辑。
- **三个手动同步入口**（等价，都是「立即双向同步一次」并刷新进度面板，`twoWay=false` 时仍是旧单向更新）：
  1. 点状态栏云图标（命令 `termuxFileBridge.syncNow`）；
  2. 点「文件桥·同步进度」面板页头明显的「**立即同步**」按钮（`#bSyncNow`，同步中置灰显示「同步中…」；webview 发 `{type:'syncNow'}` 消息，扩展侧走 `runSyncCommand()`）；
  3. 命令面板搜「文件桥：立即同步」或设置菜单对应项。
- **状态栏 tooltip 文案**：双向模式显示 `双向同步：工作区 ↔ 手机镜像`、`保存自动更新：关（手动点此同步）`（开启后为 `保存自动更新：开（保存/镜像变动自动同步）`）、`点击 = 立即双向同步一次（启动时自动校验一次）`，以及上次同步时间与结果；单向模式同样显示 `保存自动更新：关（手动点此同步）`。
- **想恢复自动同步**：设置项 `termuxFileBridge.autoSync=true`，或用设置菜单 / 命令「开关变更自动同步」（写入全局设置）；设置页直接改也会通过 `onDidChangeConfiguration` 即时生效，无需重载窗口。开启后立即启动镜像轮询定时器（`pollMs`）并恢复工作区保存防抖（约 0.9s）与镜像侧事件（`fs.watch` 可用时）；再关闭会清掉轮询定时器并回到手动模式。状态栏 tooltip 与提示消息同步反映开 / 关。
- **升级兼容**：从 v0.10.0 覆盖安装 v0.10.1 后无需重配；若之前在 v0.10.0 从未拨过自动同步开关（workspaceState 无覆盖值），升级后即默认手动；若曾手动拨过开关，沿用你保存的 workspace 覆盖值，可在设置菜单随时切回。README / `package.json` / `build_vsix.py` 版本均为 `0.10.1`。

---

## 零点零零、v0.10.0：双向同步（工作区 ↔ 手机镜像）+ 启动自动校验进度条 + 同步进度面板

用户要求：映射完在手机 `CodeMirror` 文件夹里改内容、增删文件，也要同步回 VS Code 沙箱工作区（同步修改、同步增删，改完保存就生效）；启动 VS Code 后自动校验，并用可见进度条告诉用户正在跑哪些更改。

- **默认双向**：`termuxFileBridge.twoWay` 默认 `true`。关闭（`false`）则完全退回 v0.9.3 的单向行为（工作区 → 手机镜像，手机侧改动不回灌），供兼容/回退。
- **三方基线**：同步状态保存在 `~/.termux-file-bridge/sync-state/<工作区路径hash>.json`，记录上次同步后每个文件的 `{size, mtimeMs, sha256}`（另存两侧实际 mtime 以吸收 FUSE 时间戳误差）与空目录集合。每次同步用「工作区 vs 镜像 vs 基线」三方对比：
  - 仅一侧改动（新增 / 修改 / 删除）→ 单向传播到另一侧；删除会传播；空目录新增/删除也传播；重命名按“删 + 增”传播；
  - 两侧改成相同内容 → 只更新基线；
  - 两侧都改且内容不同，或一边删一边改 → 冲突：默认「修改时间较新一方胜出」（`conflictPolicy`：`newer` 默认 / `workspace` / `mirror`），败方原文件备份到 `~/.termux-file-bridge/conflicts/<时间戳>/<相对路径>`，结果统计冲突数与备份列表（一边删一边改默认保留被修改、仍存在的一方；若显式策略选删除方胜出则先备份另一边再删）；
  - **无基线（首次升级 / 首次同步 / 换了镜像目录）**：按内容握手，相同记基线；只在一边存在就复制到另一边（**不当删除**）；两边都有但内容不同按冲突处理。因此从旧版单向升级不会把手机里已有文件删掉。
- **排除**：沿用 `termuxFileBridge.exclude`（默认 `[.git, node_modules]`），两侧都排除，绝不触碰 `.git`。镜像 == 工作区 / 在工作区内 / 是工作区上级的拒绝保护全部保留。
- **双向触发（v0.10.1 起默认仅手动，以下为 `autoSync=true` 自动模式的行为）**：
  - 工作区侧：`onDidSaveTextDocument` + `FileSystemWatcher`，变更后短防抖约 0.9 秒；同步进行中收到改动记下，结束后补跑一次。
  - 镜像侧：Android FUSE / 共享存储上 `fs.watch` 不可靠，采用**轮询扫描**为主（`termuxFileBridge.pollMs` 默认 2500ms，可设 500–60000）+ `fs.watch` 可用时并用；先 stat 快路径（mtime/size），只有变化（或基线没有）的文件才算 sha256；能感知手机侧新建 / 重命名 / 删除 / 保存（文件管理器或其他 App 写入）。**v0.10.1 起默认 `autoSync=false` 时不启动轮询定时器，也不靠 `fs.watch` 自动同步，必须手动点击同步。**
  - 防自触发循环：同步自己写入后刷新基线并设短暂忽略窗口；同步中 `syncing` 互斥，`pendingSync` 结束后补跑；同一文件同一时刻只由一方写入，复制走“临时文件 + rename”原子替换，避免半截文件。
- **状态栏**：同步中显示 `$(sync~spin) 校验 12 个文件` / `$(sync~spin) 同步 4/12`；空闲回到云图标 `$(cloud)`；tooltip 显示上次同步时间与结果（更新 / 回传 / 删除 / 冲突数）与自动同步开关状态；点击状态栏主图标 = 立即双向同步一次；输出面板逐项记录动作。v0.10.1 起默认仅启动时自动一次 + 手动点击。
- **启动自动校验 + 进度条**：
  - 插件激活（`mirror` 模式且 `twoWay=true`）后自动跑一次全量校验 + 同步（不是旧 push），用 `vscode.window.withProgress`（Notification 通知进度条，`report` message + increment）显示进度；状态栏同步显示 `校验 …` / `同步 …`。
  - 同时自动打开「**文件桥·同步进度**」Webview 面板：大进度条 + 当前阶段文字 + 计数/百分比 + 完成汇总（扫描 N 个文件、更新 x、回传 y、删除 z、冲突 c、耗时、失败项）；没有差异也显示“已是最新”并可关闭，不弹原生模态阻塞。完成后面板保留显示最近同步记录；命令面板「查看同步记录/进度」可随时打开。
  - 手动点状态栏或命令「立即同步」也会更新该面板；`twoWay=false` 时仍是旧单向更新。

---

## 零点零、v0.9.3：全图形化（0 处原生输入框）+ 版本可见 + 远程 / SSH / GitHub 图形化管理

用户真机拍屏显示 Git 面板「克隆」仍弹原生顶部 QuickInput，核对 0.9.2 vsix 已是自绘弹层 → 机上还是 ≤0.9.1 旧版。v0.9.3 因此把「确认装的是新版」和「SSH / Git / 远程仓库全在图形界面里配」一起补齐：

- **最后一处原生输入框清零**：命令面板 / 设置菜单的「修改工作区目录」不再调 `showInputBox`，改为打开 📂 工作区管理面板并直接弹出工作区根目录弹层（与 mirrorRoot 做法一致）；`extension.js` 全文 `showInputBox` 出现次数 = 0；`showQuickPick` 只保留纯点选列表（切分支 / 思考档位 / AI 一键切换选应用·供应商·模型 / 设置与管理菜单 / 模式与快捷菜单），不需要键盘确认。
- **版本可见**：四个面板页头与标签标题都显示当前版本（`🌿 Git 仓库 · v0.9.3`、`📂 工作区管理 · v0.9.3`、`📱 手机文件管理 · v0.9.3`、`⚡ AI 模型切换 · v0.9.3`），版本号取自同目录 `package.json`。看到原生顶部输入框或页头没有版本号 = 旧版未生效，重启 code-server 并强刷页面。
- **统一弹层交互**：所有自绘弹层（工作区管理 / 手机文件管理 / AI / Git）都有明显的「确定」「取消」按钮；**Enter / 手机软键盘「确定」= 提交，Esc = 取消**；校验失败内联报错、弹层不关、已输内容保留。删除项目/文件、拷入覆盖、删除远程、克隆完成是否打开新仓库也都改为面板内确认弹层，不再依赖原生模态对话框。
- **Git 面板「远程 / SSH / GitHub 连接」可视化块**：
  - 显示 origin 完整 URL + 协议徽章（`SSH` / `HTTPS` / `本地路径` / `其他`），repo 的 `.git/config` 即来源；没有 remote 时明确提示并给「改远程」「克隆」按钮；有 remote 时给「改远程」「复制 URL」「删除远程」（带确认弹层）「克隆」。
  - 显示 SSH 密钥状态（只检测 `~/.ssh/id_ed25519`、`.pub`、`id_rsa`、`id_rsa.pub` 是否存在，**绝不读取私钥内容**）与 Git 身份 `user.name <user.email>`（读 `git config --global`）。
  - 「测连通」时若远程是 GitHub SSH，附带 `ssh -o BatchMode=yes -o ConnectTimeout=10 -T git@github.com`（exit≠0 但 stderr 含 `Hi xxx!` / `successfully authenticated` 算成功），显示 `SSH 身份：Hi xxx!`；超时提示除切 5G 外，建议在 `~/.ssh/config` 让 `github.com` 走 `ssh.github.com:443`。
  - 改远程 / 克隆弹层输入 GitHub HTTPS（`https://github.com/OWNER/REPO(.git)`）时实时提示「GitHub HTTPS 需用户名+个人令牌 PAT；本机已配 SSH，建议用 SSH」，并给「换成 SSH 地址」一键改写输入框；保存远程 / 克隆遇到 GitHub HTTPS 也 toast 提醒。
- **「SSH 与 GitHub」图形化管理**（Git 面板内，无需终端）：
  - 显示 `~/.ssh/id_ed25519`（及 `.pub`）是否存在、公钥类型与短摘要（SHA256 前 16 位 hex）；「复制公钥」把 `id_ed25519.pub` 全文复制到剪贴板，并提示粘贴到 GitHub → Settings → SSH and GPG keys → New SSH key。
  - 无密钥时「生成 SSH 密钥」：扩展直接执行 `ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519`（无终端交互；已有密钥只提示不覆盖），生成后展示公钥与复制按钮。
  - 「测试 GitHub SSH」：`ssh -T git@github.com`，成功显示「✔ 已认证为 <用户名>」；失败给中文提示与关键行，并可用「GitHub 走 443 端口」一键写 `~/.ssh/config` 标记块（`Host github.com` → `HostName ssh.github.com` / `Port 443` / `User git`），按钮再点即撤销（只删标记块，保留其余配置）。
  - Git 身份未配时点「设置 Git 身份」弹两字段弹层（`user.name` / `user.email`），写入 `git config --global`。
- **远程仓库配置全图形化**：改远程弹层可选协议 `SSH（推荐）` / `HTTPS`，填 `owner/repo` 简写（如 `Guzifeng0613/EditHere`）自动拼成 `git@github.com:owner/repo.git` 或 `https://github.com/owner/repo.git`，也可填完整 URL；克隆弹层**检测到 SSH 密钥就默认走 SSH，否则默认 HTTPS**，粘贴 GitHub HTTPS / 简写时按当前协议自动转换；`normalizeGitUrl` 扩展侧再兜底归一化并校验。

---

## 零点、v0.9.2：Git 面板输入全部改自绘弹层 + 连通测试健壮化 + 镜像目录哪里改

**一、Git 面板不再弹原生输入框**（安卓软键盘「确定」按不了的问题在 Git 面板同样存在）：
- 提交 / 提交并 push / 新分支 / 改远程 / 克隆 / 克隆落点原 6 处 `showInputBox` 全部改为面板内自绘弹层（沿用 v0.9.1 的 `<form>` + `enterkeyhint="done"` + 「确定」「取消」+ 错误内联不关弹层）。
- 克隆为**一次弹层两字段**：仓库 URL + 克隆落点目录；落点留空默认 `~/projects/<仓库名>`（即工作区目录下以仓库名命名的项目文件夹，克隆完自动切到该仓库）。
- 改远程预填当前 URL（origin）；`gitOp` 不再调用 `showInputBox`，webview 消息带参：`{type:'op', op:'commit'|'commitPush', message}` / `{op:'branchNew', name}` / `{op:'remoteSet', url}` / `{op:'clone', url, dest}`。
- **测连通健壮化**：点击后按钮置灰显示「测试中…」（防连点），成功后回「测连通」并显示 `✔ 连通正常 <耗时>ms`；超时从 15s 提到 28s；调用 git 时统一注入 `GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new'`、`GIT_TERMINAL_PROMPT=0`、`HOME` 兜底，Termux 下把 `$PREFIX/bin`（`~/../usr/bin`）前置到 PATH，避免 ssh 遇 passphrase / host-key 询问一直挂到超时。
- 失败时显示「中文可操作提示 + git stderr 关键行」：
  - HTTPS 地址 → 「HTTPS 需要账号令牌，建议点「改远程」换成 SSH 地址 git@github.com:用户名/仓库.git」；
  - 超时 → 「连接超时：检查网络，校园 Wi-Fi 可能拦截 22 端口，可切 5G 再试」；
  - `Host key verification failed` → 提示 `ssh-keygen -R github.com` 再试；`Permission denied (publickey)` → 提示 `ssh-keygen -t ed25519` 并把公钥加到 GitHub；
  - 解析失败 → 检查网络 / DNS；`Repository not found` / 不存在 → 仓库地址或权限问题；未配置 remote → 点顶部「改远程」。
- **还排查了哪些连不通的原因**（结论）：① 原 `gitExec` 只继承 `process.env`，code-server 若不是从 Termux 交互 shell 启动，PATH 里可能没有 `$PREFIX/bin`，`git` / `ssh` 找不到——已补齐 PATH 与 `HOME`；② Termux 的 ssh 首次连接会问 host key、私钥带口令会问 passphrase，非交互环境下会挂满超时——已用 `BatchMode=yes` + `accept-new` 解决，公钥/口令问题由失败提示引导；③ remote 是 HTTPS 时 git 会等账号密码/令牌（匿名不可用，GitHub 已停用密码）——已明确提示换 SSH；④ 校园 / 公共 Wi-Fi 常封 22 端口（SSH），表现为超时——已提示切 5G；⑤ 仓库地址写错、私有仓库无权限、未配置 remote——分别给出中文提示。以上已写入 `docs/08-v0.9.2-验收记录.md`。

**二、镜像目录在哪改**（文件映射/文件桥镜像落在哪，以前只藏在设置项里）：
- **改镜像目录 = 点状态栏 📂 图标（工作区管理） → 顶部「镜像目录」按钮**，在面板内自绘弹层里改；设置菜单（⚙）里的「修改镜像目录」也会直接打开工作区管理面板并弹出这个弹层；命令面板新增 `文件桥: 修改镜像目录（手机里可见的镜像位置）`。
- 工作区管理面板说明行直接显示「当前镜像目录：`内部存储/CodeMirror/<项目名>`」这样的短路径，不显示长斜杠路径；弹层里说明「须在 `~/storage/shared` 下（手机文件管理器里的「内部存储」）」，输入时实时预览实际镜像路径。
- 弹层留空 = 恢复默认 `~/storage/shared/CodeMirror`；保存时校验必须在 `~/storage/shared`（`/sdcard`、`/storage/emulated/0` 同义）下，并拒绝与工作区相同 / 工作区上级 / 工作区内部；失败时弹层内报错不关；成功 toast 新镜像位置并立即生效（下次更新 / 点状态栏云图标即落到新位置）。旧镜像目录里的文件不会自动搬走，需自行清理。
- **健壮化**：`mirrorRoot` 为空 / 空白 / 非法时回退默认 `~/storage/shared/CodeMirror`；相对路径在读取时按家目录展开；push 时若镜像目录与工作区相同 / 在工作区内 / 是工作区上级，直接报错拒推（后两种情况会自我复制或污染工作区），且面板 / 设置保存时前置拦截。
- 「直连落点目录 directRoot」同样改走面板弹层（设置菜单 / 命令调起）。

---

## 零点一、v0.9.1：面板内自绘输入弹层（修复手机软键盘「确定」无法提交）

问题：v0.9.0 工作区管理面板里点「新建项目 / 新建文件夹 / 重命名 / 修改工作区目录」弹的是 VS Code 原生 `showInputBox`（顶部 QuickInput，提示「按 Enter 以确认或按 Esc 以取消」）。安卓输入法把软键盘右下角的「确定」当成 IME 动作（keyCode 229），QuickInput 不认，等于没法提交。

修复：工作区管理面板、手机文件管理面板、AI 模型切换面板里的**所有输入都改为面板内自绘弹层**（不再走原生输入框）：
- 弹层 = HTML `<form>` + `<input type="text" enterkeyhint="done" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" autofocus>` + 显眼的「确定」「取消」按钮；固定在面板顶部/居中、`z-index` 高于内容，软键盘弹出时输入框与按钮仍可见可点；输入框字号 16px 防安卓聚焦自动放大。
- 提交走 form `submit`：**回车键、手机软键盘「确定」、点「确定」按钮**都能提交；中文输入法组合态时（`e.isComposing` / `keyCode === 229`）先记下回车，等 `compositionend` 再提交，不会把选候选词的确认误当提交。
- webview 消息直接携带输入值：`{type:'create', name, isProject, view, path}`、`{type:'rename', name, path, view}`、`{type:'setRoot', value}`、`{type:'mkdir'/'rename', path, name}`、`{op:'setKey', id, app, key}`、`{op:'addCustom'/'edit', app, id, fields}`；扩展侧直接校验并执行，**面板路径不再调用 `showInputBox`**。
- 校验失败（空名 / 非法名 / 重名 / 穿越越界 / 模型列表格式错 / 超时非数字等）→ 错误显示在弹层内（红字），**弹层不关、已输入内容保留**，改一下再提交即可；成功后扩展回 `ovClose` 关闭弹层并刷新。
- 弹层提示统一为「输入后点确定或按回车」。
- ~~仍保留原生 `showInputBox` 的入口仅剩命令面板「修改工作区目录」1 处~~ → v0.9.3 已清零（改为打开工作区管理面板弹层），全扩展不再使用原生输入框。

---

## 零、v0.9.0：工作区目录 + 自动打开干净工作区（告别「打开文件夹…」敲长路径）

- **指定工作区目录** `termuxFileBridge.workspaceRoot`，默认 `~/projects`。必须在 Termux 家目录 `~` 内、不能是家目录本身（否则满屏 `.config`/`.ssh`/`.termux` 等点文件）、不能放手机共享存储；设置无效时自动回退默认 `~/projects` 并在日志/面板提示。扩展启动时自动 `mkdir -p`，初次建库（空目录或没有 README/.gitkeep）会放一份简短引导 `README.md`。
- **自动打开** `termuxFileBridge.autoOpenWorkspace`，默认开。扩展在 `onStartupFinished` 激活时：
  - ① 当前**没有任何已打开的文件夹**，或 ② 当前打开的工作区**恰好就是家目录 `~` 本身** → 自动 `vscode.openFolder` 打开工作区目录（复用当前窗口）；
  - 已打开工作区目录下某个项目（如 `~/projects/demo`）、或打开的是工作区目录本身、或打开的是别处真实项目 → **不抢**，照样干活；
  - 防循环：同一工作区在本次会话（`workspaceState`）已尝试过自动打开就不再试；目标目录不可用只写日志不弹窗。
- **工作区管理面板**（状态栏左下角 📂 图标 / 命令面板「文件桥: 打开工作区管理」）：默认直接展示工作区目录——一个只有项目文件夹的干净列表。
  - 面包屑只显示「工作区 › 子目录短名」，**不出现长斜杠路径**；完整路径只有点「复制路径」时才进剪贴板。
  - 项目行操作：进入 / 打开（作为工作区）/ 重命名 / 删除（模态二次确认）；顶部：**新建项目**（建在当前位置并自动打开）/ **新建文件夹** / **修改工作区目录** / **浏览其他目录** / 刷新 / 复制路径。
  - 名称校验：非空、不能 `.`/`..`、禁 `/ \ : * ? " < > |` 与控制字符、不能以点或空格结尾、禁重名、禁越界（realpath 守卫，含逃逸符号链接）；工作区根目录本身不能重命名/删除（用「修改工作区目录」换位置）。
  - **浏览其他目录**（只读）：才切到家目录（沙箱）/ 内部存储（手机真实文件）浏览并「打开」，不能新建/改名/删除；「返回工作区」回到项目列表；面包屑仍短名（`家目录`/`内部存储 › …`）。
- 使用引导：以后开项目请用左下角 **📂 图标（工作区管理）**，或直接让扩展自动打开；**不要再走「文件 → 打开文件夹…」原生对话框手敲 `/data/data/com.termux/files/home/...` 长路径**。

---

## 一、镜像模式（mirror，默认推荐；v0.10.0 默认双向同步）
- 工作区 / git 仓库留在 Termux 家目录（git 完全健康）；镜像默认落在 `~/storage/shared/CodeMirror/<项目名>`（手机内部存储 `CodeMirror` 文件夹），文件管理器可见；**要改位置：状态栏 📂 工作区管理 → 顶部「镜像目录」按钮**，`mirrorRoot` 留空/空白时回退默认，相对路径按家目录展开。
- **双向同步（`termuxFileBridge.twoWay` 默认 true）**：工作区 ↔ 手机镜像同步增 / 改 / 删（含空目录、重命名=删+增）。**v0.10.1 起默认手动优先**：进入 VS Code 时自动校验+双向同步一次，之后手机侧改 / 增 / 删、工作区改 / 增 / 删都**不会自动同步**，需点状态栏云图标或同步进度面板的「立即同步」按钮；想自动可打开 `termuxFileBridge.autoSync`（开启后手机侧轮询默认 2.5s 感知回传、工作区保存后防抖约 0.9s 写过去，同步中收到的改动结束后补跑一次）。冲突默认修改时间较新者胜出并备份败方到 `~/.termux-file-bridge/conflicts/`。详见「零点零零一、v0.10.1」「零点零零、v0.10.0」。
- **点状态栏主图标（云图标）= 立即双向同步一次**（并弹出同步进度面板）；同步进度面板页头也有「立即同步」按钮；命令面板「文件桥：立即同步」同效。`termuxFileBridge.autoSync` 默认 **false**，可在设置项或设置菜单重新打开自动同步。
- **首次升级握手**：旧版单向升级到 v0.10.0 / v0.10.1 时没有基线，首次按内容握手——两侧相同记基线、只在一边存在则复制到另一边（不会把手机里原有文件删掉）、两边不同按冲突处理。换了镜像目录也按首次握手处理，不会把工作区文件误删。
- **关闭双向**：设置项 `termuxFileBridge.twoWay=false` 退回旧单向（工作区 → 手机目录；手机侧改动不回灌，下次更新被覆盖或删除）。
- 默认排除 `.git`、`node_modules`（`termuxFileBridge.exclude` 可改），两侧都排除；空目录也会同步；一侧删除空目录后另一侧空目录会被清理。
- 安全护栏：镜像 == 工作区、镜像位于工作区内部（不自我复制）、**镜像被设成工作区的上级目录**（防误删兄弟项目）都会被拒绝。
- 同步状态基线文件：`~/.termux-file-bridge/sync-state/<工作区路径hash>.json`；冲突备份：`~/.termux-file-bridge/conflicts/<时间戳>/<相对路径>`。

### 已知局限（v0.12.3）
1. **镜像侧轮询延迟**：Android FUSE/shared 上 `fs.watch` 不可靠，靠轮询（默认 2.5s）感知，手机侧改完保存到写回工作区通常 2–4 秒（大项目/大量变更更久）；想更快可调小 `pollMs`（不建议低于 1000ms）。
2. **冲突策略**：默认 `newer` 按文件 mtime 判断，FUSE 时间戳精度/回拨或同毫秒修改可能判断偏差，可改 `workspace`/`mirror` 明确指定；一边删一边改默认保留仍存在（被修改）的一方；败方备份在 `~/.termux-file-bridge/conflicts/<时间戳>/<相对路径>`，不会自动合并文本，需手动处理。
3. **首次全量较慢**：首次升级 / 换镜像目录需要全量握手（每个文件读一遍算 sha256），文件多或体积大时需要等待；后续走 stat 快路径，只对 mtime/size 变了的文件算 hash。
4. **空目录/重命名**：重命名按“删 + 增”传播（不是原子 rename），冲突可能把重命名两侧分别处理；空目录只传播目录本身，不跟踪更深层的模式/权限。
5. **排除项**：`.git`、`node_modules` 等被排除目录两侧都不碰，也不会同步其内部改动；`exclude` 改了之后旧基线里被排除的文件不参与对比。
6. **同步写入与外部写入竞争**：采用“临时文件 + rename”原子替换，但若手机侧应用与轮询恰好同时写同一文件，仍可能以最后一次写入为准；极端情况可在冲突备份里找回。
7. **符号链接/特殊文件不镜像**：只同步普通文件与目录，镜像侧 symlink 等非普通文件不参与双向；共享存储的限制（大小写不敏感、FUSE 慢）依旧存在。
8. **默认手动同步的预期行为**：`autoSync=false`（v0.10.1 默认）时手机侧 / 工作区侧改动不会自动传播，必须点状态栏云图标、进度面板「立即同步」或命令面板「立即同步」；不要误以为同步坏了——这是按需求「除了刚进 VS Code 时自动同步，其他手动点击同步」设计的行为。若想恢复旧自动体验，打开 `termuxFileBridge.autoSync`（或设置菜单「开关变更自动同步」）。
9. **启动自动校验/首次全量**：每次激活插件（进入 VS Code / 重新加载窗口）都会自动跑一次全量校验+双向同步；项目大或首次握手时需等待进度条跑完，期间不要重复点同步。
10. **面板按钮/状态栏点击**：手动同步当前不提供取消按钮，进行中再点会被 `syncing` 互斥忽略（面板按钮同时置灰「同步中…」）；同步结束后可再点一次。
11. 自动校验进度条/进度面板在无头 Chromium + code-server 下 E2E 验证；安卓真机文件管理器保存行为与各款输入法未逐款实测。
12. **结构化模型编辑器**：上下文/最大输出「自定义…」是数字输入（仍需输入数字，但不是手输整串 spec）；v0.12.2 起编辑旧 Codex/Gemini 预设时原 `maxOutput=0` 会自动归一化为 32000 再保存（旧 spec 字符串格式仍按旧解析兼容）；模型名称只禁止空、空白（含控制字符）与重名，**允许冒号**（如 `qwen3:32b`、`deepseek-r1:free`），其余字符（如 `/`、`[]`）仍允许。
13. **旧 spec 兼容**：服务端仍接受旧的逗号分隔字符串（供旧测试/旧数据/脚本调用），但 AI 面板 UI 已不再暴露手输 spec 的入口；旧 spec 解析保持原有限制（maxOutput 上限 64000、缺省 32000）。
14. **SSH 测试连通会实际访问网络**：「测试连通」会并行执行 `ssh -T git@github.com` 与 `ssh -T git@gitee.com`（ConnectTimeout 10s；GitHub 22 端口连不上时会再试 `ssh.github.com:443`，整套最坏约 20s）；无网络/防火墙会等待超时后给中文原因，不会卡住面板（按钮同步置灰「测试中…」）。Gitee 若只认 `Welcome to Gitee.com, 用户名!` 也会被解析为已认证用户名。
15. **GitHub 443 自动回退会写 `~/.ssh/config`**：仅当 GitHub 22 端口表现为超时/连接被拒等网络原因、且 443 探测成功时，自动写入带 `# >>> termux-file-bridge github-443 >>>` 标记的 `Host github.com → ssh.github.com:443` 块（可随时点 SSH 区块下方次级小链接「撤销 GitHub 443 配置」）；认证失败（publickey）不会触发 443 回退。443 成功后 git fetch/push 也会走 443。
16. **设置账户作用域**：「本项目」仅对当前工作区是 Git 仓库时可用（非仓库在弹层内禁用并提示）；`git config --local` 写入当前仓库 `.git/config`，对其它项目无效；user.email 只做基础格式校验（`x@y`），不验证真实邮箱。
17. **Gitee 连接**：远程/克隆地址识别支持标准 `github.com` / `gitee.com` 的 HTTPS / SSH / `ssh://` 形态与 `owner/repo` 简写；Gitee 企业版/自建域名不自动改写，请填完整 URL。Gitee SSH 实测依赖网络环境，无头 E2E 仅验证面板渲染与本地逻辑，真机连通性未逐网络实测。
18. **设置页面确认弹层**：每项勾选 / 单选 / 改目录都需要点「确定」才生效（点取消 / Esc 保持原值）；确认弹层是面板内自绘的 `#ov` 弹层，不调用原生对话框；在 VS Code 设置页（UI/JSON）直接改设置不会弹此确认，仍会即时生效并刷新设置面板。
19. **syncOnStartup 只影响进入 VS Code 时的自动校验**：设为 `false` 后插件激活不自动校验/同步、不显示启动校验进度条/进度面板；状态栏手动同步、同步进度面板「立即同步」、命令面板「立即同步」、设置页面「立即同步」按钮均照常可用；`autoSync` 默认仍为 `false`。
20. **设置页面修改模式 `mode`**：写入全局 `termuxFileBridge.mode` 并清掉旧的工作区 `modeOverride`，之后的模式统一以设置为准；`autoOpenWorkspace`/`appendProjectName`/`directRoot` 等修改保存后立即刷新状态，但已打开的项目不会自动迁移，直连迁移仍需命令面板「迁移当前项目到共享存储」。

#### 旧版清理与 AI 设置页新增（v0.12.0）
21. **旧版残留清理只在激活时自动跑一次**：清理是幂等的；如果清理时 `~/.bashrc` / `~/.zshrc` 被其它程序占用导致写入失败，只记日志，下次启动仍会重试（提示只发一次）。仅移除本扩展旧版带标记块的写入内容；用户自己手动添加的代理环境变量或其它工具写的块不会动。
22. **只停止确认属于本扩展的旧内核进程**：通过 `/proc/<pid>/cmdline` 校验命令行指向 `.termux-file-bridge/bin/` 下旧内核文件；若手机系统限制了 `/proc` 读取或 pid 已被复用，会放弃结束进程（只删目录/文件），不会误杀用户自己的代理客户端。
23. **AI 摘要读取现有配置，不主动创建配置**：Claude 只认 `~/.claude/settings.json` 的 `env.ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL`；只登录官方账号而未写该配置时显示「未配置」；Codex 官方登录态可能显示「OpenAI 官方 / 模型名」；自定义端点识别不到预设供应商时显示端点域名；摘要为只读，修改仍需进 AI 面板。
24. **AI 面板「← 设置」不关闭 AI 面板**：点击后打开或复用「文件桥·设置」Webview 面板（与 AI 面板并列为编辑器标签），可用 VS Code 标签切回 AI 面板；不会退出登录态，也不改任何配置。
25. **旧版清理通知**：使用 VS Code 信息通知（右下角 toast）而非 Webview 内 toast；无旧痕迹静默；清理成功后写入 globalState 标记，后续启动即便再出现残留也不会重复弹同一条提示。清理不会触碰 `~/.claude/settings.json`。

#### 设置页 UI 精简（v0.12.1）
26. **只优化呈现层**：v0.12.1 只调整设置页 Webview 的文案 / 样式与 AI 面板说明长句；控件 id、消息协议、确认弹框、配置键与同步 / 工作区 / 目录 / Git / AI 逻辑均未改动；历史章节里提到的 A./B./C. 编号仅为旧版界面描述。
27. **短副标题不展开开关细节**：开关与单选的详细开 / 关效果仍完整写在点击后弹出的自绘确认弹框中；设置页卡片副标题只保留一行短提示，小字过长时按一行省略显示。
28. **窄屏与主题**：自绘 switch / 卡片胶囊依赖 Webview 的 CSS 变量与 `appearance` 支持（现代 Chromium / Android WebView）；无头 Chromium + code-server 下已验证深 / 浅主题与桌面 / 390px 手机视口，未在实体安卓平板逐款输入法与系统 WebView 实测。

#### AI 模型切换面板审计修复（v0.12.2）
29. **测连通只验证端点可达与鉴权，不验证模型名业务可用性**：Claude POST `/v1/messages` 用 `max_tokens:16`（兼容性优先，不生成完整回答）；Codex/Gemini 用 `GET /models` 检查 Key 与端点可达，不校验当前模型是否在该账号权限内；部分端点若要求更大 `max_tokens` 或非标准路径，会按服务端返回的 `HTTP 状态 + message` 显示原因，请结合端点文档排查。
30. **官方登录态测连通按设计不发请求**：Claude `Anthropic 官方`、Codex `OpenAI 官方`、Gemini `Google 官方`卡片点「测连通」只返回官方登录态提示（「无需 API 端点，请直接运行 …」），不验证未登录/令牌过期；请直接运行对应 CLI 检查登录态。Claude 官方预设 `official:true` 后可无密钥 apply，但仍会写入 `~/.claude/settings.json` 的端点/模型字段（如需纯账号态可在 Claude 侧自行调整）。
31. **思考强度覆盖是供应商级**：设置后优先于该供应商下所有模型的单模型思考档位，卡片 badge 显示「思考覆盖:档位」、模型 chip 标「（覆盖）」；要按模型分别生效请先在「思考强度」弹层选回「跟随模型预设」。Gemini 的思考/上下文按现有实现不写配置（仅 Claude/Codex 写入对应字段），因此 Gemini 卡片的覆盖主要用于状态记录与 Claude/Codex 共享的思考策略展示。
32. **旧数据兼容**：v0.12.2 不迁移旧配置格式；`aiCustom` 中残留的旧 `thinkingOverride` 若存在仍会显示并按供应商级生效，可点「思考强度」→「跟随模型预设」清除；旧 spec 字符串仍按冒号分隔解析（因此旧路径无法表示含冒号模型名，新结构化数组 `fields.models` 才支持冒号）。
33. **E2E 使用本地 mock API 与无头 Chromium**：真实外网各家 API 的 401/404 文案、超时阈值与真机软键盘回车行为未逐家/逐输入法实测；Claude 端点若返回 400 且要求更高 `max_tokens`，界面会如实显示 HTTP 400 与服务端 message。

#### 快捷键与自定义键位（v0.12.3）
34. **默认快捷键仅 copyPhonePath**：仅 `ctrl+shift+c`（`when: "!terminalFocus"`）为默认键位；终端聚焦时该组合仍归 VS Code 终端复制，其余文件桥命令未设置默认快捷键，需在设置页或命令面板（Ctrl+Shift+P 搜「文件桥」）手动绑定。
35. **自定义键位为单条用户键位**：设置页每个命令只维护一条用户快捷键；若用户手工在 keybindings.json 写了同命令多条或带 `when` 的条目，本扩展写入时会删除该命令旧用户条目后只保留一条（不含 `when`），手工条目可自行再改。`copyPhonePath` 改键会附加 `-termuxFileBridge.copyPhonePath` 负命令移除默认；清除/全部恢复默认会删掉本扩展的负命令条目。
36. **仅做桥内冲突校验**：会检测其它文件桥命令的当前生效键位并阻止保存；VS Code 内置快捷键占用不阻止保存（只对常见默认组合给出提示），保存后可能按 VS Code 上下文优先级覆盖或被覆盖；带 `when` 条件的内置键位是否冲突需以 VS Code 实际生效为准。
37. **keybindings.json 保留注释但重排新增条目**：写入只在原数组内删除/追加 termuxFileBridge.* 条目并保留其它条目原文与注释；新增条目固定追加在数组末尾并采用统一缩进格式。若文件顶层不是数组或 JSONC 解析失败，会报中文错误并保持原文件不动；不会自动修复用户手写的无效 JSONC。若 VS Code 正在运行并同时改同一文件，写入以本扩展读取时的内容为基准，极端并发下可能覆盖同时保存的其它修改。
38. **F 键与特殊键**：普通单键、纯修饰键、单独 F 键会按需求拒绝并提示需包含 Ctrl/Alt/Shift 等修饰键；带修饰键的 F 键及常见方向/空格/标点组合允许。键盘录制按浏览器 `keydown` 的 `key` 值归一化，个别安卓输入法/外接键盘的键名差异未逐款实测。

## 二、直连模式（direct）
- 工作区本身放共享存储（`~/storage/shared/Code/<项目名>`），文件管理器与 git 同目录。
- 「迁移当前项目到共享存储」整项目复制（含 `.git`、空目录）并自动配置 `core.fileMode=false`、`core.symlinks=false`、`safe.directory`。
- 目标已存在时「覆盖合并」= 复制全部文件并清理目标里工作区已不存在的陈旧文件。
- 已知限制（安卓共享存储文件系统决定）：无可执行位（git hooks / 脚本跑不了）、无符号链接、大小写不敏感、FUSE 较慢。所以**工作区目录不允许设在共享存储**。

## 三、auto
按工作区路径自动判断；「切换存储模式」命令可按项目覆盖。

---

## 四、状态栏 4 个按钮（从左到右，纯图标相邻，占位最小；v0.10.3 起移除 ⚡ AI 图标）
| 按钮 | 点击作用 |
|---|---|
| `$(cloud)`（双向）/ `$(cloud-upload)`（twoWay=false 单向）/ `$(folder-active)` | **立即同步一次**（默认双向；v0.10.1 起除启动自动校验一次外默认手动，点击状态栏/面板「立即同步」按钮/命令才同步；直连模式显示 folder-active，点击提示无需同步）。同步中显示 `$(sync~spin) 校验 …` / `$(sync~spin) 同步 4/12` 进度；tooltip 显示 `保存自动更新：关（手动点此同步）` 或开 |
| `$(gear) 设置` | 设置与管理菜单 |
| `$(git-branch)` | 打开 Git 仓库可视化面板 |
| `$(folder-opened)` 📂 | 打开**工作区管理**（干净的项目根：选 / 建 / 改名 / 删项目） |

状态栏字号随全局界面，无法单按钮调字号；想整体更小可设 `window.zoomLevel` 负值。

## 五、命令（命令面板搜「文件桥」，共 19 条声明、18 条可见）
- 打开手机文件管理面板（手机存储可视）
- 打开 Git 仓库可视化面板（远程/提交/分支/连通性）
- 打开 AI 模型切换面板（Claude Code / Codex / Gemini CLI）
- **AI 模型切换 · Claude Code**（打开切换面板并直达该应用 Tab）
- **AI 模型切换 · Codex**
- **AI 模型切换 · Gemini CLI**
- **AI 一键切换（选应用→供应商→模型）**（不打开面板，QuickPick 三步完成）
- **打开工作区管理（选/建/改名/删项目）**（命令 id 仍为 `termuxFileBridge.openFolderPicker`）
- **修改工作区目录（干净的项目根）**
- **修改镜像目录（手机里可见的镜像位置）**（打开工作区管理面板并弹出镜像目录弹层，`termuxFileBridge.setMirrorRoot`）
- 文件桥设置与管理菜单（含「工作区管理」「修改工作区目录」「开关自动打开干净工作区」）
- **立即同步（双向：工作区 ↔ 手机镜像；twoWay=false 时单向）**（并弹出同步进度面板；v0.10.1 起默认手动入口）
- **查看同步记录/进度（双向同步进度面板，页头「立即同步」按钮）**（`termuxFileBridge.showSyncProgress`）
- 开关变更自动同步（默认关；开启后恢复保存/镜像轮询自动双向）
- 切换存储模式（mirror / direct / auto）
- 迁移当前项目到共享存储（直连模式）
- 复制手机侧目录路径
- 打开菜单（快捷入口，含工作区管理与修改工作区目录）

另注册兼容别名命令 `termuxFileBridge.openWorkspaceManager`（与「打开工作区管理」同一实现）；声明了但不在命令面板显示（`menus.commandPalette when:false`），只供旧配置/按键绑定引用。

---

## 六、手机文件管理面板（Webview）
浏览**手机共享存储全内容**（不止沙箱）：面包屑（用 `›` 分隔，不再满屏斜杠）、目录 / 文件图标、大小与修改时间。
- 动作：进入、打开（文本文件进编辑器；**二进制文件与文件夹会友好提示而不乱开**）、**拷入工作区（文件与文件夹都支持，目录递归复制；同名冲突有确认 / 类型冲突拒绝）**、重命名、删除（模态确认）、新建文件夹（校验非法名 / 重名）、更新镜像（按实际成败提示）、复制当前路径。
- **新建文件夹 / 重命名（v0.9.1）**：改为面板内自绘输入弹层（输入后点确定或按回车；手机软键盘「确定」也可提交）；非法名 / 重名 / 重命名为原名等由扩展侧校验，失败时错误显示在弹层内且不关弹层、保留已输内容。
- 路径安全：所有路径走 `guardShared`（对已存在部分 realpath、不存在尾部按字面拼接）——只允许共享存储内；符号链接逃逸（含「逃逸目录下新建的不存在路径」）会被拒；**存储根的任何别名（`~/storage/shared`、`/sdcard`、`/storage/emulated/0`、realpath）一律不可删 / 不可重命名**。
- 顶部 meta 行显示短路径（`内部存储/…`、`~/…`），不再铺满长斜杠路径。

## 七、工作区管理面板（原「可视化选文件夹」升级，v0.9.0）
- 打开方式：状态栏 📂 图标、命令面板「打开工作区管理（选/建/改名/删项目）」、设置菜单、快捷菜单。
- 默认展示 **workspaceRoot**（`~/projects`）：只有项目文件夹的干净列表；顶部面包屑只显示「工作区 › 子目录短名」，说明行只显示短路径 `~/projects`，**全程不渲染长斜杠路径**（完整路径只在「复制路径」写入剪贴板）。
- 行操作：点名字/「进入」进下级；「打开」把该文件夹作为工作区打开（`vscode.openFolder` 复用窗口）；「重命名」；「删除」（模态二次确认，递归删除，不可恢复）。
- 顶部：**新建项目**（输入名字 → 建在当前目录 → 自动打开为工作区）、**新建文件夹**（只建不打开）、**修改工作区目录**（输入新路径 → 校验 → 保存 → 自动建库）、**镜像目录**（v0.9.2：输入新镜像根 → 校验须在 `~/storage/shared` 下 → 保存并 toast 新位置）、**浏览其他目录**（切到只读浏览模式）、刷新、复制路径。
- 说明行显示「当前镜像目录：`内部存储/CodeMirror/<项目名>`」短路径；点「镜像目录」弹层预填当前 `mirrorRoot`，实时预览实际镜像路径，留空恢复默认。
- 浏览其他目录（只读）：根按钮切「家目录 / 内部存储」，可进入、可「打开」为工作区，不能新建/改名/删除（扩展侧直接拒绝，不只是藏按钮）；「返回工作区」回到项目列表。
- **输入方式（v0.9.1）**：新建项目 / 新建文件夹 / 重命名 / 修改工作区目录都在面板内自绘弹层里输入（`<form>` + `enterkeyhint="done"` + 「确定」「取消」按钮）；回车、手机软键盘「确定」、点「确定」都能提交；校验失败在弹层内报错、不关弹层、保留已输内容。
- 路径与名称安全：工作区相关一切操作都经 `guardWorkspace`（`realResolve` 后必须落在 workspaceRoot 内，逃逸符号链接及其下不存在子路径一律拒）与 `validEntryName`（非空、非 `.`/`..`、无 `/ \ : * ? " < > |` 与控制字符、不以点/空格结尾、不重名）；工作区根目录不可重命名 / 删除；新路径校验 `describeWsRootIssue`（在家目录内、非家目录本身、非共享存储，realpath 判定）。

## 八、Git 仓库可视化面板
- 顶部：仓库名、版本号（v0.9.3：`🌿 Git 仓库 · v0.9.3`）、连通性（自动测 `git ls-remote`，30s 轮询刷新）。
- **远程 / SSH / GitHub 连接块（v0.9.3）**：origin URL + 协议徽章（SSH / HTTPS / 本地路径）、无 remote 提示与按钮、SSH 密钥状态、Git 身份；详细见「零点零、v0.9.3」。
- **SSH 与 GitHub / Gitee 图形化管理块（v0.10.3）**：3 个主按钮——「生成密钥并复制 / 复制公钥」一键完成生成+复制（无密钥生成 ed25519 并复制公钥；已有密钥不覆盖直接复制并提示「密钥已存在，已复制公钥」）、「测试连通」一次测 GitHub 与 Gitee 并分两行显示身份（解析 Hi / Welcome to Gitee.com；GitHub 22 不通自动改试 ssh.github.com:443 并标注「（经 443 端口）成功」，成功后自动写 443 配置，次级小链接可撤销）、「设置账户」自绘弹层单选全局（`git config --global`）/ 本项目（`git config --local`，非仓库禁用）并填 user.name / user.email；面板分别显示「全局身份：…」「本项目身份：…」。
- 展示：分支芯片、HEAD、领先 / 落后、工作区改动（点击看 diff）、最近提交（点击复制哈希）、分支列表（点击切换）、stash 列表。
- 操作：刷新、测连通、fetch、pull、push（无上游自动 `-u origin HEAD`）、暂存全部、提交（**提交前先检查 user.name / user.email，缺身份只提示一次**）、提交并 push、stash、恢复 stash、新分支、切分支、改远程、克隆（**落点已存在会提前拒绝**）、初始化。
- **输入方式（v0.9.2 / v0.9.3 / v0.10.3）**：提交 / 提交并 push / 新分支 / 改远程 / 克隆（平台 + 协议 + URL + 落点；落点留空默认 `~/projects/<仓库名>`）都走面板内自绘弹层（`<form>` + `enterkeyhint="done"` + 「确定」「取消」+ 建议 Esc 取消），回车、软键盘「确定」、点「确定」均可提交；校验失败弹层内报错不关、保留已输内容。改远程 / 克隆弹层新增「平台」单选 GitHub (github.com) / Gitee (gitee.com)（默认 GitHub）+ 协议选择（有 SSH 密钥默认 SSH），`owner/repo` 简写按平台+协议自动拼 `git@github.com:owner/repo.git` / `git@gitee.com:owner/repo.git` / `https://github.com/owner/repo.git` / `https://gitee.com/owner/repo.git`；GitHub / Gitee HTTPS 实时提示并可一键换 SSH。删除远程 / 克隆完成后打开新仓库也走面板内确认弹层。
- **测连通（v0.9.2）**：点击置灰「测试中…」防连点，超时 28s，SSH 非交互参数，成功显示耗时，失败显示中文建议 + stderr 关键行（详见「零点、v0.9.2」）。
- 直连模式下自动配置 git 兼容参数（`core.fileMode=false`、`core.symlinks=false`、`safe.directory`）。

- 已知局限（v0.9.2）：① 命令面板的「修改工作区目录」仍用原生 `showInputBox`（桌面端兜底），手机端请从状态栏 📂 工作区管理 →「修改工作区目录」修改；② Git 面板「切分支」是列表点选（QuickPick）不是输入框；③ 以上弹层在无头 Chromium + code-server 下验证，未在安卓真机软键盘逐款输入法实测；④ `git clone` 支持本地路径 / SSH / HTTPS，但真机网络连通性未实测（校园 Wi-Fi 22 端口被拦时请切 5G）；⑤ 失败提示基于 git / ssh 的英文 stderr 文本匹配，不同版本文案略有差异时回落到通用提示 + 原始关键行；⑥ 镜像目录只允许在 `~/storage/shared` 下（面板 / 设置保存时强制），旧配置若已设到共享存储外仍只在 push 时警告（向后兼容），修改时会要求改到共享存储内；暂无「立即更新镜像」按钮（用状态栏云图标即可）；⑦ 改 mirrorRoot 不搬移旧镜像文件，旧目录需手动清理。
- 已知局限（v0.9.3）：① 已迁到图形化管理，但「切分支 / 思考档位 / AI 一键切换 / 设置与快捷菜单 / 模式切换」仍是纯点选 QuickPick 列表（不需要键盘确认）；② SSH 公钥「短摘要」是公钥文本 SHA256 的前 16 位 hex，不是 OpenSSH SHA256:base64 指纹格式（仅用于一眼区分密钥）；③ 生成 SSH 密钥调用系统 `ssh-keygen`（Termux 需已装 openssh；未装会提示 `pkg install openssh`），不设置 passphrase（无口令便于 BatchMode 非交互）；④ `~/.ssh/config` 的 443 开关只管理自己的标记块并把块放在文件最前（ssh 首匹配生效）；若手动写了其它 `Host github.com` 冲突项请自行清理；⑤ GitHub SSH 一键换地址只识别标准 GitHub 形态（`github.com/OWNER/REPO`、`git@github.com:OWNER/REPO`、`ssh://…github.com/OWNER/REPO`）与 `OWNER/REPO` 简写，Gist / GitHub Enterprise 域名不自动改写，请直接填完整 URL；⑥ 「测连通」附带 SSH 身份检查只对 GitHub SSH 远程触发；本地 bare 路径 / HTTPS 不会跑 `ssh -T git@github.com`；⑦ 真机软键盘各款输入法与 ssh 实际连通性仍以无头 Chromium + 本地 bare 仓库 E2E 近似验证，未逐款真机输入法实测；⑧ 删除远程只删本地 `.git/config` 的 `origin`，不动远程仓库和本地文件。

## 九、AI 模型供应商切换（三应用，cc-switch 直连机制）
一键切换 **Claude Code / Codex / Gemini CLI** 的模型供应商与模型；面板顶部三个应用 Tab，各 Tab 有自己的供应商列表与激活态（从真实配置文件反推）。

**只改「关键字段」，其余一律保留**（对齐 cc-switch 的投影 / 增量补丁思路）：

| 应用 | 配置文件 | 改写字段 |
|---|---|---|
| Claude Code | `~/.claude/settings.json` | `env` 里 `ANTHROPIC_*`、`CLAUDE_CODE_*`、`MAX_THINKING_TOKENS`、`API_TIMEOUT_MS` 等托管键先清后写（`permissions/hooks/enabledPlugins` 等与用户自己的 env 键保留） |
| Codex | `~/.codex/config.toml` | 顶层 `model_provider="custom"`、`model`、`model_reasoning_effort`、`model_context_window`；`[model_providers.custom]` 表写 `name/base_url/wire_api/experimental_bearer_token`。文本级 TOML 改写：**注释、其它表（MCP、自建供应商 …）原样保留**；写前粗校验（表头闭合、普通行必须 `key = value`、引号成对、多行数组跟踪），坏文件拒写。官方登录态 = 移除 `model_provider` 与密钥行。**不碰 `~/.codex/auth.json`** |
| Gemini CLI | `~/.gemini/.env` + `~/.gemini/settings.json` | `.env` 行级 merge：删除 `GEMINI_*` / `GOOGLE_*` 托管行（保留注释、空行、其它用户变量与顺序），再写 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`、`GEMINI_MODEL`；`settings.json` 只改 `security.auth.selectedType`（`oauth-personal` / `gemini-api-key`）与 `model.name`，其余原样保留 |

- **预设**：Claude Code 8 家；Codex 7 家（OpenAI 官方 / DeepSeek / Kimi / 智谱 GLM / 豆包 Coding Plan / 通义千问 Coding / OpenRouter）；Gemini CLI 3 家（Google 官方 / Google AI Studio / OpenRouter）。同一供应商密钥多应用共用（设一次即可）。
- **模型芯片**：每个模型带 上下文档位(k) · 思考强度 · 最大输出；点芯片即切换。
- **每个供应商可**：设/改密钥（仅存 globalState 本机，面板只显 `sk-x…1234` 掩码）、测连通、思考强度覆盖、编辑、删除；「恢复默认预设」；「添加自定义供应商」。
- **入口（v0.12.1）**：状态栏 ⚡ 仍不恢复（状态栏保持 4 个文件桥图标）；**⚙ 设置页面「AI 模型切换」**区块有 4 个整卡可点入口：Claude Code / Codex / Gemini CLI / 一键切换（每个入口左侧粗体应用名 + 一行摘要「当前：供应商 · 模型」/「未配置」，一键切换显示当前标签摘要；右侧「打开 ›」；整卡点击直接打开 AI 模型切换 Webview 面板对应标签，不是 QuickPick）；AI 面板页头有「← 设置」按钮跳回设置页；命令面板的 5 条旧命令（`打开 AI 模型切换面板（三应用）`、`AI 模型切换 · Claude Code / Codex / Gemini CLI` 三个直达命令、`AI 一键切换（选应用→供应商→模型）`）全部保留。
- **输入方式（v0.9.1 / v0.10.2）**：设/改密钥、编辑供应商、添加自定义供应商都走面板内自绘表单弹层（密钥为 password 输入框；供应商为多字段表单：名称 / base URL / wire_api(Codex，下拉) / **模型列表（v0.10.2 结构化编辑器：每模型一张卡片，模型名称文本 + 上下文长度下拉/自定义 + 思考强度横向单选 关/低/中/高 + 最大输出下拉/自定义 + 删除该模型；底部＋添加模型，至少 1 个，新行默认 200k/中/32000）** / 请求超时下拉 1/5/10/20 分钟）；回车 / 软键盘确定 / 点「确定」均可提交（radio/select 不误提交），校验失败弹层内报错且不关闭、已输内容保留；弹层内部可滚动、确定/取消按钮始终可点。
- **生效方式**：Claude Code 新开会话热重载生效；Codex / Gemini CLI 需重启。
- **安全与容错**：写前校验；首次写已存在配置文件前字节级备份到 `~/.termux-file-bridge/backups/ai-first-write/`（`*.bak` + `.source`）；原子写（临时文件 + rename）+ 0600 权限；带写锁。

## 十、设置项
- `termuxFileBridge.workspaceRoot`：**工作区目录**（干净的项目根，只放项目文件夹），默认 `~/projects`；必须在 `~` 家目录内、不能是家目录本身、不能落共享存储；支持 `~` 与绝对路径；启动时自动 mkdir -p 并首次放引导 README
- `termuxFileBridge.autoOpenWorkspace`：启动时自动打开干净工作区（无文件夹或打开的是家目录本身才打开；不抢已有项目/工作区；本次会话只试一次），默认 true
- `termuxFileBridge.mirrorRoot`：镜像根目录，默认 `~/storage/shared/CodeMirror`（**推荐用 📂 工作区管理 →「镜像目录」按钮修改**；留空/空白回退默认，相对路径按家目录展开，必须在 `~/storage/shared` 下且不能与工作区重叠）
- `termuxFileBridge.appendProjectName`：默认 true，在根目录下再建项目名子文件夹
- `termuxFileBridge.directRoot`：直连迁移落点根目录，默认 `~/storage/shared/Code`（设置菜单「修改直连落点」→ 工作区管理面板弹层）
- `termuxFileBridge.autoSync`：**变更后自动双向同步（默认关）**，默认 **false**。关闭时：仅插件启动时自动校验+双向同步一次，之后保存/文件监视/镜像轮询都不自动触发（也不启动 `pollMs` 轮询定时器），由用户点状态栏云图标 / 同步进度面板「立即同步」/ 命令面板「立即同步」手动同步。开启 true（或设置菜单「开关变更自动同步」写入全局设置；设置页直接改经 `onDidChangeConfiguration` 即时生效）后恢复工作区保存防抖约 0.9s + 镜像侧轮询（`pollMs`）+ `fs.watch` 可用时并用的自动同步；旧 workspaceState 覆盖值会在改设置项/开关时清除，以全局设置为准
- `termuxFileBridge.twoWay`：**双向同步**，默认 true；设为 false 退回旧单向（工作区 → 手机镜像，手机侧改动不回灌）
- `termuxFileBridge.pollMs`：**开启 `autoSync=true` 时**镜像侧轮询间隔（毫秒，默认 2500，范围 500–60000）；Android FUSE 上 fs.watch 不可靠，轮询 stat 快路径为主；`autoSync=false`（默认）时不启动该定时器
- `termuxFileBridge.conflictPolicy`：两侧冲突策略，`newer`（默认，修改时间较新者胜出）/ `workspace`（工作区胜）/ `mirror`（镜像胜）；败方备份到 `~/.termux-file-bridge/conflicts/`
- `termuxFileBridge.mode`：auto / mirror / direct（工作区级覆盖存在 workspaceState）
- `termuxFileBridge.exclude`：同步排除目录名数组（默认 `[.git, node_modules]`，两侧都排除，.git 永不触碰）

以上配置项均支持工作区级覆盖：在项目 `.vscode/settings.json` 里写同名键即可按项目指定不同位置（设置菜单 / 面板弹层的修改只写全局设置）。
改 mirrorRoot 不会搬移旧镜像目录，旧目录需自行删除。改镜像目录 = **📂 工作区管理 →「镜像目录」按钮**（`termuxFileBridge.setMirrorRoot` 命令 / 设置菜单同效）。

## 十一、前置条件与安装 / 升级
Termux 中执行一次 `termux-setup-storage` 并点 ALLOW。

```bash
code-server --install-extension termux-file-bridge-0.12.3.vsix
```
重启 code-server 或刷新浏览器。扩展跑在 code-server 的 Node 扩展宿主（`extensionKind=workspace`）。
从 0.9.x / 0.10.x / 0.11.0 / 0.12.0 / 0.12.1 / 0.12.2 升到 0.12.3：直接装新 vsix **覆盖**即可，设置、项目目录、镜像目录、已保存的 AI 自定义供应商与密钥、全局/本项目 Git 身份都不动；装完**重启 code-server 并强刷页面**，看面板页头出现 `· v0.12.3` 即新版生效。v0.12.3 新增快捷键设置（默认仅复制手机侧目录路径 Ctrl+Shift+C），不改配置键与数据，首次打开设置页可看到「快捷键」分区；从 v0.11.0 或更早升级后首次激活仍会自动清理旧版代理残留（移除 shell 标记块、停止确认属于本扩展的旧内核进程、删除旧数据目录与内核文件），清理到东西时提示一次「已移除旧版代理设置」；`~/.claude/settings.json` 不会被改动。AI 面板可从 ⚙ 设置页面「AI 模型切换」整卡直接跳转（也仍可从命令面板进入），AI 面板页头「← 设置」可跳回设置页。首次启动仍自动做一次全量校验（按内容握手，不会把手机里已有文件当删除），并弹出「文件桥·同步进度」面板与通知进度条（可在 ⚙ 设置页面「自动校验并同步」关掉，`termuxFileBridge.syncOnStartup=false`）；**v0.10.1 起之后默认手动同步**不变——改完手机文件或工作区文件后，点状态栏云图标 / 同步面板「立即同步」按钮 / 命令面板「立即同步」才双向同步一次。若想恢复「保存/镜像变动自动同步」，到 ⚙ 设置页面勾选「变更自动同步」或设置 `termuxFileBridge.autoSync=true`。
升级到 0.9.0 后首次启动：若没开文件夹或开的是家目录，会自动打开 `~/projects`（带一份 `README.md` 引导），点左下角 📂 图标即可新建/打开项目。

## 十二、开发 / 自测 / 重新打包
```bash
node test_extension.js   # mock vscode API，实跑扩展逻辑（当前 629 项断言）
python3 build_vsix.py    # 产出上级目录 termux-file-bridge-0.12.3.vsix
```