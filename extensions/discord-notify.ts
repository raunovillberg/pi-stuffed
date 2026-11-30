// Discord webhook pings for agent activity — the Pi counterpart of zcode-rauno/discord-hook,
// reduced to the part that matters: "the agent finished, here is what it said".
// Also relays "pi:attention" process events: open questions and AFK timeouts
// (the askuserquestion fork) and quota cap / low / stall / resume moments (zai-quota).
//
// Config: ~/.pi/agent/discord-notify.json (chmod 600, holds the webhook URL):
//   { "webhookUrl": "https://discord.com/api/webhooks/...", "username": "Pi" }
// Disabled for a session with PI_DISCORD_NOTIFY=0, and automatically in pi-subagents
// placed children (they carry PI_SUBAGENTS_HERDR_BRIDGE / PI_SUBAGENTS_HERDR_RUN_ID).
// Send a test ping from a session with /discord-test.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

const CONFIG_FILE = process.env.DISCORD_NOTIFY_CONFIG ?? path.join(os.homedir(), ".pi", "agent", "discord-notify.json");
const MAX_TEXT_CHARS = 1900; // Discord's hard limit is 2000 per embed description
const FETCH_TIMEOUT_MS = 10_000;
const GREEN = 0x2ecc71;
const ORANGE = 0xe67e22;
const RED = 0xe74c3c;
const BLUE = 0x3498db;

/** Emitted on `process` by other extensions when the agent waits on the human or the quota bites (the askuserquestion fork, zai-quota). */
type AttentionEvent =
	| { kind: "question"; cwd: string; questions: QuestionSummary[]; timeoutMs: number }
	| { kind: "question-timeout"; cwd: string; questions: QuestionSummary[] }
	| { kind: "quota-cap" | "quota-low" | "quota-stall" | "quota-resume"; cwd: string; remainingPct: number | null; resetAt?: number | null; fireAt?: number | null; rearms?: number; gaveUp?: boolean };

/** How a quota event reads in the ping's description line; `fireAt` is the automatic wake, if any. */
function describeQuota(event: AttentionEvent, clock: (ms: number) => string): string {
	if (event.kind !== "quota-cap" && event.kind !== "quota-low" && event.kind !== "quota-stall" && event.kind !== "quota-resume") return "";
	const left = event.remainingPct === null ? "quota unreadable" : `${Math.round(event.remainingPct)}% left`;
	const wake = event.fireAt ? ` Auto-resume wakes the session at ${clock(event.fireAt)}.` : "";
	switch (event.kind) {
		case "quota-cap":
			return `The 5-hour quota window is spent (${left}${event.resetAt ? `; resets ${clock(event.resetAt)}` : ""}). A run was stopped by the cap.${wake || " Auto-resume is off: nothing will wake the session."}`;
		case "quota-low":
			return `The 5-hour quota window is down to ${left} while the session is active.${wake}`;
		case "quota-stall":
			return event.gaveUp
				? `At the wake-up time the 5-hour window still showed ${left}; auto-resume gave up after ${event.rearms} re-arms. Nothing will wake the session.`
				: `At the wake-up time the 5-hour window still showed ${left}.${wake}`;
		case "quota-resume":
			return `The 5-hour quota window has reset (${left}); the session is being woken to resume what the cap stopped.`;
	}
}

interface QuestionSummary {
	header: string;
	question: string;
	options: string[];
	multiSelect: boolean;
}

interface Config {
	webhookUrl: string;
	username?: string;
}

interface Embed {
	title: string;
	description?: string;
	color: number;
	footer?: { text: string };
	timestamp?: string;
}

async function loadConfig(): Promise<Config | undefined> {
	try {
		const raw = await fs.readFile(CONFIG_FILE, "utf8");
		const parsed = JSON.parse(raw) as Partial<Config>;
		if (typeof parsed.webhookUrl === "string" && parsed.webhookUrl) return parsed as Config;
	} catch {
		// no config: the extension is inert
	}
	return undefined;
}

function enabled(): boolean {
	if (process.env.PI_DISCORD_NOTIFY === "0") return false;
	// pi-subagents marks every placed child Pi (Herdr / Herdr Core / Rex panes) with these;
	// only the orchestrator pings, or a day-run produces one embed per child.
	if (process.env.PI_SUBAGENTS_HERDR_BRIDGE === "1" || process.env.PI_SUBAGENTS_HERDR_RUN_ID) return false;
	return true;
}

