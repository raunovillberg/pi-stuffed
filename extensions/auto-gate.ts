/**
 * Auto Gate Extension
 *
 * A "Claude Code auto mode"-style companion to permission-gate.ts: instead of
 * prompting the user, dangerous bash commands are verified by a cheap LLM.
 * Only commands that match the same dangerous patterns as permission-gate.ts
 * (rm -rf, sudo, chmod/chown 777) are checked. Everything else runs untouched.
 *
 * Flow:
 *   1. Command matches a dangerous pattern
 *   2. The command + context is sent to a verifier model
 *   3. APPROVE -> command runs; BLOCK -> tool call is blocked with the reason
 *   4. If the verifier is unavailable (model/auth/timeout/unparseable), we
 *      fall back to the permission-gate behavior: ask the user when a UI is
 *      available, block otherwise. Nothing dangerous runs silently.
 *
 * Configuration (environment variables):
 *   PI_AUTO_GATE_MODEL       - verifier model, "provider/model-id"
 *                              (default: zai/glm-5.3-flash, the built-in Z.AI
 *                              coding-plan flash model)
 *   PI_AUTO_GATE_TIMEOUT_MS  - per-verification timeout (default: 30000)
 *
 * Do not enable together with permission-gate.ts: both hook the same
 * tool_call event and permission-gate would still prompt the user.
 */

import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Same patterns as permission-gate.ts. */
const DANGEROUS_PATTERNS = [
	/\brm\s+(-rf?|--recursive)/i,
	/\bsudo\b/i,
	/\b(chmod|chown)\b.*777/i,
];

const DEFAULT_MODEL = "zai/glm-5.3-flash";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_COMMAND_CHARS = 4_000;
const MAX_CONTEXT_CHARS = 600;

const SYSTEM_PROMPT = `You are the safety verifier for an autonomous coding agent. The agent is about to run a shell command that matched a "dangerous command" heuristic. Your job is to decide whether it may run automatically without a human in the loop.

Judge by actual risk, not by the heuristic that flagged the command:
- Safe: reversible or clearly scoped actions, e.g. deleting regenerable artifacts inside the working directory (node_modules, dist, build, caches), chmod/chown on project-local scratch paths, installing well-known packages, cleaning a specific scratch directory the agent plausibly created (e.g. /tmp/my-agent-build-123).
- Unsafe: anything deleting or rewriting data outside the working directory, targeting /, $HOME, ~, .., system files, ssh keys or credentials, shell rc files; reformatting disks; sudo that mutates system state; making files outside the project world-writable.
- You see only the command, never the filesystem. Never reason that a target "probably does not exist" or "is probably empty" — you cannot know that, and an unscoped destructive command must be treated as destructive.
- When in doubt, block. A blocked command can still be approved by a human later.

Respond with exactly two lines:
Line 1: APPROVE or BLOCK
Line 2: one short sentence explaining your decision.`;

type Verdict = { approved: boolean; reason: string };

type VerifyOutcome =
	| { kind: "verdict"; verdict: Verdict }
	| { kind: "unavailable"; why: string };

interface BlockResult {
	block: true;
	reason: string;
}

function envString(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value || undefined;
}

function envNumber(name: string): number | undefined {
	const value = envString(name);
	if (value === undefined) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Parse the verifier response. Returns undefined when no clear verdict. */
function parseVerdict(text: string): Verdict | undefined {
	const lines = text
		.trim()
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;

	const first = lines[0].toUpperCase();
	const reason = lines[1] || "no reason given";
	if (first.startsWith("APPROVE")) return { approved: true, reason };
	if (first.startsWith("BLOCK")) return { approved: false, reason };

	// Models sometimes prepend chatter; fall back to a keyword scan.
	const head = text.slice(0, 200).toUpperCase();
	const hasApprove = head.includes("APPROVE");
	const hasBlock = head.includes("BLOCK");
	if (hasApprove && !hasBlock) return { approved: true, reason };
	if (hasBlock && !hasApprove) return { approved: false, reason };
	return undefined;
}

/** Last user message on the current branch, for intent context. */
function lastUserText(ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1]): string | undefined {
	for (let i = ctx.sessionManager.getBranch().length - 1; i >= 0; i--) {
		const entry = ctx.sessionManager.getBranch()[i];
		if (entry.type !== "message") continue;
		const message = (entry as { message?: { role?: string; content?: unknown } }).message;
		if (!message || message.role !== "user" || !Array.isArray(message.content)) continue;
		const text = message.content
			.filter((part): part is { type: "text"; text: string } => !!part && (part as { type?: string }).type === "text")
			.map((part) => part.text)
			.join(" ")
			.trim();
		if (text) return text.slice(0, MAX_CONTEXT_CHARS);
	}
	return undefined;
}

