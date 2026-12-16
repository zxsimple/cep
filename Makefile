# CEP 平台工程化入口。
# 约定：所有 Python 调用必须使用虚拟环境内的解释器，禁止使用系统 python3。

# 解释器一律用 ?=（而非 :=），这样 CI 可以用环境变量覆盖。
# 本地不设该变量时行为与之前完全一致；设了才生效，不会悄悄改变本地路径。
PY ?= $(CURDIR)/service/.venv/bin/python
# Node 运行时不在 PATH 中，必须显式指定解释器路径。
# 约定：pnpm 以 .mjs 分发，必须用 node 执行，不能当可执行文件直接跑。
# 默认值指向本机 DSH 自带的 Node（与宿主一致）；CI 里用 NODE_BIN 环境变量覆盖。
NODE_BIN ?= /Users/zhaoxisheng/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin
NODE := $(NODE_BIN)/node
# 注意：NODE_BIN 已经到 dependencies/node/bin，故需上两级才回到 dependencies，
# 再进平级的 pnpm/bin。写成单个 ../ 会指向 dependencies/node/pnpm（不存在）。
# 同样用 ?=：本地指向 DSH 自带的 pnpm，CI 里用环境变量指向全局安装的那份。
PNPM ?= $(NODE_BIN)/../../pnpm/bin/pnpm.mjs
CLIENT := $(CURDIR)/client
VENV := $(CURDIR)/service/.venv
SERVICE := $(CURDIR)/service
CONFIG_DIR := $(CURDIR)/config
# 参考 Agent Runtime 是独立产品：运行时包在 runtime/，隔离 DSH_HOME 在本目录下。
RT := $(CURDIR)/runtime/dsh
CEP_HOME := $(CURDIR)/.cep-runtime
# 交互式对话的额外参数（例如 CHAT_ARGS=--scripted 让 AgentScope 用测试替身）。
CHAT_ARGS ?=
# 宿主 DSH 的路径优先取环境变量，缺省回落到本机安装位置（也可在命令行覆盖）。
DSH_RUNTIME_BIN ?= $(or $(DSH_NODE_EXECUTABLE),/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness)
DSH_RUNTIME_LIB ?= $(or $(DSH_INSTALL_DIR),/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh)
# Electron 必须以纯 Node 模式运行才能加载 DSH CLI。
CEP_CLI := ELECTRON_RUN_AS_NODE=1 "$(DSH_RUNTIME_BIN)" "$(DSH_RUNTIME_LIB)/lib/bin.js" --profile cep-runtime

.DEFAULT_GOAL := help

.PHONY: help install validate test snapshot eval eval-json lint clean api openapi openapi-check api-test \
	client-install client-gen client-check client-test client-verify \
	runtime-install runtime-dump runtime-check runtime-smoke runtime-test runtime-verify \
	dsh-chat claude-install claude-test claude-chat claude-demo claude-verify \
	sdk-test sdk-cases sdk-verify sdk-py-test sdk-py-cases sdk-diff sdk-diff-live sdk-py-verify \
	agentscope-test agentscope-demo agentscope-chat
	cepctl cli-test mcp-test bench

help: ## 列出所有可用命令
	@echo "CEP 平台可用命令："
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z_-]+:.*## / {printf "  %-16s %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	@echo ""
	@echo "提示：Python 解释器固定为 service/.venv/bin/python（版本 3.12）。"

install: ## 创建虚拟环境并安装依赖（已存在则跳过）
	@if [ ! -d "$(VENV)" ]; then \
		echo "未检测到虚拟环境，正在创建：$(VENV)"; \
		if command -v python3.12 >/dev/null 2>&1; then \
			python3.12 -m venv "$(VENV)"; \
		else \
			python3 -m venv "$(VENV)"; \
		fi; \
		"$(PY)" -m pip install --upgrade pip; \
		"$(PY)" -m pip install -e "$(SERVICE)[dev]"; \
		echo "安装完成。"; \
	else \
		echo "虚拟环境已存在，跳过安装：$(VENV)"; \
	fi

