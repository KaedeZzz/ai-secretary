# Personal Intelligence — 轻量级个人秘书 Agent 团队模板

一个**零重型框架、隐私优先、单仓库多专员**的个人 AI 秘书团队架构。  
不依赖 LangChain / CrewAI / AutoGen，全部由纯 Python 标准库 + 极简依赖（`httpx`、`feedparser`、`google-genai`、`pyyaml`、`openpyxl`）构成。

Fork 本仓库后，你会拿到一套完整的**通用骨架与配置模板**——所有专员的名字、人设、数据源、预算与偏好都由你自己填写，并且默认通过 `.gitignore` 严格留在本地，不会误传隐私数据到 GitHub。

---

## 核心设计理念

1. **各司其职、直报本人**：每个专职部门 Agent（情报、财务、日程邮箱等）独立存放在 `agents/<name>/` 下，各自采集处理并直接向你汇报；秘书长（`agents/secretary`）只负责团队巡检、跨部门协调与记忆维护，不截留日常汇报。
2. **抓取与总结解耦**：确定性逻辑（RSS 抓取、账单解析、去重、统计计算）由 Python 脚本完成并落盘到 `data/raw/`；大模型只负责精读、提炼与自然语言简报，避免算术幻觉与高额 Token 消耗。
3. **上下文防稀释**：
   - `data/memory/preferences.md` 只放全员共用的背景与底线（建议 ≤ 600 字）；
   - 各部门专属规则只写在各自的 `agents/<name>/prompt.md`（单一事实来源，不重复抄写）；
   - 历史反馈与变更单独记入 `data/memory/feedback_log.md`，运行时不加载。
4. **隐私与模板彻底隔离**：所有真实配置、提示词、记忆本、账单、原始数据与密钥均在 `.gitignore` 中排除；仓库仅追踪代码、架构与 `*.example.*` 模板。

---

## 目录结构

```text
.
├── AGENTS.example.md                     # Engineer Agent 规则模板（复制为 AGENTS.md）
├── .env.example                          # 环境变量模板（复制为 .env）
├── requirements.txt                      # 轻量 Python 依赖
├── shared/
│   ├── llm.py                            # 统一 Gemini API 封装（轻量模型优先）
│   ├── notify.py                         # 统一推送封装（Gmail SMTP）
│   └── state.py                          # 本地 JSON 去重状态存储
├── data/
│   ├── memory/
│   │   ├── preferences.example.md        # 全员共享记忆本模板（复制为 preferences.md）
│   │   └── feedback_log.example.md       # 历史反馈记录本模板（复制为 feedback_log.md）
│   ├── raw/                              # 抓取原始数据、简报与本地账单（gitignored）
│   └── state/                            # 去重与账本状态 JSON（gitignored）
├── agents/
│   ├── secretary/                        # 秘书长：团队健康巡检与跨部门统筹
│   ├── intel/                            # 情报部：多源 RSS 新闻简报 + 晚间观赛指南（--sports）
│   ├── finance/                          # 财务部：银行账单/随手记账确定性拆解与分桶追踪
│   └── mailcal/                          # 日程与邮箱部：Google Calendar 代管与收件箱分拣助手
└── .github/workflows/                    # GitHub Actions 定时任务与冒烟测试模板
```

每个 `agents/<name>/` 目录都遵循统一结构：
- `main.py`：入口脚本，均支持 `--dry-run`（仅预览/自检，不发推送、不改状态）。
- `config.example.yaml` → 复制为 `config.yaml` 后填写你自己的名称、数据源、预算或排期。
- `prompt.example.md` → 复制为 `prompt.md` 后定制你自己的 Agent 名字、说话风格与汇报规则。

---

## 快速开始（Fork 后 5 分钟跑通）

### 1. 克隆并安装依赖

```bash
git clone https://github.com/<your-username>/<your-repo>.git
cd <your-repo>
python -m venv .venv

# Windows (PowerShell)
.venv\Scripts\Activate.ps1
# macOS / Linux
source .venv/bin/activate

pip install -r requirements.txt
```

### 2. 复制模板并给你的团队起名

将仓库中的 `*.example` 模板复制为本地正式文件（这些正式文件已被 `.gitignore` 忽略，不会被推回 GitHub）：

**PowerShell（Windows）：**
```powershell
Copy-Item .env.example .env
Copy-Item AGENTS.example.md AGENTS.md
Copy-Item data\memory\preferences.example.md data\memory\preferences.md
Copy-Item data\memory\feedback_log.example.md data\memory\feedback_log.md

foreach ($agent in @("secretary", "intel", "finance", "mailcal")) {
  Copy-Item "agents\$agent\config.example.yaml" "agents\$agent\config.yaml"
  Copy-Item "agents\$agent\prompt.example.md" "agents\$agent\prompt.md"
}
Copy-Item "agents\intel\sports_config.example.yaml" "agents\intel\sports_config.yaml"
Copy-Item "agents\intel\sports_prompt.example.md" "agents\intel\sports_prompt.md"
```

