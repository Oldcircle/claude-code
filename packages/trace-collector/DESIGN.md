# Design — @anthropic/trace-collector

## 事件模型

沿用 trace-viewer 的 6 个事件，语义在 Claude Code 场景下的映射如下：

| 事件 | cc-best 中的触发位置（候选） | 备注 |
|------|---------------------------|------|
| `before_prompt_build` | `src/context.ts` 系统 prompt 构造入口 | 可选，用于标记 prompt 组装耗时 |
| `llm_input` | `src/services/api/claude.ts`  请求发出前 | 记录 provider、model、system、messages、tools |
| `llm_output` | `src/services/api/claude.ts`  流式响应完成后 | 记录 assistant 文本 + usage（含 cache 字段） |
| `before_tool_call` | `src/services/tools/toolHooks.ts` | 已有 hook 点，加一行 emit |
| `after_tool_call` | `src/services/tools/toolHooks.ts` | 同上，带 durationMs / success / error |
| `agent_end` | `src/QueryEngine.ts` 一轮对话结束 | 记录消息总数、最终回复摘要 |

## 关键埋点清单

> 埋点代码统一放到 `src/instrumentation/collectors.ts`（cc-best 内，新建），其他位置只 `import { emit } from '../instrumentation/collectors'` 调用一次。

### 1. LLM 请求/响应

**文件：** `src/services/api/claude.ts`

在请求 params 构造完毕、调用 SDK streaming 前：

```ts
emit("llm_input", {
  provider: params.provider,
  model: params.model,
  systemPrompt: serializeSystem(params.system),
  messages: params.messages,           // 会被截断存 blob
  tools: params.tools,                  // 工具定义
  historyMessagesCount: params.messages.length,
})
```

在 stream 结束、拿到 usage 后：

```ts
emit("llm_output", {
  provider: params.provider,
  model: params.model,
  assistantTexts: extractTexts(finalMessage),
  usage: {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
    total: usage.input_tokens + usage.output_tokens,
  },
  durationMs: Date.now() - startedAt,
})
```

### 2. 工具调用

**文件：** `src/services/tools/toolHooks.ts`（已存在的 hook 容器）

```ts
// toolHooks 现有结构里加：
onBeforeCall: (tool, params) => emit("before_tool_call", { toolName: tool.name, params, toolCallId })
onAfterCall:  (tool, result, durationMs) => emit("after_tool_call", { toolCallId, resultPreview, success, error, durationMs })
```

cc-best 的 toolHooks 已经是集中式 hook，改动最小。

### 3. Agent 结束

**文件：** `src/QueryEngine.ts`（管理对话生命周期）

在一轮 run 结束（不论成功/失败/中断）：

```ts
emit("agent_end", {
  success: !aborted && !error,
  error: error?.message,
  messagesCount: messages.length,
  durationMs: Date.now() - runStartedAt,
})
```

## 数据流 + 生命周期

```
用户输入 ──► emit("prompt")          ┐
                                      │
         循环：                        │  ← 一次 agent run
           emit("llm_input")          │    聚合成一条 trace
           emit("llm_output")         │
           emit("before_tool_call")*  │
           emit("after_tool_call")*   │
                                      │
run 结束 ──► emit("agent_end")        ┘
                 │
                 ▼
         collector.finalize(trace)
                 │
                 ▼
     写 ~/.claudecode/traces/detail/
     追加 ~/.claudecode/traces/index/<date>.jsonl
```

**Trace ID 生成：** `tr_${Date.now()}_${randomHex(8)}`

**Round 合并：** 一个 `llm_input` + 对应 `llm_output` + 它触发的所有 `tool_call` 组成一个 round。前端 Pipeline View 按 round 分组展示。

## 存储布局

复用 trace-viewer 的目录约定，只是 root 改成 `~/.claudecode/`：

```
~/.claudecode/traces/
├── detail/
│   └── tr_1773480030970_159b091c.json    # 完整 trace（所有 steps）
├── index/
│   └── 2026-04-14.jsonl                  # 当日 summary，一行一条，快速列表用
└── blobs/                                 # 大字段（system prompt、message 内容）
    └── <sha256>.txt                      # 引用形式存储，避免重复
```

**为什么用 blob 存大字段：**
- System prompt 经常重复（~20KB），直接内嵌会让 trace 文件膨胀
- 工具结果可能很大（文件内容、日志输出）
- Blob 用内容哈希做 key，天然去重
- Step 里只存 `contentRef: "sha256:..."`，前端按需拉取

## HTTP API

Hono server，默认端口 `18790`（避开 OpenClaw 的 18789）：

| 路径 | 方法 | 描述 |
|------|------|------|
| `/health` | GET | `{ ok, schemaVersion, activeTraces }` |
| `/traces` | GET | 列表，支持 `date` / `sessionKey` / `status` / `q` / `limit` / `cursor` 参数 |
| `/traces/:id` | GET | 完整 trace 详情（含所有 steps） |
| `/blobs/:sha` | GET | 按需拉取大字段内容 |

认证：**本地回环** 默认无鉴权，可选 `TRACE_COLLECTOR_TOKEN` 环境变量开启 Bearer token。

## 隐私与安全

- **默认只监听 `127.0.0.1`**，外部无法访问
- 工具结果可能含敏感文件内容 → 写入前过一层 `redact()`（匹配 API key、token 等模式）
- `.env` / `.claude/credentials` 路径的 FileRead 结果直接丢弃不入库
- `~/.claudecode/traces/` 加入 `.gitignore` 建议文案

## 与 cc-best Feature Flag 集成

```ts
// src/tools.ts 或 src/bootstrap 某处
import { feature } from 'bun:bundle'

if (feature('TRACE_COLLECTOR')) {
  // 挂载 collector
  await import('./instrumentation/collectors').then(m => m.mount())
}
```

环境变量 `FEATURE_TRACE_COLLECTOR=1` 开启，关闭时零开销。

## 非目标

- ❌ 生产级监控（不做 SLO、告警、长期留存）
- ❌ 多机聚合（单机本地使用）
- ❌ 与 OpenClaw 互通（两套数据模型独立）
- ❌ 实时推送（前端轮询列表接口即可，不搞 WebSocket）
