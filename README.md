# CEP — Context Engineering Platform

**English** | [中文](README.zh-CN.md)

A platform layer that supplies correct context to AI agents. It turns the chain *context definition → scene resolution → capability supply → assembly → injection → audit trail* into declarative configuration plus a runtime service, so an agent gets the right tools with the right metric definitions — and every step stays traceable.

[![CI](https://github.com/zxsimple/cep/actions/workflows/ci.yml/badge.svg)](https://github.com/zxsimple/cep/actions/workflows/ci.yml)

**Keywords**: Agent Context Platform · AI Context Platform · Context Infra · Context Engineering Platform · 上下文工程 · 智能体上下文 · 上下文基础设施

---

## Why this exists

Teams building agents keep hitting the same problems:

| Problem | Consequence |
| --- | --- |
| Metric definitions scattered across prompts | The same metric yields different numbers in different agents; nothing reconciles |
| Business knowledge pre-stuffed into context | Context bloat, runaway cost, the model gets pulled off course by irrelevant material |
| Tools handed out without constraints | The agent queries with an uncertain version; results are not reproducible |
| No provenance | When audit asks "which definition version produced this number", nobody can answer |

CEP's answer is to lift *which tools get handed out, carrying which constraints* out of the prompt and into configuration that can be reviewed, versioned, and replayed.

## Three core positions

**1. Supply capability, do not prefetch data.** The engine only says *which tools exist and what constraint each carries*. Business data is retrieved by the agent, on demand, and every result carries its own source URI. Preloading business knowledge means deciding *what to look up* on the agent's behalf — and choosing tools is precisely the judgment the main model should be making.

**2. Definitions are scene-level constants, not per-turn derivations.** A metric's definition version is pinned inside the scene. It does not depend on whether this turn's task text happens to mention the metric name. Otherwise a follow-up like "what about the improvement plan?" loses the version and pulls back two incompatible definitions.

**3. The runtime does not require CEP to be online.** A Spec is compiled into a Profile and shipped down; the runtime holds it and executes locally. With CEP stopped, the runtime still works from the cached Profile — that is the real payoff of decoupling, and it is verifiable.

## Quick start

```bash
git clone https://github.com/zxsimple/cep.git
cd cep

# server dependencies
cd service && python -m venv .venv && ./.venv/bin/pip install -e ".[dev]" && cd ..

# start the service
make api        # http://127.0.0.1:8010

# in another terminal, run the full-chain demo
make cepctl CEPCTL_ARGS="demo"
```

When it works you will see: the scene resolved deterministically (`resolved_by=intent_rules`), three read-only tools shipped with metric constraints, a turn section containing only `task_context`, and one replayable Manifest written per assembly.

## Build your own agent

```bash
cd examples/minimal-agent && node agent.mjs
```

A zero-dependency single file, five steps end to end: fetch the Profile → compose the system prompt → spawn the MCP subprocess → call a tool and get evidence carrying `source_uri` → write the local ledger. It **does not call an LLM** — it proves the wiring works, not that a model answers well.

Full methodology: [DEVELOPER_GUIDE.md](DEVELOPER_GUIDE.md). Architecture and module responsibilities: [ARCHITECTURE.md](ARCHITECTURE.md).

## Verification

```bash
make validate        # config validation        14 passed, 0 failed
make test            # server                   268 passed
make eval            # baseline eval gate       3 passed, gate green
make openapi-check   # contract drift           contract consistent
make cli-test        # CLI channel              13 passed
make mcp-test        # MCP channel              16 passed
make client-verify   # TS client                31 passed (incl. tsc + drift check)
make runtime-test    # DSH runtime              113 passed
make claude-test     # Claude runtime            38 passed
```

`make runtime-check` (assembly assertion) and `make runtime-smoke` (real-kernel handshake) require the DSH desktop application to be installed locally; CI skips them.

## Stack

| Layer | Choice |
| --- | --- |
| Server | Python 3.12 · FastAPI 0.165 · pydantic 2.14 |
| Client | TypeScript 5.9 (zero runtime dependencies, types generated from OpenAPI) |
| Runtime | DSH 0.2.3-alpha.2 · Claude Agent SDK 0.3.337 |
| Channels | cepctl CLI · MCP server (zero dependencies) · DSH Skill |
| Storage | **No database, no middleware**: configuration as code (YAML/JSON), ledgers are append-only JSONL |

## Layout

| Path | Responsibility |
| --- | --- |
| [service/](service/) | Python server: Spec validation, scene resolution, semantic routing, context assembly, Providers, Manifest ledger, Profile compiler, HTTP API |
| [client/](client/) | TypeScript client; its contract is generated from OpenAPI |
| [runtime/](runtime/) | Agent Runtime for the DSH host: wires tools per the Profile's `channel` (mcp / skill / cli / http) |
| [runtime-claude/](runtime-claude/) | Second Runtime on Claude Agent SDK, consuming the same Profile contract |
| [cli/](cli/) | `cepctl`: six subcommands plus a one-shot demo |
| [mcp-server/](mcp-server/) | MCP server: JSON-RPC over stdio, exposing three read-only tools |
| [skills/](skills/) | DSH Skill for timeliness analysis |
| [config/](config/) | Configuration as code: Specs, Providers, tool catalog, measure catalog, intent rules, eval suite |
| [examples/](examples/) | Runnable skeletons |
| [DEVELOPER_GUIDE.md](DEVELOPER_GUIDE.md) | Step-by-step guide to building an agent on CEP |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Architecture and module responsibilities in detail |

## Boundaries

This repository is a **proof-of-concept** MVP, not a production-ready platform. Three boundaries must be stated plainly:

- **Providers are not connected to real systems.** The three platform Providers read desensitized snapshots under `config/fixtures/`. The shape of the chain is right; the authenticity of the data is unproven.
- **Identity is self-reported via request header.** `X-CEP-Principal` is filled in by the caller; there is no subject authentication. The `principal_ref` in the ledger can be forged.
- **No evidence of cross-host semantic equivalence.** The two runtimes prove that *one Profile can be consumed by two very different hosts*, not that *both hosts produce the same answer*.

What it proves is that the chain and the contract hold. Getting to production still requires real Provider integration, real IAM, and scale/performance validation.

## License

MIT — see [LICENSE](LICENSE).