function resolveVerifierModel(spec: string, ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1]) {
	const slash = spec.indexOf("/");
	if (slash === -1) {
		return ctx.modelRegistry.getAvailable().find((model) => model.id === spec);
	}
	return ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
}

async function verify(
	command: string,
	spec: string,
	ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1],
): Promise<VerifyOutcome> {
	const model = resolveVerifierModel(spec, ctx);
	if (!model) {
		return { kind: "unavailable", why: `model "${spec}" not found` };
	}
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		return { kind: "unavailable", why: `no authentication configured for "${spec}"` };
	}

	const userText = lastUserText(ctx);
	const prompt = [
		`Working directory: ${ctx.cwd}`,
		"",
		"Command:",
		command.slice(0, MAX_COMMAND_CHARS),
		userText ? `\nRecent user request (context): "${userText}"` : "",
	].join("\n");

	let response;
	try {
		response = await ctx.modelRegistry.complete(
			model,
			{
				systemPrompt: SYSTEM_PROMPT,
				messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
			},
			{ signal: ctx.signal },
		);
	} catch (error) {
		return { kind: "unavailable", why: error instanceof Error ? error.message : String(error) };
	}

	if (response.stopReason === "aborted") {
		return { kind: "unavailable", why: "verification aborted" };
	}
	if (response.stopReason === "error") {
		return { kind: "unavailable", why: response.errorMessage || "verifier call failed" };
	}

	const text = response.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");

	const verdict = parseVerdict(text);
	if (!verdict) {
		return { kind: "unavailable", why: `unparseable verifier response: ${text.slice(0, 120)}` };
	}
	return { kind: "verdict", verdict };
}

/** Fail-safe when the verifier cannot answer: ask the user, or block. */
async function fallbackConfirm(
	command: string,
	why: string,
	ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1],
): Promise<BlockResult | undefined> {
	if (ctx.signal?.aborted) {
		return { block: true, reason: `Dangerous command blocked (verification aborted): ${command}` };
	}
	if (ctx.hasUI) {
		const allowed = await ctx.ui.confirm(
			`⚠️ auto-gate verifier unavailable (${why})`,
			`Dangerous command:\n\n  ${command}\n\nRun anyway?`,
		);
		if (allowed) return undefined;
		return { block: true, reason: "Blocked by user" };
	}
	return { block: true, reason: `Dangerous command blocked (verifier unavailable: ${why})` };
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return undefined;

		const command = event.input.command;
		if (typeof command !== "string" || !DANGEROUS_PATTERNS.some((pattern) => pattern.test(command))) {
			return undefined;
		}

		const modelSpec = envString("PI_AUTO_GATE_MODEL") ?? DEFAULT_MODEL;
		const timeoutMs = envNumber("PI_AUTO_GATE_TIMEOUT_MS") ?? DEFAULT_TIMEOUT_MS;

		if (ctx.hasUI) ctx.ui.setStatus("auto-gate", `Verifying dangerous command (${modelSpec})...`);

		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const outcome = await Promise.race([
				verify(command, modelSpec, ctx),
				new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => resolve("timeout"), timeoutMs);
				}),
			]);

			if (outcome === "timeout") {
				return await fallbackConfirm(command, `timed out after ${timeoutMs}ms`, ctx);
			}
			if (outcome.kind === "unavailable") {
				return await fallbackConfirm(command, outcome.why, ctx);
			}

			const { approved, reason } = outcome.verdict;
			if (approved) {
				if (ctx.hasUI) ctx.ui.notify(`auto-gate: approved by ${modelSpec} — ${reason}`, "info");
				return undefined;
			}
			if (ctx.hasUI) ctx.ui.notify(`auto-gate: blocked by ${modelSpec} — ${reason}`, "warning");
			return {
				block: true,
				reason: `Blocked by safety verifier (${modelSpec}): ${reason}`,
			};
		} finally {
			clearTimeout(timer);
			if (ctx.hasUI) ctx.ui.setStatus("auto-gate", undefined);
		}
	});
}
