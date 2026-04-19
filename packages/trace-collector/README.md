# @anthropic/trace-collector

> Agentic loop 可视化采集器 — 为 cc-best（及后续 cc-haha）生成 [Oldcircle/trace-viewer](https://github.com/Oldcircle/trace-viewer) 前端可直接消费的 trace 数据。

## 这是什么

一个本地运行的采集 + REST API 服务。通过在 Claude Code 关键路径埋点，捕获每一次 agentic 循环的完整信息：

- 每一轮 LLM 调用的输入（system prompt、history、工具定义）
- 每一轮 LLM 调用的输出（文本、token 使用、cache 命中）
- 每一次工具调用的参数、结果、耗时、错误
- 整个 run 的开始/结束、最终回复、总耗时

采集到的数据持久化到 `~/.claudecode/traces/`，暴露 HTTP API 供 trace-viewer 前端读取。

## 为什么要做

读 Claude Code 源码时，最难看清的是**运行时的真实数据流**：

- 系统 prompt 到底有多大？各部分占比多少？
- Prompt cache 在第几轮命中？命中率是多少？
- 工具调用的参数和结果是什么样子？
- Agent 循环为什么走了这么多轮？

这个工具把这些全部变成可视化时间线，是 cc-best 源码学习的**辅助显微镜**。

## 架构

```
┌──────────────────────────────────────────────┐
│ cc-best 运行时                                 │
│                                               │
│  QueryEngine  ─┐                              │
│                ├─► emit("llm_input")          │
│  query.ts      ├─► emit("llm_output")         │
│                ├─► emit("before_tool_call")   │
│  toolHooks.ts  ├─► emit("after_tool_call")    │
│                └─► emit("agent_end")          │
│                                               │
│              collector (this pkg)             │
│                 │                             │
│                 ▼                             │
│       ~/.claudecode/traces/*.json             │
└───────────────────┬───────────────────────────┘
                    │ HTTP (Hono server)
                    ▼
        ┌─────────────────────────┐
        │   trace-viewer 前端     │
        │  (React, 原样复用)      │
        └─────────────────────────┘
```

## 目录结构

```
packages/trace-collector/
├── README.md          —— 本文件，项目总览
├── DESIGN.md          —— 详细设计（事件模型、埋点位置、数据流）
├── ROADMAP.md         —— 分阶段实施计划（Step 1/2/3）
├── package.json
├── tsconfig.json
└── src/
    ├── index.ts       —— HTTP server 入口（Hono）
    ├── types.ts       —— 数据类型（与 trace-viewer 前端对齐）
    ├── collector.ts   —— 事件聚合器（round 合并、trace 生命周期）
    ├── storage.ts     —— 文件系统持久化
    └── api.ts         —— REST endpoints: /health /traces /traces/:id
```

## 快速开始（实施完成后）

```bash
# 1. 安装依赖
cd ~/OpenSource/vendor/claude-code
bun install

# 2. 启动 collector（默认端口 18790）
bun --filter @anthropic/trace-collector dev

# 3. 启动 trace-viewer 前端
cd ~/OpenSource/vendor/trace-viewer/packages/viewer
npm install
npx vite --port 5173

# 4. 在 viewer Settings 里把 Gateway URL 改成
#    http://127.0.0.1:18790

# 5. 另开终端，启动 cc-best（带 trace 开关）
cd ~/OpenSource/vendor/claude-code
TRACE_COLLECTOR=1 bun run dev
```

启动后每次 agent 运行都会出现在 viewer 的 trace 列表里。

## 与 trace-viewer 的兼容性

| 方面 | 兼容策略 |
|------|---------|
| HTTP API | 路径从 `/plugins/trace-viewer` 改为根路径 `/`，viewer 只需改 Gateway URL |
| 数据 Schema | `schemaVersion: 1`，字段结构完全一致 |
| Step 类型 | `prompt` / `llm_input` / `llm_output` / `tool_call` / `agent_end` / `error` 原样复用 |
| 特有字段 | OpenClaw 的 `activeAssets`（agentCard/contextBook/promptProfile）在 Claude Code 场景填空或映射到 CLAUDE.md |

前端**无需修改**，只是连接地址不同。后续可以给 viewer 加一个 dropdown 切换连接的 agent 类型。

## 与 cc-best 的关系

这是一个 workspace package（`packages/trace-collector`），和 `@anthropic/remote-control-server` 同级。通过 `FEATURE_TRACE_COLLECTOR` feature flag 挂载到 cc-best 的运行时。

**升级 cc-best 上游** 时，埋点代码集中在 `src/instrumentation/collectors.ts`（后续新建），冲突面最小。

## 关联文档

- [DESIGN.md](./DESIGN.md) — 事件模型、埋点位置、每个字段的来源
- [ROADMAP.md](./ROADMAP.md) — 三步实施路线，每步产出
- 上游参考：`~/OpenSource/vendor/trace-viewer/README.md`
