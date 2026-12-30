# 使用指南 — AI Reliability Copilot

这份文档讲：**作为用户怎么用**（不是怎么开发）。如果你刚 clone repo 想试试或部署到团队用，从这里开始。

> English-speaking team? Mostly the same workflow — the UI has a 中文/English toggle in the top right.

---

## 0. 一句话功能总览

| 你输入 | AI 给你 | 用在哪里 |
|---|---|---|
| 一段事故上下文（log / 指标 / on-call 笔记） | 9 段结构化响应：摘要、SEV、根因假设、排查清单、缓解方案、postmortem 草稿、follow-up | 凌晨被 page 醒后的 5 分钟内 |
| Datadog / PagerDuty / Sentry alert JSON | 同上（自动解析字段） | 不想打字 |
| 公司内部 runbook / 历史 postmortem | AI 每次分析会引用相关片段 | 让 AI 懂你们的系统 |
| 任意场景中选一个 | 一键跑分析 + 对比 prompt 版本 | demo / 测试 prompt |

---

## 1. 第一次启动（5 分钟）

### 1.1 准备 3 个东西

| 需要什么 | 哪里拿 | 必需？ |
|---|---|---|
| **DeepSeek API key** | [platform.deepseek.com/api_keys](https://platform.deepseek.com/api_keys) | ✅ 默认必需，每次分析 ~$0.002；也可以[改用 OpenAI、Anthropic 或本地 Ollama](./docs/self-hosting.md#choose-a-model) |
| **Supabase 项目** | [supabase.com/dashboard](https://supabase.com/dashboard)（free tier 够用） | ✅ 必需，存事故/分析/eval |
| **OpenAI API key** | [platform.openai.com](https://platform.openai.com/api-keys) | ⭕ 可选，启用后语义检索准很多（~$0.10/月） |

### 1.2 本地配置

```bash
# 1. clone & install
git clone https://github.com/YanpengQi7/ai-reliability-copilot
cd ai-reliability-copilot
npm install

# 2. 创建 .env.local（参考 .env.local.example）
cat > .env.local <<'EOF'
DEEPSEEK_API_KEY=sk-你的key
NEXT_PUBLIC_SUPABASE_URL=https://你的项目.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=sb_publishable_或legacy_anon
SUPABASE_SERVICE_ROLE_KEY=sb_secret_或legacy_service_role  # ← 服务端用，会绕过 RLS
# 可选：OPENAI_API_KEY=sk-...
EOF

# 3. 在 Supabase SQL Editor 里粘贴并运行 supabase/schema.sql
#    （会创建 6 个表 + 索引 + 4 个 RPC 函数 + 启用 vector / pg_trgm 扩展）

# 4. 灌 5 个示例场景（DB pool / OOM / dependency / DNS / cache stampede）
npm run seed:scenarios

# 5. 启动
npm run dev
# → http://localhost:3000
```

如果浏览器打开看到首页 + 右上角能切语言 + `/incidents` 显示 "暂无故障记录"（不是 "数据库未配置"），就齐了。

---

## 2. 五种核心工作流

### 调查证据与可携带报告

在 **Investigate** 中，可按原文搜索本次调查的证据，并组合类型、完整服务名称及「已引用 / 未引用」筛选。点击规划决策、结论或根因假设中的证据引用，会展开对应记录并清除会隐藏它的筛选条件。缺失引用和同一 ID 下相互冲突的记录会明确提示，便于核对。引用检查仅确认记录是否存在及标识是否冲突，事实支持与计算仍需审查。

用「复制调查报告」「下载 Markdown」「下载 JSON」保存完整调查，包括诊断、支持证据与反证、结构化测量与推导、未解决的信息、规划决策、成功 / 无数据 / 拒绝 / 失败的读取记录、使用量和结构化响应。报告保留未知严重等级和未完成状态，包括预算或步骤上限导致的未完成结果。无论当前如何筛选，导出都会包含本次运行的全部记录。

场景与请求的输出语言在开始调查时固定；之后更改选择不会修改已有报告。重新运行会重置证据筛选和原始证据导出选项，取消的旧响应也不会覆盖新结果。未收到结果或已取消的调查不会提供报告导出。

原始证据文本、工具输入与观察结果、规划器查询字段默认不包含，需主动勾选。导出前会脱敏已支持模式的凭据；报告叙述和来源信息仍可能包含故障细节，请在分享前检查。来源哈希明确标识为原始记录的溯源信息，省略或脱敏后的内容无法使用该哈希验证。筛选和导出只在浏览器中完成，不会额外调用模型、写入服务器或自动保存到浏览器存储。

### 工作流 A：手动粘一段事故文字 → 拿到结构化分析

最基本的用法，适合 on-call 中拿到一段混乱的 Slack 讨论 / log。

1. 打开主页
2. 把上下文粘进 "原始上下文" 框（至少 20 字）。可填 `服务` + `症状`（可选，AI 也能猜）
   也可以点击 **选择文件** 或拖入最多 5 个 UTF-8 `.txt`、`.log`、`.json`、`.md`、`.csv` 文件，先查看预览，再选择追加或替换上下文。单个告警 JSON 文件用「替换」导入后，可继续点击 **解析告警 JSON**。无效批次或超出 50,000 字符上限的导入不会改变现有上下文，也不会自动截断。
3. 选 Prompt 版本（v1 / v2）和输出语言（English / 中文）
4. 点 **分析故障**
5. AI 流式输出 9 段，结束后自动跳转到 `/incidents/[id]` 永久保存

**凭据检查** 会显示已检测到的凭据类型和位置，不重复显示凭据内容。可点击「在编辑器中脱敏」先检查结果；分析前也会自动在浏览器中移除已支持模式的凭据。保存和导出的输入快照使用同一份脱敏结果。私钥会完整移除，缺少结束标记的私钥也会移除其后剩余内容。检测只覆盖已知模式，请自行检查其他敏感信息。导入阶段仅在浏览器内读取文件，开始分析时才发送文件内容。

后续可以：
- 在详情页换个 prompt 重新跑（**用 prompt v1 / v2 重新运行**）
- 点 **用 rubric 评估** 让另一个 LLM 给打分
- 点命令右上角的 **Copy** 复制到终端
- 在「分析历史与对比」选择任意历史分析，再选择对比基准，查看九个分析部分的变化。评估按钮与内部文档引用始终对应当前查看的分析。
- 用「复制报告」「下载 Markdown」「下载 JSON」导出完整分析，用于交接或复盘。原始故障上下文默认不包含，需主动勾选。

如果分析已完成但保存失败，或部署关闭了持久化，首页仍可导出报告。报告使用开始分析时提交的标题、服务和症状；之后编辑输入不会改变这份报告。中途停止或未完成的生成不会提供完整报告导出。

**响应工作区** 将排查清单、缓解措施和后续行动变成手动任务列表。为每项行动填写负责人、实际观察结果或阻塞原因，并选择「待处理」「进行中」「受阻」或「已完成」。计数和筛选帮助接班人定位未完成事项。命令、预期输出、风险和回滚步骤始终保留；完成状态由你手动记录。

用「复制交接」「下载 Markdown」「下载 JSON」导出交接记录。交接包含所有建议行动与实际进度，并单独列出受阻和未完成事项；实际观察结果与模型预期明确分开。原始上下文和症状不会包含，已支持模式的凭据会从负责人、备注和建议中脱敏，请在分享前检查其他敏感内容。

进度默认只保留在当前页面。已保存分析可主动勾选「在此浏览器记住进度」，只在本浏览器保存状态、负责人和观察结果，不会同步给团队。取消勾选会删除本地副本，当前页面的进度仍保留；其他已打开的标签页也会停止保存此分析的进度，同时保留各自的会话笔记。不同故障、分析版本和内容各自独立，重新分析从空白进度开始。保存失败时仍可在首页临时跟踪并导出交接；重置进度需要在工作区中确认。

---

### 在故障档案中查找历史记录

「故障」页面可搜索全部已保存记录，不再局限于最新的 50 条。在标题、服务和症状中搜索原文，也可组合完整服务名称与创建日期范围。搜索不区分大小写，`%`、`_`、`*` 等符号按原文匹配；完整服务名称区分大小写。日期使用 UTC 时区，包含所选的起止日期。点击记录中的服务标签，可直接按该服务筛选。

每页显示最多 25 条记录，用「较早的匹配记录」继续查看历史，用「最新的匹配记录」返回当前筛选条件下的最新结果。筛选条件和当前页面保存在地址中，可用于书签、浏览器历史或分享给已有访问权限的人。重新应用筛选会从最新匹配记录开始；「清除全部筛选」也会清除尚未提交的输入。未记录创建时间的故障排在最后。

档案列表只读取展示所需的标题、服务、症状、创建时间和 ID，不读取原始上下文。无效条件会先提示更正，不会执行查询；读取失败时可重试当前页面。部署原有的故障数据访问限制仍然生效。

### 工作流 B：粘 alert JSON → AI 自动解析

凌晨 3 点被 Datadog page 醒，alert payload 就在 Slack 里。**不要打字**。

1. 整段 JSON 粘进 "原始上下文" 框
2. 点框右上角的 **🟢 解析告警 JSON**
3. 标题 / 服务 / 症状自动填好，原始上下文重写成结构化清单
4. 直接点 **分析故障**

支持的 3 家：
- **Datadog** webhook event（识别 `alert_id` / `alert_title` / `alert_metric`）
- **PagerDuty** events API v2 + webhook v3（识别 `event.event_type` / `messages[]` / `incident`）
- **Sentry** issue alert（识别 `data.issue` / 裸 `issue`）

不识别就会显示 "未识别的告警格式" —— 这时直接当文本用。

---

### 工作流 C：把公司内部文档塞进知识库 → AI 引用着回答

**这是这个工具变成 "公司专属" 的关键**。AI 默认只懂通用 SRE，灌了你们的 runbook 之后就懂你们的服务名、SLO、过去出过什么事。

```bash
# 1. 把你们公司的 markdown 文件放到一个目录（或者用项目自带的 sample-kb/）
ls sample-kb/
# runbook-payment-svc.md  postmortem-2026-03-12-payment-svc.md  service-catalog.md

# 2. 灌进去
npm run kb:ingest              # 默认 ./sample-kb
# 或者你公司自己的目录：
npm run kb:ingest -- ./docs/runbooks
npm run kb:ingest -- ./docs --kind=runbook   # 强制全部当 runbook

# 输出类似：
# embedding provider: none (trigram-only mode — set OPENAI_API_KEY for semantic search)
# found 3 markdown files
#   ✓  postmortem-2026-03-12-payment-svc.md (postmortem, 3 chunks)
#   ✓  runbook-payment-svc.md (runbook, 2 chunks)
#   ✓  service-catalog.md (service, 2 chunks)
# done: 3 ingested · 0 unchanged · 7 chunks written
```

**自动 kind 识别规则**（按文件名）：
- 含 `postmortem` / `incident-report` → `postmortem`
- 含 `runbook` / `playbook` → `runbook`
- 含 `service` / `catalog` → `service`
- 含 `architecture` / `arch-` → `architecture`
- 其他 → `other`

**幂等**：基于 SHA256 内容哈希。文件没变就跳过，不浪费 embedding 费用。

**两种检索后端**：
- 有 `OPENAI_API_KEY` → pgvector + `text-embedding-3-small`（语义匹配，准）
- 没有 → pg_trgm（词法匹配，~70% 一样好，免费）

灌完之后，**每次分析自动注入 top-5 相关片段**到 prompt。在 `/kb` 看已灌的 doc 列表；在事故详情页能看到 "AI 参考的内部文档" 卡片，标明哪些段被引用了（**审计追溯**）。

#### 内部文档应该写成什么样

最好的 runbook 包含：
- **服务一句话定位** + 上下游
- **常见失败模式 + 错误关键词** （让 AI 能搜到）
- **危险操作的提示**（"千万不要 restart prod，要 failover"）
- **历史事故清单**（让 AI "我们 2025-08 见过类似情况"）

参考 [sample-kb/runbook-payment-svc.md](sample-kb/runbook-payment-svc.md) 和 [sample-kb/postmortem-2026-03-12-payment-svc.md](sample-kb/postmortem-2026-03-12-payment-svc.md)。

---

### 工作流 D：从场景库一键 demo

适合：第一次给同事看 / 教新人 / 验证 prompt 改动没破坏什么。

1. 打开 `/scenarios`，5 个场景一目了然（DB pool / OOM / dependency timeout / DNS / cache stampede）
2. 每个场景都附了完整 raw context（点 "展开原始上下文" 看）
3. 点 **用 AI 分析** → 自动跑 + 跳详情页

没有公开故障数据的部署（包括公开 demo）打不开详情页，所以按钮会改为打开录制的运行，或打开 `/investigate`。

这 5 个场景**也是 prompt 评估的 regression suite**。改了 prompt 之后跑 `npm run evals:run` 就会对比所有 5 个的得分。

---

### 工作流 B-bis：直接接 webhook，alert 触发即分析（无需打开 UI）

最贴近 production on-call 的形态：Datadog/PagerDuty/Sentry 直发 `POST /api/webhook/alert`，自动建 incident，**202 立即返回**，**后台跑分析**，~15s 后访问返回的 url 看结果。

```bash
# 设个 secret（可选但生产强烈建议）
TOKEN=$(openssl rand -hex 32)
printf '%s' "$TOKEN" | vercel env add WEBHOOK_SECRET production
vercel --prod
```

在 alerter 里配置 URL `https://your-deployment/api/webhook/alert`，并添加请求头：

```
Authorization: Bearer <TOKEN>
```

如果告警平台不支持 `Authorization`，也可以使用 `X-Webhook-Secret: <TOKEN>`。
不要把 token 放进 URL；旧版 `?secret=` 仅在显式设置
`ALLOW_LEGACY_QUERY_SECRET=true` 时兼容。

行为：
- 自动 parser 识别 Datadog / PagerDuty / Sentry payload（任何 JSON 都接，识别不出来就当 raw text）
- **fast ACK**：< 100ms 返回 `{ status: "accepted", incident_id, url }`
- **后台**：跑 KB 检索 + LLM 分析 + embedding，~15s 完成
- **后续通知不重复分析**：恢复（Datadog `Recovered`、PagerDuty `incident.resolved`、Sentry `resolved`）、确认、重复提醒等会返回 200 `{ status: "ignored" }`，不建 incident、不花模型费用。确实要分析时加请求头 `X-Copilot-Force: true`
- payload 上限 1 MB；分析时保留解析后的前 50,000 个字符
- 模型返回的格式不完整时会自动重试一次
- 失败也会写一条 "Background analysis failed: ..." 的 placeholder analysis，方便排查
- 配上 Slack：alerter 用 webhook 同时发 Slack（with 这个 url）→ thread 里点开就有完整分析

### 工作流 D-bis：在自己的 Claude Code 里用（MCP 模式 — 推荐给团队内部）

MCP server 提供 KB / similar incidents / scenarios / alert parsing 和持久化工具；**分析由 MCP 客户端当前配置的模型生成**，server 不会调用一个隐藏的 incident-analysis 模型。成本取决于客户端订阅、embedding 配置和数据库部署；不同模型的分析质量也没有固定保证。

```bash
# 一次性 setup（每个用户跑一次）
claude mcp add --transport http ai-reliability http://localhost:3000/api/mcp

# 然后在任何 Claude Code 会话里
claude
> 我手上有个 payment-svc 的 incident，p99 飙到 4.8s，error rate 12%。
> 用 ai-reliability MCP 查一下相关 runbook 和过去类似事件，按 9 段格式输出分析，然后保存。
```

Claude 会自动调：
- `search_kb` 拿相关 runbook 片段
- `find_similar_incidents` 找历史类似事件
- `get_output_schema` 拿 9 段输出 schema 规范
- 自己（用你的 Claude 订阅）生成分析
- `save_incident_analysis` 持久化，返回 url

暴露的 7 个工具（在 [src/lib/mcp/server.ts](src/lib/mcp/server.ts)）：

| 工具 | 用途 |
|---|---|
| `search_kb(query, limit?)` | 搜内部 runbook / postmortem / service catalog |
| `find_similar_incidents(text, limit?)` | 找历史类似事故 |
| `list_scenarios()` | 列 5 个 demo 场景 |
| `get_scenario(slug)` | 拿完整场景上下文 |
| `parse_alert_json(json)` | 解析 Datadog/PagerDuty/Sentry webhook |
| `get_output_schema()` | 拿 9 段输出规范 + 严重程度 rubric |
| `save_incident_analysis(...)` | 保存用户生成的分析到 DB，返回 url |

**两种使用方式可以共存**：web UI（demo / 给没装 Claude Code 的人看）+ MCP server（给真在工作流里用的工程师）。

---

### 工作流 E：查看 / 分析数据

#### `/incidents` — 所有跑过的事故
按时间倒序，点进去看分析、相似历史事故、引用了哪些 KB 片段。

#### `/incidents/[id]` 详情页能看到什么
- **9 段分析**（最新版本展开）
- **"AI 参考的内部文档"** — 列出 RAG 检索到并引用的 KB 片段（带相似度 %）
- **"相似历史故障"** — 用 pgvector / pg_trgm 找的过去类似事故（带相似度 %）
- **历史分析版本** — 折叠面板里能看到同一事故的多个分析（不同 prompt / 语言）
- **重新运行按钮** — 换个 prompt 再跑一次
- **评估按钮** — 让 LLM judge 打分

#### `/evals` — 评估 dashboard
- **成本 & 用量** — 总花费 / 单次平均 / 总 token / 平均延迟
- **按 prompt 版本平均分** — v1 vs v2 哪个好（按维度拆解）
- **按输出语言平均分** — en vs zh（哪个 dim 下降最多）
- **单次评估列表** — 每行点开看 judge 给每维度的评分理由

#### `/kb` — 知识库管理
- 已灌的 doc 列表 + kind 标签
- 总数：文档数 / chunk 数 / 已 embedded 的 chunk 数

---

## 3. 跑批量 evaluation（衡量 prompt 是不是真的变好）

```bash
npm run evals:run
```

会跑 **5 场景 × 3 prompt 版本 × 2 输出语言 × 3 次重复 = 90 次评估**。先试跑可以设 `EVAL_REPEATS=1`，只跑 30 次。

输出形如：

```
=== Summary: overall by (version, language) ===
scenario                            v1·en  v1·zh  v2·en  v2·zh
db-connection-pool-exhausted          4.8    4.6    4.6    4.6
bad-deploy-memory-leak                5.0    —     4.4    —
upstream-dependency-timeout           4.8    4.8    4.8    4.2
dns-misconfiguration                  4.4    4.2    4.2    4.2
cache-stampede                        4.4    4.8    4.6    4.4
AVERAGE                              4.68   4.60   4.52   4.35

=== Marginal averages ===
v1 overall: 4.64
v2 overall: 4.44
```

跑完后到 `/evals` 看可视化。每次改了 `src/lib/prompts.ts` 都建议跑一次。

---

## 4. 部署到内部 / Vercel

### Vercel 部署（推荐 — 5 分钟）

```bash
# 装 Vercel CLI（一次性）
npm i -g vercel@latest

# 在项目目录里
vercel link          # 关联或新建项目
vercel env add DEEPSEEK_API_KEY production
vercel env add NEXT_PUBLIC_SUPABASE_URL production
vercel env add NEXT_PUBLIC_SUPABASE_ANON_KEY production
vercel env add SUPABASE_SERVICE_ROLE_KEY production
# 可选：
vercel env add OPENAI_API_KEY production

vercel --prod
```

之后 push 到 main 自动部署（GitHub Actions CI 会先跑 tsc + lint + build）。

### 公司内网部署

任何能跑 Node 22+ 的地方都行：

```bash
npm run build
NODE_ENV=production npm start   # 默认 :3000
```

只要环境变量配齐就跑。Postgres 不一定要 Supabase —— 任何带 `pgvector` 和 `pg_trgm` 扩展的 Postgres 都行（aws RDS、Cloud SQL、自建都可以），改 connection string 就行。

### Health check
```
GET /api/livez
→ 200：进程存活，不访问外部依赖

GET /api/healthz
→ 200/503：公开响应只包含 status、version、timestamp

GET /api/healthz
Authorization: Bearer <HEALTHCHECK_TOKEN>
→ 包含每个依赖的详细状态和能力配置
```

接 BetterStack / Pingdom / Vercel Monitor 一键配监控。

---

## 5. 命令速查表

| 命令 | 干嘛 |
|---|---|
| `npm run dev` | 启动本地开发（http://localhost:3000） |
| `npm run build && npm start` | 生产构建 + 跑 |
| `npm run lint` | ESLint |
| `npx tsc --noEmit` | 类型检查 |
| `npm run seed:scenarios` | 灌 5 个示例 SRE 场景到 DB |
| `npm run kb:ingest` | 灌默认 `./sample-kb/` 的 markdown 到知识库 |
| `npm run kb:ingest -- ./your-dir` | 灌指定目录 |
| `npm run kb:ingest -- ./d --kind=runbook` | 强制 kind |
| `npm run evals:run` | 跑 90 次 cross-lingual eval batch（`EVAL_REPEATS=1` 时 30 次） |
| `npm run backfill:similar` | 给已有但缺 signature / embedding 的事故补字段 |

---

## 6a. MCP server 安全设置（公网部署必看）

本地开发默认无需认证。Vercel production 和 preview 在没有 `MCP_AUTH_TOKEN` 时会拒绝 MCP / webhook 请求，除非部署者明确设置 `ALLOW_PUBLIC_MACHINE_API=true`。公网部署应配置 token；设置 token 后，每个 MCP 请求都需要对应的 Bearer header：

```bash
# 生成一个随机 token
openssl rand -hex 32   # 比如 a1b2c3...

# 加到 Vercel
vercel env add MCP_AUTH_TOKEN production
# 粘 token，回车

vercel --prod   # redeploy
```

客户端连接受保护的部署时带 header（token 应由部署者通过可信渠道提供）：

```bash
claude mcp add --transport http ai-reliability \
  --header "Authorization: Bearer a1b2c3..." \
  https://你的部署/api/mcp
```

**其他默认防御**：
- **50 req/min/IP rate limit**（in-memory，cold-start 重置）
- **每次 tool call 记 audit log** 到 `mcp_tool_calls` 表：tool / ok / 延迟 / 不可逆客户端摘要 / 输入预览（前 200 字符）/ 响应字节数。**不存原始 IP、完整输入或输出**。
- 想看用量：`select tool_name, count(*), avg(latency_ms)::int from mcp_tool_calls where created_at > now() - interval '1 day' group by 1 order by 2 desc;`

---

## 6. 数据隐私 & 安全

| 谁能看到什么 |  |
|---|---|
| **LLM provider（默认 DeepSeek，取决于 `ANALYSIS_MODEL`）** | 看到你贴的事故内容 + KB 检索到的片段。**不要贴 PII / 客户数据 / 密钥**。 |
| **你的 Supabase 数据库** | 全部数据，包括 raw_context、embedding。schema 会启用 RLS 并撤销 `public`、`anon`、`authenticated` 角色的表访问；服务端 `service_role` 客户端绕过 RLS。当前服务端数据访问不是按用户隔离的，多租户上线前需要增加身份验证和租户级授权。 |
| **Vercel logs** | 看到 API 请求路径 + status code，**不看到 body**。 |

**生产部署 checklist**：
- [ ] OPENAI_API_KEY 设了 hard spend limit（OpenAI dashboard）
- [ ] DEEPSEEK_API_KEY 设了 hard spend limit
- [ ] Supabase service_role 永远不在浏览器代码里出现
- [ ] `/api/analyze` 的 rate limiter（5 req/min）够不够 —— 内部用建议改成 Redis-backed
- [ ] 内部敏感 doc 灌进 KB 前先脱敏

---

## 7. 常见问题

**Q: 我贴了 alert JSON 但点 "解析告警" 没反应？**
A: 看 textarea 下方有没有 "未识别的告警格式"。如果不是 Datadog / PagerDuty / Sentry 这 3 家的标准 webhook 形状，会落到 raw 模式 —— 直接点分析也行。要支持新 provider，加一个 parser 到 [src/lib/alertParsers.ts](src/lib/alertParsers.ts)。

**Q: 我看 "AI 参考的内部文档" 是空的？**
A: 三种可能：(1) 知识库还没灌 doc — 跑 `npm run kb:ingest`；(2) 没有 OPENAI_API_KEY 且 trigram 没找到匹配 — 调低 `src/lib/kb.ts` 的 `trigramThreshold` 或换个查询词；(3) 老的事故是改这功能之前创建的 — 新跑一次就有了。

**Q: AI 输出英文 / 中文混杂？**
A: 命令 / SQL / kubectl 故意保持英文（不然 copy-paste 会坏）。Narrative 部分跟选的输出语言走。这是设计，不是 bug。

**Q: prompt v2 怎么反而比 v1 分低？**
A: 差距在噪声范围内。每组重复 3 次后，v1 是 4.62 ± 0.33，v2 是 4.48 ± 0.24，差 0.13，小于合并标准差 0.29。v2 在每次评估里都最低，所以不用它做默认，但不能说它明显更差。见 [prompt 评估结果](./docs/prompt-evaluation.md)。

**Q: 想给某段分析加自定义 metadata（比如 ticket ID）？**
A: 给 `incidents` 表加一列（用 `alter table` 或 MCP 的 `apply_migration`），更新 `src/lib/db.ts` 的 `IncidentRow` 类型，在 save 时存进去，详情页读出来。完整步骤在 [CLAUDE.md](CLAUDE.md) → "Add a new DB column"。

---

## 8. 想深入

- **架构 / 文件位置** → [CLAUDE.md](CLAUDE.md)
- **评估方法论** → [EVALUATION.md](EVALUATION.md)
