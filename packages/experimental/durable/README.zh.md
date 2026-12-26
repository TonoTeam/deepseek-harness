---
description: "将无需工具的 DSH 生成请求写入 PostgreSQL，并在 Worker 重启后恢复结果。"
kind: "package-reference"
---

# @deepseek-ai/dsh-durable

[English](README.md) | 中文

## 概述

提交纪要提示词后，PostgreSQL 接单并返回 Run ID，共享 DSH Worker 可以独立启动和停止。每个 Worker 同时执行一次生成。可以通过 SSE 订阅临时文本和持久化结果，或用原请求键和完整提示词找回提交。

## 目录

- [使用此包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用此包

两种角色使用同一个 PostgreSQL 数据库和 schema。数据库账号需要能在首次启动时创建表。Worker 通过 DSH profile 挂载 `agent-loop` 和 `session-checkpoint-policy`。[源码覆盖配置](tests/recap.overlay.yml) 使用 `sdk-minimal` profile 启动 API 或 Worker，并关闭宿主执行插件。

```sh
DSH_DURABLE_ROLE=api node --import tsx/esm apps/cli/src/bin.ts --profile sdk-minimal --patch packages/experimental/durable/tests/recap.overlay.yml
DSH_DURABLE_ROLE=worker node --import tsx/esm apps/cli/src/bin.ts --profile sdk-minimal --patch packages/experimental/durable/tests/recap.overlay.yml
```

覆盖配置读取环境变量 `DSH_DURABLE_DATABASE_URL`、`DSH_DURABLE_PORT` 和 `DSH_DURABLE_PRINCIPALS`。API 所需的 `principals` 是从账号名到唯一 Bearer Token SHA-256 哈希的 JSON 映射。API 监听回环地址，包括 SSE 在内的全部 Run 路由都根据 Bearer Token 确定账号。Worker 的模型凭据由所选 DSH 模型适配器配置。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `databaseUrl` | 必填 | PostgreSQL 连接字符串 |
| `role` | 必填 | `api` 或 `worker` |
| `port` | `8788` | API 回环端口，`0` 由操作系统分配 |
| `principals` | API 必填 | 账号名与 SHA-256 哈希 |
| `provider` / `model` | `deepseek-official` / `deepseek-flash` | Worker 模型路由 |
| `maxAttempts` | `3` | 中断生成的尝试次数上限 |
| `pollMs` | `100` | 调度、取消和 SSE 的轮询间隔，单位为毫秒 |
| `statementTimeoutMs` | `30000` | PostgreSQL 查询和连接时限，单位为毫秒 |

`POST /v1/runs` 接收 `workspace`、`session`、`key` 和 `prompt`。完全相同的请求返回已有 Run。同一个请求键带不同输入时返回 HTTP 409。用 `GET /v1/runs/receipt` 查询时传入 `workspace`、`session` 和 `key` 即可找回回执。回执包含输入的 SHA-256 摘要。用 `GET /v1/runs/{id}` 读取状态，用 `POST /v1/runs/{id}/cancel` 记录取消。`GET /v1/runs/{id}/events` 发送尝试变更、临时文本、已提交的助手消息和 Turn 事件，以及最终状态。使用上一条持久事件的 `Last-Event-ID` 重连。临时文本带尝试编号，并覆盖该次尝试此前的草稿。

用 `DSH_DURABLE_TEST_DATABASE_URL=… node packages/experimental/durable/tests/acceptance.mjs` 在测试数据库中运行多进程验收。测试会创建并删除自己的 schema，通过 DSH profile 连接脚本模型。

配置 `TONO_AGENT_MODEL_GATEWAY_URL` 后，TonoAgent Worker 读取 `/v1/models`。凭据取自 `TONO_AGENT_MODEL_GATEWAY_KEY_ENV` 指定的环境变量，默认为 `DEEPSEEK_API_KEY`。仅支持 OpenAI 协议的模型通过 pi-ai 调用，支持 Anthropic Messages 的模型沿用 Worker 的提供方。若网关列出了 `gemini-4-hydrogen` 却未声明协议，Worker 使用 Chat Completions，上下文窗口为 1,048,576 个 token，最多输出 65,536 个 token，支持 `low`、`high` 和 `max` 三档推理强度。网关明确声明的协议优先。

### 对照文件任务压测

[对照脚本](tests/benchmark/load.py) 通过一个共享 Worker 和每账号一个 `sandbox-code` CubeSandbox，执行 10 或 100 个合成对账任务。脚本沿用 Pi 压测种子，并验证 JSON 汇总、CSV 行内容和账号隔离。在压测主机用独立 PostgreSQL 容器和压测 profile 运行。文件工具仅在分配给该账号的沙箱中执行。工具可能在中断前已写入文件，因此这些任务只执行一次。

使用 `--indexed-reconciliation` 给模型增加对账指令。每个文件只建一次索引，并在同一次 Python 执行中回读校验。`--reconciliation-tool` 给模型提供一个在沙箱中读表头、对账并验证两份产物的工具。两种模式均沿用对照组的数据种子、任务提示词、模型、沙箱模板和校验规则，其中结构化模式使用专用工具。对合成输入使用 `--capture-slow-commands` 或 `--capture-all-bash-commands`，可记录命令及其沙箱墙钟、用户态和内核态耗时。

<a id="understand-the-implementation"></a>
## 了解实现

同一账号、Workspace 和逻辑 Session 的未完成 Run 依次执行。Worker 有多个空闲槽位时，一次读取各 Session 的队首 Run，再并行认领。PostgreSQL advisory lock 归本次 Run 的 Worker 数据库连接所有。Worker 每轮合并查询执行中任务的取消状态，并按 Agent 转发流式内容。该连接同时写入 DSH attempt Session 和 Run 结算。替补 Worker 在创建新 attempt 前会读取上次记录。已提交的完整 Turn 提供最终结果，中断的生成可以在独立 Session 中重试。API 回执丢失时，可用原请求键找回 Run。

<a id="model-experience"></a>
## 模型体验

### 纪要提示词

#### 模型可见内容

每次尝试读取提交的 `prompt` 和 profile 配置的人设。Worker 将可用工具限制为空。

#### Token 影响

输入 token 由提交的提示词和 profile 人设决定。生成中断后重试可能再次消耗 token。

#### KV Cache 影响

每次尝试从独立会话状态开始。相同重试使用相同的输入前缀，能否复用取决于适配器和模型提供方。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延后工作

- **Turn 恢复**覆盖无需工具的生成。Worker 为每次尝试使用独立 Session，并可找回完整 Turn 的交付结果。任意工具、Turn 内续跑、沙箱产物需要额外的执行策略。
- **部署**需要稳定的 PostgreSQL schema 和连接级 advisory lock。事务级连接池代理无法保持这些锁。Workspace 和 Session 名称用于认证账号下的排队标识，目前无文件权限或跨 Session 历史。

<a id="dev-note"></a>
### 开发备注

恢复验收通过阻塞 PostgreSQL 语句，区分新 Worker 恢复的 Run 和旧 Worker 退出后才提交的结算。
