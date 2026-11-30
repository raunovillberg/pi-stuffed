# Pi-Stuffed

Stuff for the [pi Coding Agent](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent).

## Extensions

| Extension | Description |
|-----------|-------------|
| [`auto-gate.ts`](extensions/auto-gate.ts) | Claude Code auto-mode-style gate: dangerous bash commands (same patterns as `permission-gate` — `rm -rf`, `sudo`, `chmod/chown 777`) are verified by a cheap LLM instead of prompting the user. Verifier model defaults to `zai/glm-5.3-flash` (built-in Z.AI coding-plan provider); configure via `PI_AUTO_GATE_MODEL` (`provider/model-id`) and `PI_AUTO_GATE_TIMEOUT_MS`. If the verifier is unavailable (missing model/auth, timeout, unparseable response) it fails safe: asks the user when a UI exists, otherwise blocks. Don't enable together with `permission-gate`. |
| [`status-line-timed.ts`](extensions/status-line-timed.ts) | A tiny extension of the original [status-line](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/examples/extensions/status-line.ts) that adds timestamps to the status bar. Shows when each turn completed (e.g., "09:36:42 ✓ Turn 23 complete") so you know exactly when you left off. Timestamps are static and don't auto-refresh. |
| [`zai-vision.ts`](extensions/zai-vision.ts) | Bridges the [Z.AI Vision MCP server](https://docs.z.ai/devpack/mcp/vision-mcp-server) (`@z_ai/mcp-server`, stdio) into pi as native tools. Since pi has no built-in MCP support, the extension is a minimal MCP client: spawns the server at session start, proxies its 8 vision tools (`analyze_image`, `extract_text_from_screenshot`, `diagnose_error_screenshot`, `understand_technical_diagram`, `analyze_data_visualization`, `ui_to_artifact`, `ui_diff_check`, `analyze_video`) via `tools/call` with schemas passed straight through. Requires `Z_AI_API_KEY` (or `ZAI_API_KEY`) and Node ≥ 22; server command configurable via `PI_ZAI_MCP_COMMAND`. `/zai-vision [refresh]` shows status or re-syncs. |
| [`zai-quota.ts`](extensions/zai-quota.ts) | Shows the Z.ai coding-plan quota in the footer, using the same (undocumented) endpoint as the ZCode desktop app: `GET https://api.z.ai/api/monitor/usage/quota/limit` with your `ZAI_API_KEY`. Footer reads e.g. `⚡71% · 3h08m` (5-hour prompt window remaining + reset countdown, green/amber/red), refreshed every 5 min. `/zai-quota` prints the full breakdown incl. the monthly tool-call bucket and per-model usage; `/zai-quota refresh` re-fetches. Optional `ZAI_QUOTA_URL`, `ZAI_QUOTA_REFRESH_MS`. With `zaiQuota.autoResume: true` in a project's settings it also wakes a session deterministically after the 5-hour window resets: it arms a timer when the window runs ≤ 5 % low during a run or a run ends on an HTTP 429, fires at reset + 3 min with one message (re-armed across reload/restart), so an orchestrator resumes after a cap without anyone remembering to schedule it; `/zai-quota arm test` rehearses it. |
| [`reddit.ts`](extensions/reddit.ts) | Fetch Reddit posts: /reddit subreddit [hot, new, top, rising] limit. Note: likely blocked with a lot of LLM-s. ![video of the extension in action](https://github.com/user-attachments/assets/32f66d88-da88-4c41-836d-407f48300255) |

## Skills

| Skill | Description |
|-------|-------------|
| [`cupertino`](skills/cupertino/SKILL.md) | Use [Cupertino](https://github.com/mihaelamj/cupertino) via CLI for Apple documentation. |

## Prompts

| Prompt | Description |
|--------|-------------|
| [`commit.md`](prompts/commit.md) | Git commit prompt. Enforces concise but searchable titles (matching repo conventions), detailed messages focused on "why", splits unrelated work into separate commits, and avoids leaking secrets/PII. |

## Anthropic Harness

Multi-agent harness primitives based on [Anthropic's harness design research](https://www.anthropic.com/engineering/harness-design-long-running-apps) for long-running LLM agents. Implements a GAN-inspired generator-evaluator architecture with planner, generator, and evaluator personas.

Requires [pi-subagents](https://github.com/nicobailon/pi-subagents).

### Installation

```bash
./anthropic-harness/install.sh
```

This symlinks agents and chains into `~/.pi/agent/agents/` where pi-subagents discovers them. Restart pi after installing.

To remove:

```bash
./anthropic-harness/install.sh --remove
```

### Agents

| Agent | Description |
|-------|-------------|
| [`spec-expander`](anthropic-harness/agents/spec-expander.md) | Expands a brief prompt (1-4 sentences) into a full product spec. Stays at product level — defines WHAT, not HOW. |
| [`sprint-contract-negotiator`](anthropic-harness/agents/sprint-contract-negotiator.md) | Converts a high-level feature into a concrete sprint contract of testable acceptance criteria. |
| [`adversarial-qa`](anthropic-harness/agents/adversarial-qa.md) | Hostile QA agent. Tests running apps against acceptance criteria, finds real bugs by probing edge cases. Does not rubber-stamp. |
| [`design-generator`](anthropic-harness/agents/design-generator.md) | Generates/refines UI artifacts. Responds to evaluator feedback. Avoids generic AI patterns. |
| [`design-evaluator`](anthropic-harness/agents/design-evaluator.md) | Skeptical design reviewer. Grades against weighted criteria (design quality, originality, craft, functionality). Independent from generator. |
| [`context-reset-handoff`](anthropic-harness/agents/context-reset-handoff.md) | Produces a structured handoff artifact for context resets in long-running sessions. Fresh agent picks up with zero prior context. |

### Chains

| Chain | Steps | When to Use |
|-------|-------|-------------|
| [`build-with-qa-loop`](anthropic-harness/chains/build-with-qa-loop.chain.md) | spec-expander → implementer → adversarial-qa | "Build X and make sure it works end-to-end." Quick build + verification. |
| [`design-iteration-loop`](anthropic-harness/chains/design-iteration-loop.chain.md) | design-generator → design-evaluator (loop N times) | "Design a landing page," "iterate on this UI." GAN-inspired quality loop. |
| [`full-build-pipeline`](anthropic-harness/chains/full-build-pipeline.chain.md) | spec-expander → sprint-contract-negotiator → implementer → adversarial-qa | "Build me X from scratch." Full harness for greenfield multi-sprint builds. |

### Usage

After running `install.sh`, the agents and chains appear in pi-subagents. Trigger them via slash commands or the subagent tool:

```
/run spec-expander "Build a 2D retro game maker with a level editor and sprite editor"
/chain build-with-qa-loop "Build a DAW in the browser using the Web Audio API"
/chain design-iteration-loop "Design a landing page for a Dutch art museum"
```

Or from the Agents Manager overlay (`Ctrl+Shift+A`).

### Architecture

Based on two key findings from Anthropic's research:

1. **Self-evaluation fails.** Models reliably praise their own mediocre work. Separating the generator from the evaluator is essential. Tuning a standalone evaluator to be skeptical is tractable; making a generator self-critical is not.

2. **Subjective quality can be graded.** Aesthetic judgments ("is this design good?") become concrete when decomposed into weighted criteria with explicit PASS/FAIL thresholds and few-shot calibration.

The three-agent pattern (planner → generator → evaluator) maps to the software development lifecycle: spec → build → QA. Sprint contracts bridge the gap between high-level specs and testable implementation before any code is written.