validate: ## 校验 config 目录下的全部 Spec（非法即报错）
	@cd "$(SERVICE)" && "$(PY)" -m cep validate --config-dir "$(CONFIG_DIR)"

test: ## 运行服务端测试套件
	@cd "$(SERVICE)" && "$(PY)" -m pytest -q

snapshot: ## 重新生成快照基线
	@cd "$(SERVICE)" && CEP_UPDATE_SNAPSHOT=1 "$(PY)" -m pytest tests/test_pipeline.py -q

eval: ## 执行基线评测集（门禁不通过时退出码为 1）
	@cd "$(SERVICE)" && "$(PY)" -m cep eval --config-dir "$(CONFIG_DIR)"

eval-json: ## 以 JSON 输出基线评测结果（标准输出只有 JSON）
	@cd "$(SERVICE)" && "$(PY)" -m cep eval --config-dir "$(CONFIG_DIR)" --json

lint: ## 静态检查（ruff 未安装时优雅跳过并提示）
	@if "$(PY)" -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('ruff') else 1)" 2>/dev/null; then \
		cd "$(SERVICE)" && "$(PY)" -m ruff check .; \
	else \
		echo "提示：未检测到 ruff，已跳过静态检查。"; \
		echo "安装命令：$(PY) -m pip install ruff"; \
	fi

clean: ## 清理 __pycache__ 与 .pytest_cache
	@find "$(CURDIR)" -path "$(VENV)" -prune -o -type d -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null || true
	@rm -rf "$(SERVICE)/.pytest_cache" "$(CURDIR)/.pytest_cache" "$(SERVICE)/.ruff_cache" "$(CURDIR)/.ruff_cache"
	@echo "已清理缓存目录。"

api: ## 启动本地 API（工厂模式，端口 8010）
	@cd "$(SERVICE)" && if "$(PY)" -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('uvicorn') else 1)" 2>/dev/null; then \
		"$(PY)" -m uvicorn cep.api.app:create_app --factory --reload --port 8010; \
	else \
		echo "提示：未检测到 ASGI 服务器 uvicorn，已跳过启动。"; \
		echo "安装命令：$(PY) -m pip install uvicorn"; \
	fi

openapi: ## 导出 OpenAPI 契约到 openapi.json
	@cd "$(SERVICE)" && "$(PY)" scripts/export_openapi.py

openapi-check: ## 检查契约漂移（openapi.json 与代码是否一致）
	@cd "$(SERVICE)" && "$(PY)" scripts/export_openapi.py --check

api-test: ## 只跑 API 层测试
	@cd "$(SERVICE)" && "$(PY)" -m pytest tests/test_api.py -q

client-install: ## 安装客户端依赖（pnpm install）
	@cd "$(CLIENT)" && PATH=$(NODE_BIN):$$PATH "$(NODE)" "$(PNPM)" install

client-gen: ## 由 openapi.json 重新生成 TS 类型并写入契约指纹
	@cd "$(CLIENT)" && PATH=$(NODE_BIN):$$PATH "$(NODE)" "$(PNPM)" gen

client-check: ## 检查契约漂移并做 TS 类型检查（gen-check + tsc）
	@cd "$(CLIENT)" && PATH=$(NODE_BIN):$$PATH "$(NODE)" "$(PNPM)" gen-check \
		&& PATH=$(NODE_BIN):$$PATH "$(NODE)" "$(PNPM)" check

client-test: ## 运行客户端完整测试（单元 + 集成，含用例数守卫）
	@cd "$(CLIENT)" && PATH=$(NODE_BIN):$$PATH "$(NODE)" "$(PNPM)" test:all

client-verify: ## 客户端完整校验（漂移检查 + 类型检查 + 测试）
	@cd "$(CLIENT)" && PATH=$(NODE_BIN):$$PATH "$(NODE)" "$(PNPM)" verify

