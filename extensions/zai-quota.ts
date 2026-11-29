/**
 * Z.ai Coding Plan quota in the pi footer
 *
 * Polls the same endpoint the ZCode desktop app uses for its
 * "Quota remaining" cards:
 *
 *   GET https://api.z.ai/api/monitor/usage/quota/limit
 *   Authorization: Bearer <ZAI_API_KEY>
 *
 * Response: { code, data: { level, limits: [{ type, unit, number, percentage,
 * nextResetTime, usage?, remaining?, usageDetails? }] } }. `percentage` is the
 * share USED; `unit` is the window unit (3 = hour, 5 = month) and `number`
 * its length, so TOKENS_LIMIT unit=3 number=5 is the 5-hour prompt window.
 *
 * Footer:  "⚡72% · 4h12m"   (5h window remaining, reset countdown)
 * /zai-quota: full breakdown incl. monthly tool-call bucket and per-model usage
 *
 * Config (env):
 *   ZAI_API_KEY | Z_AI_API_KEY  API key; overrides Pi's stored credential.
 *                                Default: the `zai` provider key from Pi's auth
 *                                store (~/.pi/agent/auth.json), via ctx.modelRegistry,
 *                                so placed/headless children of this Pi show quota too.
 *   ZAI_QUOTA_URL               override endpoint (default above)
 *   ZAI_QUOTA_REFRESH_MS        poll interval (default 5 min)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface QuotaLimit {
	type: string;
	unit?: number;
	number?: number;
	usage?: number;
	currentValue?: number;
	remaining?: number;
	percentage?: number;
	nextResetTime?: number;
	usageDetails?: { modelCode: string; usage: number }[];
}

interface QuotaResponse {
	code: number;
	msg?: string;
	data?: { level?: string; limits?: QuotaLimit[] };
}

const DEFAULT_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
const DEFAULT_REFRESH_MS = 5 * 60_000;
const STATUS_KEY = "zai-quota";

function env(name: string): string | undefined {
	const v = process.env[name]?.trim();
	return v ? v : undefined;
}

function remainingPct(limit: QuotaLimit): number | null {
	if (typeof limit.percentage === "number" && Number.isFinite(limit.percentage)) {
		return Math.max(0, 100 - limit.percentage);
	}
	return null;
}

function windowLabel(limit: QuotaLimit): string {
	const unit = limit.unit === 3 ? "h" : limit.unit === 4 ? "d" : limit.unit === 5 ? "mo" : `u${limit.unit ?? "?"}`;
	return `${limit.number ?? "?"}${unit}`;
}

function formatDuration(ms: number): string {
	if (ms <= 0) return "now";
	const m = Math.round(ms / 60_000);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function formatResetTime(ms: number): string {
	return new Date(ms).toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

function pickLimits(limits: QuotaLimit[]): { fiveHour?: QuotaLimit; tools?: QuotaLimit } {
	// 5-hour prompt window first, then the monthly tool-call bucket.
	const fiveHour = limits.find((l) => l.type === "TOKENS_LIMIT" && l.unit === 3 && l.number === 5);
	const tools =
		limits.find((l) => l.type === "TIME_LIMIT" && l.unit === 5) ?? limits.find((l) => l.type === "TIME_LIMIT");
	return { fiveHour, tools };
}

/** A minimal slice of the extension context: the model registry resolves provider credentials from Pi's auth store. */
interface AuthContext {
	modelRegistry?: { getProviderAuth(provider: string): Promise<{ auth?: { apiKey?: string } } | undefined> };
}

/** Env wins (explicit override); otherwise the key Pi itself uses for the `zai` provider. */
async function resolveKey(ctx: AuthContext): Promise<string | undefined> {
	const fromEnv = env("ZAI_API_KEY") ?? env("Z_AI_API_KEY");
	if (fromEnv) return fromEnv;
	try {
		return (await ctx.modelRegistry?.getProviderAuth("zai"))?.auth?.apiKey?.trim() || undefined;
	} catch {
		return undefined;
	}
}

