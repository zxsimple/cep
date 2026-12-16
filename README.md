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
cd service && python3 -m venv .venv && ./.venv/bin/pip install -e ".[dev]" && cd ..

# start the service
make api        # http://127.0.0.1:8010

# in another terminal, run the full-chain demo
make cepctl CEPCTL_ARGS="demo"
```

When it works you will see: the scene resolved deterministically (`resolved_by=intent_rules`), three read-only tools shipped with metric constraints, a turn section containing only `task_context`, and one replayable Manifest written per assembly.

## Build your own agent

Two paths, one contract. Pick the one that matches what you are doing.

**Path one: wire a new host on the SDK.** Mounting is three lines of pseudo-code, and everything above `translate` is already written:

```text
profile = fetchProfile({ cepBaseUrl, scene, principal, scopes, cacheDir })
plan    = buildMountPlan(profile, { pathRoots, nodeExecutable, providerEnv, hostSupportsCli })
host    = translate(plan)   // mcpServers → the host's MCP config; allowedTools → its allowlist;
                            // systemPrompt → its prompt slot; toolArguments → merged at call time
```

Seven steps, one per SDK function, in [sdk/ADAPTER_GUIDE.md](sdk/ADAPTER_GUIDE.md). The three hosts in this repository are working `translate` implementations, 557 to 2218 non-comment lines each; a fourth host is estimated at 450 to 600, extrapolated from the third.

**Path two: understand the chain first.** [DEVELOPER_GUIDE.md](DEVELOPER_GUIDE.md) walks the same work by hand in eight steps — fetch the Profile → compose the system prompt → translate `channel` → apply the allowlist → merge arguments → run one turn → write the ledger → self-check. Nothing above is hidden there; that is the point of reading it once.

If you want a running skeleton rather than a guide, `examples/minimal-agent/` is the five-step version of path two:

```bash
cd examples/minimal-agent && node agent.mjs
```

A zero-dependency single file: fetch the Profile → compose the system prompt → spawn the MCP subprocess → call a tool and get evidence carrying `source_uri` → write the local ledger. It **does not call an LLM** — it proves the wiring works, not that a model answers well.

Architecture and module responsibilities: [ARCHITECTURE.md](ARCHITECTURE.md).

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
make claude-test     # Claude runtime            54 passed
make agentscope-test # AgentScope runtime         84 passed
make sdk-verify      # SDK (TypeScript)        160 contract cases + 65 IO tests
make sdk-py-verify   # SDK (Python)            160 contract cases + 102 pytest + differential
make sdk-diff        # cross-language diff     42 + 240 + 5 + 468 inputs, byte-identical
```

`make runtime-check` (assembly assertion) and `make runtime-smoke` (real-kernel handshake) require the DSH desktop application to be installed locally; CI skips them. `make sdk-diff` is the only hard evidence that the two SDK implementations are equivalent — passing the same 120 cases on both sides is not enough.

## Interactive chat

Each host has a multi-turn chat entry point (start `make api` first, and bring credentials for that host's model):

| Command | Host | Before starting |
| --- | --- | --- |
| `make dsh-chat` | DSH (Cordis plugin / JSON-RPC) | run `make runtime-install` first; DSH model credentials (e.g. `DEEPSEEK_API_KEY`) |
| `make claude-chat` | Claude Agent SDK | `ANTHROPIC_API_KEY` (or a compatible gateway) |
| `make agentscope-chat` | AgentScope 2.0.13 | `AS_PYTHON` pointing at a venv with agentscope; one of `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` |

Each entry point reads input line by line and carries the previous turn's history, so the next turn can see what was said before: `/help` lists commands, `/new` starts a fresh session, `/exit` quits. See the "Interactive chat" section in each host README under `runtime/`.

## Stack

| Layer | Choice |
| --- | --- |
| Server | Python 3.12 · FastAPI 0.165 · pydantic 2.14 |
| Client | TypeScript 5.9 (zero runtime dependencies, types generated from OpenAPI) |
| SDK | **One contract, two implementations**: TypeScript (zero runtime dependencies, no build step) and Python (`pyyaml` only), pinned by 120 executable cases plus a cross-language differential test |
| Runtime | DSH 0.2.3-alpha.2 · Claude Agent SDK 0.3.337 · AgentScope 2.0.13 |
| Channels | cepctl CLI · MCP server (zero dependencies) · DSH Skill |
| Storage | **No database, no middleware**: configuration as code (YAML/JSON), ledgers are append-only JSONL |

## Layout

| Path | Responsibility |
| --- | --- |
| [service/](service/) | Python server: Spec validation, scene resolution, semantic routing, context assembly, Providers, Manifest ledger, Profile compiler, HTTP API |
| [client/](client/) | TypeScript client; its contract is generated from OpenAPI |
| [sdk/](sdk/) | The contract and its guides: `spec/` holds the language-neutral schema, the 160 cases, the seven rulings and the API document; `README.md` and `ADAPTER_GUIDE.md` are how you consume them |
| [sdk/cep-sdk-ts/](sdk/cep-sdk-ts/) | TypeScript implementation: plain ESM, zero runtime dependencies, no build step |
| [sdk/cep-sdk-py/](sdk/cep-sdk-py/) | Python implementation of the same contract; depends on `pyyaml` only |
| [runtime/](runtime/) | Host adapters: the layer that translates a Profile into whatever a given agent host expects |
| [runtime/dsh/](runtime/dsh/) | DSH host: registers sections, tools and the turn segment through the host's plugin API |
| [runtime/claude/](runtime/claude/) | Claude Agent SDK host: maps the plan onto `options.mcpServers` and the tool allowlist |
| [runtime/agentscope/](runtime/agentscope/) | AgentScope host: a Python adapter over the Python SDK |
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
- **No evidence of cross-host semantic equivalence.** The three runtimes prove that *one Profile can be consumed by three very different hosts*, not that *all three hosts produce the same answer*. What is proven — byte for byte — is narrower: the two SDK implementations compute identical results from identical input.

What it proves is that the chain and the contract hold. Getting to production still requires real Provider integration, real IAM, and scale/performance validation.

## License

MIT — see [LICENSE](LICENSE).