# ---- 参考 Agent Runtime ----------------------------------------------
# 说明：runtime-* 目标服务于独立 Runtime 产品，不依赖 desktop profile，
# 也不读写用户真实的 ~/.dsh；一切隔离在 $(CEP_HOME)。
runtime-install: ## 安装隔离 Runtime（profile + pnpm install + 装配校验）
	@cd "$(CURDIR)/runtime/dsh" && PATH=$(NODE_BIN):$$PATH "$(NODE)" scripts/install.mjs

runtime-dump: ## 打印 cep-runtime profile 的装配树（dump-config）
	@DSH_HOME="$(CEP_HOME)" $(CEP_CLI) --dump-config

runtime-check: ## 校验装配树含 cep-context 与 sdk-jsonrpc-server（缺则失败）
	@out=$$(DSH_HOME="$(CEP_HOME)" $(CEP_CLI) --dump-config 2>&1); \
	miss=""; \
	for m in cep-context sdk-jsonrpc-server; do \
		if printf "%s\n" "$$out" | grep -q "$$m"; then \
			echo "命中：$$m"; \
		else \
			echo "缺失：$$m"; \
			miss="$$miss $$m"; \
		fi; \
	done; \
	if [ -n "$$miss" ]; then echo "装配断言未通过，缺失：$$miss"; exit 1; fi; \
	echo "装配断言通过。"

runtime-test: ## 运行 Runtime 测试（含用例数守卫与退出码传播）
	@cd "$(CURDIR)/runtime/dsh" && PATH=$(NODE_BIN):$$PATH "$(NODE)" scripts/run-tests.mjs

# 真内核冒烟：runtime-check 只证明装配树里有两行字，本目标证明这套装配真的能起来，
# 且内核真的接受 initialize 握手。DSH_HOME 一律钉到隔离 home，避免污染真实 ~/.dsh。
# DSH_NODE_EXECUTABLE 与 DSH_INSTALL_DIR 必须显式传入：脚本按既定契约不猜宿主路径。
runtime-smoke: ## 真内核冒烟：拉起 profile 跑 JSON-RPC 握手，失败即退出 1
	@cd "$(CURDIR)/runtime/dsh" && \
		DSH_HOME="$(CEP_HOME)" \
		DSH_NODE_EXECUTABLE="$(DSH_RUNTIME_BIN)" \
		DSH_INSTALL_DIR="$(DSH_RUNTIME_LIB)" \
		PATH=$(NODE_BIN):$$PATH "$(NODE)" scripts/smoke.mjs

dsh-chat: ## 启动 DSH Runtime 交互式对话（/exit 退出；模型凭据由 DSH 配置提供）
	@cd "$(CURDIR)/runtime/dsh" && \
		DSH_HOME="$(CEP_HOME)" \
		DSH_NODE_EXECUTABLE="$(DSH_RUNTIME_BIN)" \
		DSH_INSTALL_DIR="$(DSH_RUNTIME_LIB)" \
		PATH=$(NODE_BIN):$$PATH "$(NODE)" scripts/chat.mjs $(CHAT_ARGS)

# 逐级递进：先静态装配断言，再真内核握手，最后单元测试。
# 用递归 make 而不是并列依赖：三者的失败顺序就是排查顺序，不能并行也不能乱序。
runtime-verify: ## Runtime 完整校验（装配断言 + 真内核冒烟 + 单元测试）
	@echo "== 1/3 装配断言 runtime-check =="
	@$(MAKE) --no-print-directory runtime-check
	@echo ""
	@echo "== 2/3 真内核冒烟 runtime-smoke =="
	@$(MAKE) --no-print-directory runtime-smoke
	@echo ""
	@echo "== 3/3 单元测试 runtime-test =="
	@$(MAKE) --no-print-directory runtime-test
	@echo ""
	@echo "Runtime 校验全部通过：装配断言、真内核握手、单元测试。"

