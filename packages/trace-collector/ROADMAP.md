# Roadmap — @anthropic/trace-collector

分三步走。每步都产出可独立验收的东西，允许随时叫停。

---

## Step 1 — 最小闭环（半天）

**目标：** 启动 collector + viewer，能看到每一轮 LLM 调用的输入输出。

### 交付物

- [x] Package 骨架（本目录）
- [ ] `src/types.ts` —— 与 trace-viewer 前端对齐的数据类型
- [ ] `src/storage.ts` —— 文件系统读写（detail + index + blobs）
- [ ] `src/collector.ts` —— trace 生命周期管理 + step 聚合
- [ ] `src/api.ts` —— `/health` `/traces` `/traces/:id` endpoints
- [ ] `src/index.ts` —— Hono server 入口（端口 18790）
- [ ] cc-best 侧 `src/instrumentation/collectors.ts` —— 埋点聚合点
- [ ] cc-best 侧 `src/services/api/claude.ts` 埋 `llm_input` / `llm_output`
- [ ] Feature flag `FEATURE_TRACE_COLLECTOR` 注册
- [ ] viewer Gateway URL 配置 `http://127.0.0.1:18790` 跑通

### 验收标准

在 cc-best 里问一个问题（比如 "list files"），在 viewer 里能看到：
- Trace 列表出现一条新 trace
- 点进去能看到 Round 1 的 system prompt 大小、history 长度、model、usage
- 能看到 assistant 回复文本

### 不做

- 工具调用可视化（Step 2）
- System prompt 分类（Step 3）
- 错误捕获细节

---

## Step 2 — 工具 + Agent 生命周期（半天）

**目标：** Pipeline View 完整，每个工具调用的参数、结果、耗时、成败都看得到。

### 交付物

- [ ] cc-best 侧 `toolHooks.ts` 埋 `before_tool_call` / `after_tool_call`
- [ ] cc-best 侧 `QueryEngine.ts` 埋 `agent_end`
- [ ] collector 的 tool result 大字段 → blobs/
- [ ] collector 的 redact 层（API key / token 过滤）
- [ ] Step 1 里未处理的 error 事件补齐

### 验收标准

- 在 viewer 里看一条复杂 trace，能看到每轮里调用了哪些工具、各自耗时
- 失败的工具有红色标记和错误信息
- Pipeline View 的折叠/展开、耗时排序都能正常工作

### 不做

- system prompt 结构化
- 缓存分析的成本估算

---

## Step 3 — 系统 prompt 结构化 + 诊断（半天）

**目标：** 解析 cc-best 的 system prompt，按 category 可视化占比；自动诊断规则上线。

### 交付物

- [ ] cc-best 的 system prompt 切分器 —— 识别 Tooling / Safety / Skills / Messaging / Workspace / Memory / System 段落
- [ ] `llm_input` step 里填 `promptSections[]`
- [ ] History message 摘要：`historyMessageSummaries[]`
- [ ] Cache hit 分析（基于 usage 里的 cacheRead/cacheWrite）
- [ ] 诊断规则（复用 trace-viewer 的 7 条）：prompt 过大、cache 命中率、工具失败等

### 验收标准

- Viewer 里能看到系统 prompt 的分类占比条
- 每一轮 history 的增长可视化
- Cache hit ratio 随 round 递增
- 诊断面板出现 warning / error 标记

### 停止标准

做完 Step 3 就够学习用了。再往上（成本估算、session 回放、差异对比）按需再开。

---

## 里程碑与时间

| 里程碑 | 预计 | 真实（事后填） |
|--------|------|---------------|
| M0: 项目骨架 + 文档 | 今天 | 2026-04-14 |
| M1: Step 1 跑通 | +0.5d | |
| M2: Step 2 完成 | +0.5d | |
| M3: Step 3 完成 | +0.5d | |

---

## 依赖 & 风险

| 风险 | 影响 | 缓解 |
|------|------|------|
| cc-best 升级 upstream 改动埋点文件 | 合并冲突 | 埋点集中到 `src/instrumentation/collectors.ts`，其他文件只 `emit()` 一行 |
| 流式响应的 usage 字段在不同 provider 不一致 | 数据丢失 | 每个 provider 的 adapter 里单独处理 |
| 工具结果大对象拖慢写盘 | 运行时卡顿 | Blob 异步写，Step 聚合层不阻塞 |
| 隐私泄漏（trace 里有密钥） | 严重 | `redact()` + `.gitignore` 建议 + 默认本地回环 |

---

## 超出范围（未来再考虑）

- 导出 trace 为可分享的单文件 `.trace` 格式
- cc-haha 埋点（Step 2 完成后，复用 collector，只埋点到 cc-haha）
- OTEL bridge（复用 cc-best 已有 OpenTelemetry 基础设施的另一条数据源）
- 多 session 对比视图
- Skill / MCP 调用链的独立可视化
