# Nora Desktop — Windows & macOS 本地个人 AI 伴侣

一款运行在你自己电脑上的 **Electron + 全 TypeScript + React** 个人 AI 伴侣桌面应用（无需配置 Python、Docker 或云端服务器，彻底摆脱 GitHub Actions 延迟与失败）。

以「活的个人记忆 + 真实数据源静默感知 + 静默门控提醒」为核心：它默默消化你的日常对话、Google Calendar 真实日程、重要 Gmail 来信、本机 Git 代码提交与 GitHub 动态，只在真正值得的时候通过原生系统通知温柔提醒你。

---

## 核心特性

1. **桌面端原生常驻，零摩擦随时唤起**
   - **系统托盘 / 菜单栏常驻**：关闭窗口时静默留在托盘，支持一键开启开机自启。
   - **全局快捷键呼出 Spotlight 浮窗**：在任何应用里按 `Cmd + Shift + Space`（macOS）或 `Ctrl + Shift + Space`（Windows）即可呼出悬浮快捷框，随口记事或提问，按 `Esc` 隐藏。
   - **原生系统通知**：主动关怀触发时直推 macOS 通知中心 / Windows 通知栏，点击即跳回主窗口对话。
2. **真实数据源中心（Sources Hub）**
   - **Gmail + Google Calendar（只读安全）**：内置桌面端一键 OAuth2 浏览器回环授权，自动同步真实日程进入「关注与日程」，并过滤广告/验证码后将高价值邮件提炼为上下文线索（**无日程时彻底静默，绝不机械打卡**）。
   - **本地 Git 仓库 + GitHub 动态**：使用系统原生目录选择器挂载本机项目目录（离线读 `git log`）并支持叠加 GitHub API，不用你每天汇报，Nora 自己就知道你这周在推进什么代码与课题。
3. **三层动态演化记忆（完全归你所有，换模型不丢记忆）**
   - 所有对话、原子记忆、未决事项（Open Loops）、外部信号与动态画像都保存在本机 SQLite（macOS: `~/Library/Application Support/Nora/nora.db`，Windows: `%APPDATA%\Nora\nora.db`）。
   - 支持 **OpenAI / Google Gemini / DeepSeek / OpenRouter（Claude 等）/ 本地 Ollama / 自定义端点** 随时热切换，且支持**主对话强模型 + 后台低成本提炼模型**分层配置。
4. **抗休眠本地常驻调度 + 静默门控**
   - 进程内按墙钟时间轮询，笔记本合盖休眠唤醒也不会丢失任务。
   - 主动关怀经过「免打扰时段 + 冷却期 + 临近事项硬门控」与「LLM 价值判断」两道拦截，宁可保持安静，绝不发无意义打扰。

---

## 本地运行与打包

> 环境要求：仅需 **Node.js 20+**（采用纯 WASM SQLite `sql.js`，无需在 Windows/macOS 上安装任何 C++ 编译工具链）。

### 1. 开发模式直接启动桌面客户端

```bash
npm install
npm run dev
```

### 2. 打包本机安装包

```bash
# macOS (产出 release/Nora-*-mac-arm64.dmg 与 x64.dmg)
npm run package:mac

# Windows (产出 release/Nora-*-win-x64-setup.exe)
npm run package:win
```

### 3. 通过 GitHub Actions 自动产出 Windows + macOS 安装包

仓库已内置 [release.yml](.github/workflows/release.yml)：在 GitHub 仓库的 **Actions → Build Desktop Installers (macOS & Windows) → Run workflow** 点击运行，或推送 `v2.0.0` 标签，即可自动在云端同时编译出 `.dmg` 与 `.exe` 安装包下载使用。

---

## 首次使用引导

1. 启动 Nora 后，前往左侧 **设置与运行**：选择你偏好的模型预设（如 Gemini / DeepSeek / OpenAI / OpenRouter / 本地 Ollama），填入 API Key 并点击「测试连接」。
2. 前往左侧 **数据源中心**：
   - 点击 **添加本地代码目录**，选中你的本地项目文件夹，点击「立即扫描本地 Git & GitHub」。
   - 如需接入 Gmail 与 Google Calendar，在 Google Cloud Console 创建一个「桌面应用（Desktop app）」类型的 OAuth Client ID，填入 Client ID 与 Secret 后点击 **一键连接 Google 账号** 即可完成只读授权。
3. 按 `Cmd/Ctrl + Shift + Space` 体验全局快捷浮窗。

---

## 测试与检查

```bash
npm run typecheck   # Main + Preload + Renderer 全量 TypeScript 类型检查
npm test            # Vitest 核心自动化测试（SQLite、中文记忆、静默门控、真实本地 Git 扫描）
npm run build       # 构建完整 Electron 生产包
```