# ---- Claude Agent SDK Runtime ----------------------------------------
# 说明：runtime/claude 是与 runtime/dsh（DSH 宿主）并列的第二套 Runtime，宿主不同
# （Claude Agent SDK 的 CLI 子进程）、接入方式相同（都按 Profile 的 channel_config
# 用宿主自己的 MCP 客户端直连 Provider）、共用同一份 Profile 契约。
# 它自带 pnpm 依赖，因此必须先 claude-install，不能像 runtime/ 那样零依赖跑。
CLAUDE_RT := $(CURDIR)/runtime/claude

claude-install: ## 安装 Claude Runtime 依赖（runtime/claude 下 pnpm install）
	@cd "$(CLAUDE_RT)" && PATH=$(NODE_BIN):$$PATH "$(NODE)" "$(PNPM)" install

claude-test: ## 运行 Claude Runtime 测试（node:test，含用例数守卫）
	@cd "$(CLAUDE_RT)" && $(NODE) scripts/run-tests.mjs

claude-chat: ## 启动 Claude Runtime 交互式对话（多轮；/exit 退出，需要真实凭据）
	@cd "$(CLAUDE_RT)" && PATH=$(NODE_BIN):$$PATH $(NODE) scripts/chat.mjs $(CHAT_ARGS)

# 演示脚本的退出码有语义：0 全流程完成、2 环境不足（缺 Anthropic 凭据）、1 真错误。
# 本目标原样透传，不做美化——把 2 吞成 0 会让「有没有真的连上模型」变得无法判断。
claude-demo: ## 运行 Claude Runtime 演示（缺凭据属既定边界，不判失败）
	@cd "$(CLAUDE_RT)" && PATH=$(NODE_BIN):$$PATH $(NODE) scripts/demo.mjs; \
	code=$$?; \
	if [ "$$code" -eq 0 ]; then \
		exit 0; \
	elif [ "$$code" -eq 2 ]; then \
		echo ""; \
		echo "[claude-demo] 已达成本机环境边界（退出码 2）：装配成立，真实推理缺凭据。"; \
		echo "[claude-demo] 这不是失败。补全凭据后重跑可走完真实对话："; \
		echo "[claude-demo]   export ANTHROPIC_API_KEY=...   或   export ANTHROPIC_BASE_URL=..."; \
		exit 0; \
	else \
		echo ""; \
		echo "[claude-demo] 真失败（退出码 $$code）：这不是缺凭据，上面的报错需要修。"; \
		exit $$code; \
	fi

# 逐级递进：先装依赖，再跑测试，最后跑演示。演示允许退出码 2（本机无凭据时的边界），
# 其余非零一律视为失败：把「缺凭据」与「代码坏了」混成一个结果，红灯就没人看了。
claude-verify: ## Claude Runtime 完整校验（安装 + 测试 + 演示，演示允许退出码 2）
	@echo "== 1/3 安装依赖 claude-install =="
	@$(MAKE) --no-print-directory claude-install
	@echo ""
	@echo "== 2/3 单元测试 claude-test =="
	@$(MAKE) --no-print-directory claude-test
	@echo ""
	@echo "== 3/3 演示 claude-demo（允许退出码 2）=="
	@cd "$(CLAUDE_RT)" && PATH=$(NODE_BIN):$$PATH $(NODE) scripts/demo.mjs; \
		code=$$?; \
		if [ $$code -eq 0 ]; then \
			echo ""; \
			echo "演示全流程完成（含真实推理）。"; \
		elif [ $$code -eq 2 ]; then \
			echo ""; \
			echo "演示按预期停在本机环境边界：进程已起、MCP 已挂载、工具已加载，缺 Anthropic 凭据。"; \
			echo "补全后重跑可走完真实对话：export ANTHROPIC_API_KEY=... 或 export ANTHROPIC_BASE_URL=..."; \
		else \
			echo ""; \
			echo "演示失败（退出码 $$code），属于真错误而非环境不足。"; \
			exit $$code; \
		fi
	@echo ""
	@echo "Claude Runtime 校验通过：依赖就绪、测试全绿、演示到达预期边界。"

