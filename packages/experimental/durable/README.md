---
description: "Queue tool-free DSH generation in PostgreSQL and recover the result after a worker restarts."
kind: "package-reference"
---

# @deepseek-ai/dsh-durable

English | [中文](README.zh.md)

## Summary

Submit a recap prompt, receive its Run ID after PostgreSQL accepts it, and observe the result while shared DSH workers start and stop independently. Each worker executes one generation at a time. Subscribe to provisional text and durable results through SSE, or look up a previous submission by repeating its request key and exact prompt.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Use this package

Both roles use the same PostgreSQL database and schema. Use a database role that can create the package tables on first launch. Mount the plugin in a DSH profile with `agent-loop` and `session-checkpoint-policy` for workers. The [source overlay](tests/recap.overlay.yml) runs the API or worker on the `sdk-minimal` profile with host execution plugins disabled.

```sh
DSH_DURABLE_ROLE=api node --import tsx/esm apps/cli/src/bin.ts --profile sdk-minimal --patch packages/experimental/durable/tests/recap.overlay.yml
DSH_DURABLE_ROLE=worker node --import tsx/esm apps/cli/src/bin.ts --profile sdk-minimal --patch packages/experimental/durable/tests/recap.overlay.yml
```

The overlay reads `DSH_DURABLE_DATABASE_URL`, `DSH_DURABLE_PORT` and `DSH_DURABLE_PRINCIPALS` from the environment. For the API, supply a JSON map from account names to unique SHA-256 hashes of bearer tokens. The API binds loopback. Every Run route, including SSE, derives its account from the bearer token. Configure provider credentials on workers through the selected DSH model adapter.

| Setting | Default | Meaning |
| --- | --- | --- |
| `databaseUrl` | required | PostgreSQL connection string |
| `role` | required | `api` or `worker` |
| `port` | `8788` | API loopback port, or `0` for a port assigned by the OS |
| `principals` | required on API | Account IDs and SHA-256 hashes |
| `provider` / `model` | `deepseek-official` / `deepseek-flash` | Worker model route |
| `maxAttempts` | `3` | Attempt limit for interrupted generation |
| `pollMs` | `100` | Poll interval in milliseconds for work, cancellation, and SSE |
| `statementTimeoutMs` | `30000` | PostgreSQL query and connection deadline in milliseconds |

`POST /v1/runs` accepts `workspace`, `session`, `key`, and `prompt`. An identical submission returns the existing Run. A reused key with different input returns HTTP 409. Use `GET /v1/runs/receipt` with `workspace`, `session`, and `key` as query parameters to recover a receipt without the original prompt. Receipts include the input SHA-256 digest. Use `GET /v1/runs/{id}` to read status and `POST /v1/runs/{id}/cancel` to record cancellation. `GET /v1/runs/{id}/events` sends attempt changes, provisional text, committed assistant and Turn events, and the final Run state. Reconnect with `Last-Event-ID` from the last durable SSE frame. Provisional text carries an attempt number and replaces the preceding draft for that attempt.

Run the multi-process check against a disposable database with `DSH_DURABLE_TEST_DATABASE_URL=… node packages/experimental/durable/tests/acceptance.mjs`. It creates and removes its own schema and drives the DSH profile against a scripted model.

The TonoAgent worker reads `/v1/models` when `TONO_AGENT_MODEL_GATEWAY_URL` is set. It uses the credential named by `TONO_AGENT_MODEL_GATEWAY_KEY_ENV` (default `DEEPSEEK_API_KEY`). It sends OpenAI-only models through pi-ai and keeps the worker provider for models that support Anthropic Messages. If the gateway lists `gemini-4-hydrogen` without a protocol, the worker uses Chat Completions with a 1,048,576-token context window, up to 65,536 output tokens and the `low`, `high` and `max` reasoning levels. Explicit protocols take precedence.

### Compare the file workload

The [comparison driver](tests/benchmark/load.py) runs 10 or 100 synthetic reconciliation tasks through one pooled worker and one `sandbox-code` CubeSandbox per account. It uses the original Pi comparison seeds and verifies the JSON totals, CSV rows and account isolation. Run it on the benchmark host with the benchmark-only profile and an isolated PostgreSQL container. The file tools act only in the assigned guest. These tasks have one execution attempt because tool writes may already have occurred when an attempt is interrupted.

Use `--indexed-reconciliation` to add guidance for one index build per file and verification in the same Python invocation. Use `--reconciliation-tool` to give the model one tool that reads both headers, reconciles the data in the sandbox, and verifies the two artifacts. Both modes keep the workload seed, task prompt, model, sandbox template, and validators; the structured mode changes the tool surface. Use `--capture-slow-commands` or `--capture-all-bash-commands` with synthetic inputs to record commands and the guest’s wall, user, and system times.

## Understand the implementation

The queue serializes unfinished Runs within an account, workspace and logical Session. When several slots are free, a worker reads the eligible Session heads once and claims them concurrently. A PostgreSQL advisory lock belongs to each Run’s worker connection. The worker checks active cancellations in one query per poll and routes live assistant frames by Agent. That same connection persists the DSH attempt Session and settles the Run. The replacement worker reads the prior attempt before it starts a new one. A committed completed Turn supplies the result, while an interrupted attempt can be replaced by a new independent Session. API transport errors leave the original request key available for lookup.

## Model Experience

### Recap prompts

#### What the model sees

Each attempt receives the submitted `prompt` and the configured profile persona. The worker restricts the tool set to empty.

#### Token effect

Input tokens follow the submitted prompt and profile persona. An interrupted attempt can consume tokens again when the Run retries.

#### KV Cache effect

Every attempt starts with independent conversation state. Identical retries reuse the same input prefix when the active adapter and provider preserve it.

## Known Limitations and Deferred Work

- **Turn recovery** covers tool-free generation. The worker uses separate attempt Sessions and only resumes delivery of a completed Turn. Arbitrary tools, continuation within a Turn, and sandbox-backed artifacts require additional execution policies.
- **Deployment** requires one stable PostgreSQL schema and connection-level advisory locks. A transaction-pooling proxy cannot preserve those locks. Workspace and Session names identify queues under the authenticated account. They carry no file access or cross-Session history.

### Dev Note

The recovery check uses a held PostgreSQL statement to distinguish a recovered Run from an original settlement that committed after the worker exited.