**Bash（macOS / Linux）：**
```bash
cp .env.example .env
cp AGENTS.example.md AGENTS.md
cp data/memory/preferences.example.md data/memory/preferences.md
cp data/memory/feedback_log.example.md data/memory/feedback_log.md

for agent in secretary intel finance mailcal; do
  cp "agents/$agent/config.example.yaml" "agents/$agent/config.yaml"
  cp "agents/$agent/prompt.example.md" "agents/$agent/prompt.md"
done
cp agents/intel/sports_config.example.yaml agents/intel/sports_config.yaml
cp agents/intel/sports_prompt.example.md agents/intel/sports_prompt.md
```

随后按需编辑复制出来的本地文件，把其中的 `{{ENGINEER_NAME}}`、`{{SECRETARY_NAME}}`、`{{INTEL_NAME}}`、`{{FINANCE_NAME}}`、`{{MAILCAL_NAME}}` 替换为你自己起的名字和人设，并填入你的 RSS 源、预算、邮箱规则等。

### 3. 配置环境变量（`.env`）

```env
GEMINI_API_KEY=your_gemini_api_key
# GEMINI_MODEL=gemini-3.5-flash-lite
GMAIL_USER=your_email@gmail.com
GMAIL_APP_PASSWORD=your_16_char_app_password
# GMAIL_TO=recipient@example.com  # 留空默认发给 GMAIL_USER 自己
```

> 说明：若你只在本地用 AI 编程助手（如 Antigravity / Claude Code / Cursor）直接读取 `data/raw/` 生成简报，甚至可以不填 `GEMINI_API_KEY`，只用脚本完成抓取、解析与邮件发送。

### 4. 本地 `--dry-run` 验证

```bash
python agents/secretary/main.py --dry-run
python agents/intel/main.py --dry-run
python agents/finance/main.py --dry-run
python agents/mailcal/main.py --dry-run
```

无报错即代表全套环境就绪。

---

## 内置部门模板说明

| 目录 | 职能 | 常用命令 |
| :--- | :--- | :--- |
| `agents/secretary` | 团队健康巡检、记忆本检查 | `python agents/secretary/main.py --status` |
| `agents/intel` | RSS 新闻抓取精读 + 足球/F1/电竞晚间观赛指南（`--sports`） | `python agents/intel/main.py --collect`<br>`python agents/intel/main.py --sports --dry-run`<br>`python agents/intel/main.py --send-file <md>` |
| `agents/finance` | `.xlsx`/`.csv` 账单解析、夜间/小额/银行卡穿透雷达、随手记账、分桶水位 | `python agents/finance/main.py --analyze`<br>`python agents/finance/main.py --log-tx --amount 35 --merchant "示例餐厅"`<br>`python agents/finance/main.py --update-buckets --daily 800` |
| `agents/mailcal` | 日历巡检与收件箱分拣助手（配合本地 Gmail / Google Calendar CLI 插件使用） | `python agents/mailcal/main.py --dry-run`<br>`python agents/mailcal/main.py --record-triage ...`<br>`python agents/mailcal/main.py --send-file <md>` |

---

## GitHub Actions 云端自动调度（免开机、免代理）

仓库在 `.github/workflows/` 下附带了定时任务配置，推荐另建一个 **Private（私有）仓库** 存放你的真实 `config.yaml` / `prompt.md` / `preferences.md`，并把密钥配置到私有仓库的 **Settings → Secrets and variables → Actions** 中：

- `intel.yml`（情报 + 晚间观赛）：每天北京时间 `12:00`、`20:00`（新闻）与 `18:00`（观赛指南）自动运行。需配置 Secrets：`GEMINI_API_KEY`、`GMAIL_USER`、`GMAIL_APP_PASSWORD`（可选 `GMAIL_TO`、Variables `GEMINI_MODEL`）。
- `mailcal.yml`（日程与邮箱云端版）：每天北京时间 `12:00` 通过 Google OAuth2 REST API 自动巡检日历、静默入历、为重要邮件拟草稿并归档明显噪音（代码层严格禁发信、禁删信、禁删日程）。额外需配置 Secrets：`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REFRESH_TOKEN`（本地运行一次 `python agents/mailcal/main.py --auth-google` 即可获取 Refresh Token）。
- `finance.yml`：因为涉及本地银行流水，默认仅保留手动触发的 `--dry-run` 冒烟测试，真实账单分析建议留在本地运行。

---

## 隐私保护清单

以下文件与目录均已写入 `.gitignore`，**默认不会被 Git 追踪或上传**：
- `.env`（API Key 与邮箱应用密码）
- `AGENTS.md`（你的 Engineer Agent 个人设定）
- `data/memory/preferences.md`、`data/memory/feedback_log.md`（个人背景、偏好与反馈记录）
- `agents/*/config.yaml`、`agents/*/prompt.md`（你的专员命名、预算、银行卡、订阅与私有提示词）
- `data/raw/*`、`data/state/*.json`（抓取原文、生成的简报、银行账单与去重/记账状态）

> 推送前建议运行一次 `git status` 确认只有代码、文档与 `*.example.*` 模板在暂存区中。