# ---- 能力通道：CLI（cepctl） ------------------------------------------
# 08 文档的三个通道是 Skill、MCP、CLI。本节交付 CLI 通道：让工程师与运维在没有
# Agent、没有图形界面时，用命令行走完同一条链路（解析、鉴权、路由、供给、组装、
# 留痕、按需取数）。
#
# 约定：
#   1. cepctl 是纯 Node 脚本，零依赖，不需要 pnpm install；用 $(NODE) 直接跑。
#   2. cepctl 目标不带参数时打印帮助并返回 0（符合「先看看能做什么」的直觉）。
#      要跑具体子命令请直接执行 node src/main.js <子命令>，或加 CEPCTL_ARGS：# ---- CEP SDK ----------------------------------------------------------
# SDK 是宿主无关的消费层，两个 Runtime 的改造依赖它先绿。
# 契约用例是双语言实现等价的唯一判据，因此单列一个目标，失败时一眼看出是契约漂移。
SDK := $(CURDIR)/sdk/cep-sdk-ts
SDK_MIN_CASES ?= 160
SDK_MIN_TESTS ?= 80

sdk-cases: ## 跑 SDK 契约用例（语言无关，含用例数守卫）
	@cd "$(SDK)" && out=$$($(NODE) scripts/run-cases.mjs 2>&1); code=$$?; \
	echo "$$out"; \
	if [ "$$code" -ne 0 ]; then exit $$code; fi; \
	count=$$(echo "$$out" | sed -n 's/^总计：通过 \([0-9]*\)，失败.*/\1/p'); \
	if [ -z "$$count" ] || [ "$$count" -lt "$(SDK_MIN_CASES)" ]; then \
		echo "契约用例数 $$count 低于下限 $(SDK_MIN_CASES)，疑似用例文件未被读到"; exit 1; fi; \
	echo "契约用例通过：$$count 条（下限 $(SDK_MIN_CASES)）" 