async function fetchQuota(ctx: AuthContext): Promise<{ level: string | null; limits: QuotaLimit[] }> {
	const key = await resolveKey(ctx);
	if (!key) throw new Error("no Z.ai key (env ZAI_API_KEY or Pi's stored zai credential)");
	const url = env("ZAI_QUOTA_URL") ?? DEFAULT_URL;
	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${key}` },
		signal: AbortSignal.timeout(15_000),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const body = (await res.json()) as QuotaResponse;
	if (body.code !== 200 && body.code !== 0) throw new Error(body.msg ?? `code ${body.code}`);
	if (!body.data?.limits) throw new Error("unexpected response");
	return { level: body.data.level ?? null, limits: body.data.limits };
}

function bar(pct: number, width = 10): string {
	const filled = Math.round((Math.min(100, Math.max(0, pct)) / 100) * width);
	return "█".repeat(filled) + "░".repeat(width - filled);
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let snapshot: { level: string | null; limits: QuotaLimit[]; at: number } | undefined;
	let error: string | undefined;

	const render = (ctx: { ui: { setStatus(key: string, text: string | undefined): void; theme: { fg(color: string, text: string): string } } }) => {
		const theme = ctx.ui.theme;
		if (error) {
			ctx.ui.setStatus(STATUS_KEY, theme.fg("error", `⚡quota: ${error}`));
			return;
		}
		if (!snapshot) {
			ctx.ui.setStatus(STATUS_KEY, theme.fg("dim", "⚡quota…"));
			return;
		}
		const { fiveHour, tools } = pickLimits(snapshot.limits);
		if (!fiveHour) {
			ctx.ui.setStatus(STATUS_KEY, theme.fg("dim", "⚡no plan"));
			return;
		}
		const pct = remainingPct(fiveHour) ?? 0;
		const color = pct > 50 ? "success" : pct > 20 ? "warning" : "error";
		const reset = fiveHour.nextResetTime ? ` · ${formatDuration(fiveHour.nextResetTime - Date.now())}` : "";
		ctx.ui.setStatus(STATUS_KEY, theme.fg(color, `⚡${Math.round(pct)}%`) + theme.fg("dim", reset));
	};

	const refresh = async (ctx: Parameters<typeof render>[0] & AuthContext) => {
		try {
			const q = await fetchQuota(ctx);
			snapshot = { ...q, at: Date.now() };
			error = undefined;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
		render(ctx);
	};

	const report = (ctx: { ui: { notify(text: string, type: "info" | "warning" | "error"): void } }) => {
		if (!snapshot) {
			ctx.ui.notify(error ? `Z.ai quota: ${error}` : "Z.ai quota: no data yet", "warning");
			return;
		}
		const lines: string[] = [];
		if (snapshot.level) lines.push(`Plan: GLM Coding ${snapshot.level}`);
		for (const l of snapshot.limits) {
			const pct = remainingPct(l);
			const name = l.type === "TOKENS_LIMIT" ? `${windowLabel(l)} prompt window` : `${windowLabel(l)} ${l.type.toLowerCase().replace("_limit", "")}`;
			const reset = l.nextResetTime ? ` · resets ${formatResetTime(l.nextResetTime)}` : "";
			if (pct !== null) lines.push(`${name}: ${bar(pct)} ${Math.round(pct)}% left${reset}`);
			else lines.push(`${name}: ${l.remaining ?? l.currentValue ?? "?"}/${l.number ?? "?"}${reset}`);
			if (l.usageDetails?.length) {
				for (const d of l.usageDetails) lines.push(`  ${d.modelCode}: ${d.usage}`);
			}
		}
		lines.push(`(fetched ${new Date(snapshot.at).toLocaleTimeString()})`);
		ctx.ui.notify(lines.join("\n"), "info");
	};

	pi.on("session_start", async (_event, ctx) => {
		await refresh(ctx);
		timer = setInterval(() => void refresh(ctx), Number(env("ZAI_QUOTA_REFRESH_MS") ?? DEFAULT_REFRESH_MS));
		ticker = setInterval(() => render(ctx), 60_000);
	});

	pi.on("session_shutdown", async () => {
		if (timer) clearInterval(timer);
		if (ticker) clearInterval(ticker);
		timer = ticker = undefined;
	});

	pi.registerCommand("zai-quota", {
		description: "Show Z.ai coding plan quota (add `refresh` to re-fetch)",
		handler: async (args, ctx) => {
			if (args.trim() === "refresh") await refresh(ctx);
			report(ctx);
		},
	});
}