function truncate(text: string): string {
	const t = text.trim();
	return t.length > MAX_TEXT_CHARS ? `${t.slice(0, MAX_TEXT_CHARS - 1)}…` : t;
}

function textOf(message: { content: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((b): b is { type: "text"; text: string } => !!b && typeof b === "object" && (b as { type?: string }).type === "text")
			.map((b) => b.text)
			.join("\n");
	}
	return "";
}

async function send(config: Config, embed: Embed): Promise<boolean> {
	try {
		const res = await fetch(config.webhookUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ username: config.username ?? "Pi", embeds: [embed] }),
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		return res.ok;
	} catch {
		return false;
	}
}

function projectName(cwd: string): string {
	return path.basename(cwd) || cwd;
}

function footerText(cwd: string, model?: string): string {
	return [model, cwd].filter(Boolean).join(" · ");
}

function formatQuestions(questions: QuestionSummary[]): string {
	return questions
		.map((q, i) => {
			const lines = q.options.map((o) => `• ${o}`);
			return [`**${i + 1}. ${q.header}**${q.multiSelect ? " _(multi)_" : ""}`, q.question, ...lines].join("\n");
		})
		.join("\n\n");
}

function formatTimeout(timeoutMs: number): string {
	if (timeoutMs <= 0) return "waits for an answer";
	const total = Math.round(timeoutMs / 1000);
	return `no answer in ${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function clock(ms: number): string {
	return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

const QUOTA_PING: Record<"quota-cap" | "quota-low" | "quota-stall" | "quota-resume", { title: string; color: number }> = {
	"quota-cap": { title: "quota cap", color: RED },
	"quota-low": { title: "quota low", color: ORANGE },
	"quota-stall": { title: "quota still spent", color: RED },
	"quota-resume": { title: "quota window reset", color: GREEN },
};

export default function (pi: ExtensionAPI): void {
	// Other extensions announce "waiting on the human" moments here; we turn them into pings.
	(process as unknown as NodeJS.EventEmitter).on("pi:attention", (event: AttentionEvent) => {
		void (async () => {
			if (!enabled()) return;
			const config = await loadConfig();
			if (!config) return;
			const name = projectName(event.cwd);
			if (event.kind === "question") {
				await send(config, {
					title: `${name} — question`,
					description: truncate(formatQuestions(event.questions)),
					color: ORANGE,
					footer: { text: `askUserQuestion · ${formatTimeout(event.timeoutMs)}` },
					timestamp: new Date().toISOString(),
				});
			} else if (event.kind === "question-timeout") {
				await send(config, {
					title: `${name} — no answer, continuing as AFK`,
					description: truncate(formatQuestions(event.questions)),
					color: RED,
					footer: { text: "askUserQuestion · timed out" },
					timestamp: new Date().toISOString(),
				});
			} else {
				const ping = QUOTA_PING[event.kind];
				await send(config, {
					title: `${name} — ${ping.title}`,
					description: truncate(describeQuota(event, clock)),
					color: ping.color,
					footer: { text: "zai-quota · auto-resume" },
					timestamp: new Date().toISOString(),
				});
			}
		})();
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!enabled()) return;
		// Only the user-visible turn matters: skip aborted turns and turns without assistant text.
		if (event.message.role !== "assistant") return;
		const text = truncate(textOf(event.message));
		if (!text) return;
		const config = await loadConfig();
		if (!config) return;
		const name = projectName(ctx.cwd);
		await send(config, {
			title: name,
			description: text,
			color: GREEN,
			footer: { text: footerText(ctx.cwd, event.message.provider ? `${event.message.provider}/${event.message.model}` : undefined) },
			timestamp: new Date().toISOString(),
		});
	});

	pi.registerCommand("discord-test", {
		description: "Send a test ping to the configured Discord webhook",
		handler: async (_args, ctx) => {
			const config = await loadConfig();
			if (!config) {
				ctx.ui.notify(`No Discord webhook configured (${CONFIG_FILE})`, "error");
				return;
			}
			const ok = await send(config, {
				title: `${projectName(ctx.cwd)} — test ping`,
				description: "If you can read this, the webhook works.",
				color: BLUE,
				footer: { text: footerText(ctx.cwd) },
				timestamp: new Date().toISOString(),
			});
			ctx.ui.notify(ok ? "Discord test ping sent" : "Discord webhook request failed", ok ? "info" : "error");
		},
	});
}
