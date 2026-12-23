# Gemini Usage Statusbar HUD

[中文](#chinese) | [English](#english)

---

<a name="chinese"></a>
## 🚀 概览

**Gemini Usage Statusbar HUD** 是一款专为 Google Gemini (`https://gemini.google.com/`) 设计的极简微缩油猴脚本。它无缝内嵌至新版 Gemini 聊天页面的底部输入栏（同时兼容旧版界面），提供配额监控、动态倒计时与多账号记录总览，并**完全遵循官方页面路径同步数据**，最大限度避免触发风控。

### ✨ 核心功能

* **零占空间环绕进度环 + 底部说明条（适配新版 Gemini UI）**：通过自适应 SVG 进度环环绕整个圆角输入框外圈（随单行/多行输入实时跟随尺寸与圆角），配额说明条居中显示在免责声明上方，完全不挤占输入区域，并自动跟随页面浅色/深色主题与三档色彩预警。
* **静默同源 GraphQL 同步 + 自动校准**：直接发起与新版 `/usage` 页完全一致的同源只读 `GET` GraphQL 查询（毫秒级响应、**零标签页闪现**），零 `XHR/fetch` 劫持、零隐形 `iframe` / `doc.write` / CSP 改写；若未来官方更新查询签名，访问 `/usage` 页时通过只读 `Performance` API 自动校准最新签名。
* **安全多账号管理**：仅记录用户实际访问过的已登录账号，绝不盲扫探测未登录槽位（`u0~u4`）；支持点击后按顺序温和同步已登记账号，同屏对比 5 小时与每周限额。
* **智能联动刷新与防抖冷却**：支持纯 DOM 检测回答完毕后延迟刷新、跨标签并发锁与冷却防抖、自定义低频定时轮询（默认关闭，可选 5m/15m/30m），以及本地零请求实时倒计时。

### 📦 安装指南

您可以选择以下任一方式进行安装：

#### 方式一：Greasy Fork 一键安装（推荐普通用户）
1. 首先在浏览器中安装油猴管理插件：
   * **Tampermonkey**（强烈推荐）
   * **Violentmonkey**
2. 前往 Greasy Fork 官方页面：[点击访问 Greasy Fork 详情页](https://greasyfork.org/zh-CN/scripts/600672-gemini-usage-statusbar-hud)
3. 点击页面上的 **“安装此脚本”** 按钮即可，插件会自动接收后续的自动更新。

#### 方式二：本地新建脚本安装（适合开发者/DIY）
1. 确保浏览器已安装 Tampermonkey 或 Violentmonkey 插件。
2. 在油猴面板中点击 **“添加新脚本”**。
3. 将本仓库中 `gemini-usage-statusbar.user.js` 的完整源码复制并粘贴到编辑器中。
4. 保存脚本（快捷键 `Ctrl + S` / `Cmd + S`），即可在 Gemini 页面立即生效。

---

<a name="english"></a>
## 🚀 Overview

**Gemini Usage Statusbar HUD** is an ultra-lightweight userscript for Google Gemini (`https://gemini.google.com/`). It embeds cleanly into the new Gemini chat input bar (with legacy UI fallback), providing real-time quota display, local countdowns, and a multi-account overview using **strictly official `/usage` page navigation** to avoid triggering account risk controls.

### ✨ Key Features

* **Zero-Clutter Perimeter Progress Ring + Footer Status Bar (New Gemini UI Ready)**: Wraps a responsive SVG progress ring smoothly around the entire rounded input box (auto-tracking resize and multi-line expansion via `ResizeObserver`), while placing the compact clickable quota bar above the Gemini disclaimer text so zero input space is taken. Automatically adapts to light/dark themes and 3-stage color warnings.
* **Silent Same-Origin GraphQL Sync + Self-Calibration**: Fetches quota via the exact same-origin read-only `GET` GraphQL query used by the new `/usage` page (~100ms, **zero tab flashing**), with zero `XHR/fetch` hooking and zero hidden `iframe` / `doc.write` / CSP tampering. Automatically refreshes the query signature via the read-only `Performance` API whenever `/usage` is visited.
* **Safe Multi-Account Registry**: Only tracks accounts you have genuinely visited—never probes unvisited account slots (`u0~u4`). Supports gentle sequential syncing of registered accounts for side-by-side 5h and weekly quota comparison.
* **Smart Low-Footprint Refresh**: Pure DOM answer-completion detection, cross-tab sync locks and cooldowns, optional low-frequency polling (off by default; 5m/15m/30m), and zero-network local reset countdowns.

### 📦 Installation

Choose either of the following methods to install the script:

#### Method 1: Greasy Fork (Recommended for regular users)
1. Install a userscript manager extension in your browser:
   * **Tampermonkey** (Recommended)
   * **Violentmonkey**
2. Visit the script page on Greasy Fork: [Gemini Usage Statusbar HUD on Greasy Fork](https://greasyfork.org/zh-CN/scripts/600672-gemini-usage-statusbar-hud)
3. Click the **"Install"** button. The extension will automatically handle future updates.

#### Method 2: Local Manual Installation (Recommended for developers)
1. Install **Tampermonkey** or **Violentmonkey** in your browser.
2. Create a new userscript in your manager.
3. Copy the entire source code from `gemini-usage-statusbar.user.js` in this repository and paste it into the editor.
4. Save the script (`Ctrl + S` or `Cmd + S`), and it will take effect immediately on Gemini.

---

## ⌨️ Shortcuts & Interactions / 交互指南

* **Left Click / 左键点击**：展开/折叠多账号配额总览与设置面板。
* **Alt + Left Click / Alt + 左键**：通过官方 `/usage` 页面立即刷新当前账号配额。
* **Ctrl/Cmd + Alt + Left Click / 组合键 + 左键**：按顺序串行同步所有已登记账号的配额。
