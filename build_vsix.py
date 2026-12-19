#!/usr/bin/env python3
"""把 termux-file-bridge 打包为 code-server 可安装的 .vsix（手工 OPC 包结构，与 vsce 产物同构）。"""
import os
import zipfile

BASE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(BASE), "termux-file-bridge-0.12.3.vsix")

CONTENT_TYPES = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="xml" ContentType="text/xml" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
</Types>
"""

MANIFEST = """<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="zh-CN" Id="termux-file-bridge" Version="0.12.3" Publisher="guzifeng" />
    <DisplayName>Termux 文件桥</DisplayName>
    <Description xml:space="preserve">Termux/code-server 文件桥：工作区目录、v0.12.3 快捷键（设置页「快捷键」分区列出全部文件桥实质命令、重复别名不重复列；仅「复制手机侧目录路径」默认 Ctrl+Shift+C（when !terminalFocus），其余默认无快捷键可自定义；自绘弹层录制组合键：拒绝无修饰键单键/F 键、冲突校验指出占用命令、VS Code 内置占用给提示、支持清除/全部恢复默认/打开 VS Code 快捷键页；安全 JSONC 读写用户 keybindings.json：BOM/注释/尾逗号、原子写、仅改 termuxFileBridge.* 条目并保留其它条目与注释原文，改默认键写负命令 -termuxFileBridge.copyPhonePath，清除/恢复默认删净用户与负命令条目），v0.12.2 AI 模型切换面板审计修复（测连通按当前激活模型与官方态统一提示、兼容 max_tokens=16 与 HTTP 状态/服务端 message/中文网络超时原因、重渲染保留结果与防连点；思考强度改为面板内自绘单选弹层并修自定义供应商覆盖与回显；模型名允许冒号仅禁空白；新增自定义供应商 base URL 留空+placeholder、Codex maxOutput=0 归一化 32000、模型字段回车不误提交），v0.12.1 ⚙ 设置页 UI 精简与视觉优化（删除顶部/区块冗余说明与底部版本行；区块标题去 A./B./C. 编号与配置键括号；开关自绘 switch、单选卡片式胶囊、按钮统一高度与短文案；路径加短标签；AI 模型切换 4 个入口改为整卡可点卡片，显示「当前：供应商 · 模型」/未配置；AI 面板说明轻度精简；功能/id/消息协议/确认弹框不变），v0.12.0 移除内置代理与设置页代理区块，新增激活时一次性旧版代理残留清理（仅移除自己的 shell 标记块、仅停止命令行确认属于本扩展的旧内核进程、删除旧数据目录与内核文件；清理后提示一次「已移除旧版代理设置」，绝不碰 ~/.claude/settings.json），设置页 AI 模型切换区块显示 Claude Code / Codex / Gemini CLI 当前供应商 / 当前模型摘要（未配置显示「未配置」），AI 面板页头新增「← 设置」按钮跳回设置页；v0.11.0 设置页 AI 模型切换 4 个页面跳转按钮保留；v0.10.4 ⚙ 设置改为独立「文件桥·设置」Webview 页面（同步 / 工作区与目录分区、可勾选与单选、每项改动先弹确认/输入弹层再保存、说明开关效果；新增 syncOnStartup 进入 VS Code 自动校验同步开关，默认 true）；v0.10.3 去掉状态栏 AI ⚡ 图标、Git 面板「SSH 与 GitHub / Gitee」三主按钮（生成密钥并复制/测试双平台连通自动 443 回退/设置账户全局或本项目）、改远程与克隆支持 GitHub & Gitee 平台单选与地址转换；v0.10.2 AI 自定义供应商弹层结构化模型编辑器（点选上下文/思考强度/最大输出/超时，支持自定义、增删多个模型、前后端校验与可滚动弹层；同时兼容旧 spec 字符串）、双向同步（twoWay 默认：工作区 ↔ 手机镜像，三方基线、冲突备份；v0.10.1 起默认手动同步：仅启动时自动校验+双向同步一次并显示进度条/进度面板，之后点状态栏或面板「立即同步」按钮才同步，autoSync 默认关可重新打开自动同步；twoWay=false 可退回单向）、v0.9.3 全图形化（0 原生输入框、SSH/GitHub/远程仓库管理）、直连迁移与 git 兼容、手机文件管理面板、Git 可视化面板，以及 Claude Code / Codex / Gemini CLI 三应用一键切换模型供应商（cc-switch 直连机制）；v0.9.1 面板内自绘输入弹层（手机软键盘确定/回车/点确定均可提交）；v0.9.2 Git 面板全部输入改自绘弹层、测连通健壮化（SSH 非交互/28s 超时/中文排错提示），镜像目录可在工作区管理面板「镜像目录」按钮修改并校验须在 ~/storage/shared 下。</Description>
    <Tags>termux,android,file,git,sync</Tags>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
"""

with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", CONTENT_TYPES)
    z.writestr("extension.vsixmanifest", MANIFEST)
    for name in ("package.json", "extension.js", "README.md"):
        z.write(os.path.join(BASE, name), "extension/" + name)

with zipfile.ZipFile(OUT) as z:
    bad = z.testzip()
    assert bad is None, bad
    print("OK", OUT, os.path.getsize(OUT), "bytes")
    print("\n".join(z.namelist()))