sdk-test: ## 跑 SDK 的 IO 测试（node:test，含用例数守卫）
	@cd "$(SDK)" && out=$$($(NODE) --test test/*.test.mjs 2>&1); code=$$?; \
	echo "$$out" | grep -E "^ℹ (tests|pass|fail)"; \
	count=$$(echo "$$out" | sed -n 's/^ℹ tests \([0-9]*\)$$/\1/p'); \
	if [ "$$code" -ne 0 ]; then echo "SDK 测试失败"; exit $$code; fi; \
	if [ -z "$$count" ] || [ "$$count" -lt "$(SDK_MIN_TESTS)" ]; then \
		echo "SDK 用例数 $$count 低于下限 $(SDK_MIN_TESTS)，疑似测试文件未被发现"; exit 1; fi; \
	echo "SDK IO 测试通过：$$count 条"

sdk-verify: ## SDK 完整校验（TS 契约用例 + IO 测试）
	@echo "== 1/2 契约用例 =="
	@$(MAKE) --no-print-directory sdk-cases
	@echo ""
	@echo "== 2/2 IO 测试 =="
	@$(MAKE) --no-print-directory sdk-test

# ---- SDK 的 Python 实现 --------------------------------------------------
# 与 TS 版跑同一批契约用例；差分测试才是「两个实现等价」的硬证据。
# Python 实现放在独立 venv 之外也行，但必须能 import cep_sdk_py 与 pyyaml。
SDKPY := $(CURDIR)/sdk/cep-sdk-py
AS_VENV ?= $(CURDIR)/runtime/agentscope/.venv
# 能 import agentscope 的解释器。CI 里由 setup-python 装到系统解释器，
# 本地可以指向一个装了 agentscope 的 venv。
AS_PYTHON ?= $(if $(wildcard $(AS_VENV)/bin/python),$(AS_VENV)/bin/python,$(PY))

sdk-py-cases: ## 跑 Python 侧契约用例（与 TS 同一批，含用例数守卫）
	@cd "$(SDKPY)" && out=$$($(PY) scripts/run_cases.py 2>&1); code=$$?; \
	echo "$$out"; \
	if [ "$$code" -ne 0 ]; then exit $$code; fi; \
	count=$$(echo "$$out" | sed -n 's/^总计：通过 \([0-9]*\)，失败.*/\1/p'); \
	if [ -z "$$count" ] || [ "$$count" -lt "$(SDK_MIN_CASES)" ]; then \
		echo "Python 侧契约用例数 $$count 低于下限 $(SDK_MIN_CASES)"; exit 1; fi; \
	echo "Python 契约用例通过：$$count 条（下限 $(SDK_MIN_CASES)）"

sdk-py-test: ## 跑 Python 侧 IO 测试（pytest）
	@cd "$(SDKPY)" && $(PY) -m pytest tests

# 差分测试默认用仓库内的 Profile 快照，不连服务。
#
# 为什么不用在线拉取：CI 里没有 CEP 服务，而「两侧算出的摘要是否相同」这件事
# 与 Profile 是新编译的还是快照的无关——它检验的是两个实现，不是服务。
# 让 CI 依赖一个活服务，结果就是网络抖一下流水线红一片，而红的理由与代码无关。
#
# 想对当前服务真实的 Profile 做差分，用 sdk-diff-live（本地跑）。
SDK_PROFILE_FIXTURE := $(CURDIR)/sdk/spec/fixtures/profile-timeliness.json

sdk-diff: ## 差分测试：TS 与 Python 两侧的规范化 JSON 必须逐字节相同（用快照 Profile）
	@cd "$(SDKPY)" && $(PY) scripts/diff_against_ts.py --profile-file "$(SDK_PROFILE_FIXTURE)"

sdk-diff-live: ## 差分测试（对当前运行中的 CEP 真实 Profile，需先 make api）
	@cd "$(SDKPY)" && $(PY) scripts/diff_against_ts.py

sdk-py-verify: ## Python 侧完整校验（契约用例 + IO 测试 + 差分）
	@echo "== 1/3 Python 契约用例 =="
	@$(MAKE) --no-print-directory sdk-py-cases
	@echo ""
	@echo "== 2/3 Python IO 测试 =="
	@$(MAKE) --no-print-directory sdk-py-test
	@echo ""
	@echo "== 3/3 跨语言差分 =="
	@$(MAKE) --no-print-directory sdk-diff

# ---- 第三个宿主：AgentScope ----------------------------------------------
# 守卫统计「通过 + 跳过」的总数，而不是只数通过。
# 理由：宿主接线那 6 条在没有 node 时会 skip，属于合理的环境降级；
# 但如果是测试文件没被发现（glob 写错、目录改名），总数会明显下降——
# 那才是这个守卫要抓的东西。只数通过数会把「跳过了」和「丢了」混为一谈。
AS_MIN_TESTS ?= 84

agentscope-test: ## 跑 AgentScope 适配器测试（pytest，含用例数守卫）
	@$(AS_PYTHON) -c "import pytest" 2>/dev/null || { \
		echo "解释器 $(AS_PYTHON) 里没有 pytest。"; \
		echo "这不是测试失败，是环境没装全：AS_PYTHON 要指向一个同时装了 pytest 与 agentscope 的解释器。"; \
		echo "本地：make AS_PYTHON=/path/to/venv/bin/python agentscope-test"; \
		echo "或无参数跑（脚本会默认用 service/.venv，那里有 pytest 但没有 agentscope）。"; \
		exit 1; }
	@cd "$(CURDIR)/runtime/agentscope" && out=$$($(AS_PYTHON) -m pytest 2>&1); code=$$?; \
	echo "$$out" | tail -6; \
	if [ "$$code" -ne 0 ]; then exit $$code; fi; \
	passed=$$(echo "$$out" | sed -n 's/^[0-9][0-9]* passed.*/&/p' | grep -oE '^[0-9]+' | tail -1); \
	skipped=$$(echo "$$out" | grep -oE '[0-9]+ skipped' | grep -oE '^[0-9]+' | tail -1); \
	passed=$${passed:-0}; skipped=$${skipped:-0}; total=$$((passed + skipped)); \
	if [ "$$total" -lt "$(AS_MIN_TESTS)" ]; then \
		echo "AgentScope 用例数 $$total（通过 $$passed + 跳过 $$skipped）低于下限 $(AS_MIN_TESTS)，疑似测试文件未被发现"; exit 1; fi; \
	echo "AgentScope 测试通过：$$passed 条，跳过 $$skipped 条（合计 $$total，下限 $(AS_MIN_TESTS)）"

agentscope-demo: ## 跑 AgentScope 端到端演示（不需要 LLM 凭据）
	@cd "$(CURDIR)/runtime/agentscope" && $(AS_PYTHON) scripts/demo.py

agentscope-chat: ## 启动 AgentScope Runtime 交互式对话（需要模型凭据；--scripted 可自检）
	@cd "$(CURDIR)/runtime/agentscope" && PATH=$(NODE_BIN):$$PATH $(AS_PYTHON) scripts/chat.py $(CHAT_ARGS)


#         make cepctl CEPCTL_ARGS="health"
cepctl: ## 打印 cepctl 帮助（要跑子命令用 CEPCTL_ARGS="health"）
	@cd "$(CURDIR)/cli" && $(NODE) src/main.js $(CEPCTL_ARGS)

cli-test: ## 运行 cepctl 测试（node:test，桩 CEP，无需真实服务）
	@cd "$(CURDIR)/cli" && $(NODE) --test test/*.test.mjs

# mcp-server 由并行任务交付，因此这里不能硬依赖它的存在：有守卫脚本就跑守卫
# （守卫会额外校验用例数），没有就退回 node --test，整个目录都还没有时给出提示
# 而不是让 make 直接报「没有那个文件或目录」。
mcp-test: ## 运行 MCP 服务测试（无守卫脚本时退回 node --test）
	@if [ -f "$(CURDIR)/mcp-server/scripts/run-tests.mjs" ]; then \
		echo "检测到守卫脚本，按守卫方式运行 MCP 测试。"; \
		cd "$(CURDIR)/mcp-server" && $(NODE) scripts/run-tests.mjs; \
	elif [ -d "$(CURDIR)/mcp-server" ]; then \
		echo "未检测到守卫脚本，按 node --test 运行 MCP 测试。"; \
		cd "$(CURDIR)/mcp-server" && $(NODE) --test; \
	else \
		echo "提示：未检测到 mcp-server 目录，已跳过 MCP 测试。"; \
	fi

# ---- 性能基线 ---------------------------------------------------------
# 09 计划遗留的「性能未校准」在此收口。三组测量与一条对比：
#   1. 进程内 resolve：改造前每轮在服务端要付出的代价，分段报 P50/P95/P99；
#   2. 本地渲染回合段：改造后每轮在运行时付出的代价（真实 JS 实现，零网络）；
#   3. Profile 编译：挂载期一次性代价，解耦不能把服务端压力从这个端点搬到那个端点；
#   4. HTTP 端到端：改造前每一轮的真实往返，含套接字与落账。
# 数字落 var/bench/，同时更新 latest.json。--skip-http 可跳过 uvicorn（CI 无端口时用）。
bench: ## 跑性能基线（resolve 200 次，报告 P50/P95/P99 与解耦前后对比）
	@cd "$(SERVICE)" && PATH=$(NODE_BIN):$$PATH "$(PY)" scripts/bench_resolve.py $(BENCH_ARGS)
