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
 * zai_quota tool: the same snapshot for the model itself, from cache (no API
 *   call unless refresh=true) — each window carries nextResetAt (ISO),
 *   msUntilReset and resetsIn, so a session can schedule a resume after the
 *   5-hour prompt window resets instead of guessing.
 *
 * Config (env):
 *   ZAI_API_KEY | Z_AI_API_KEY  API key; fallback only. The `zai` key from Pi's
 *                                auth store (~/.pi/agent/auth.json) is used first, via
 *                                ctx.modelRegistry, so placed/headless children show
 *                                quota too and the footer tracks the key the model
 *                                calls actually use.
 *   ZAI_QUOTA_URL               override endpoint (default above)
 *   ZAI_QUOTA_REFRESH_MS        poll interval (default 5 min)
 *
 * The last response is cached at <agent dir>/zai-quota-cache.json, scoped by a
 * hash of the key, so every Pi session on this machine shares one fetch per
 * interval and a new session renders at once. ZAI_QUOTA_CACHE=0 disables it.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
	success?: boolean;
	data?: { level?: string; limits?: QuotaLimit[] };
}

const DEFAULT_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
const DEFAULT_REFRESH_MS = 5 * 60_000;
const STATUS_KEY = "zai-quota";
const CACHE_VERSION = 1;

interface QuotaSnapshot { level: string | null; limits: QuotaLimit[]; at: number }
interface CacheFile { version: 1; keyHash: string; snapshot: QuotaSnapshot }

/** Where the extension keeps its state; PI_CODING_AGENT_DIR overrides Pi's default agent dir. */
function cachePath(): string {
	return path.join(process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent"), "zai-quota-cache.json");
}

function cacheEnabled(): boolean {
	return env("ZAI_QUOTA_CACHE") !== "0";
}

function keyHash(key: string): string {
	return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** A cache older than this is ignored even for stale-while-revalidate. */
const MAX_STALE_MS = 60 * 60_000;
/** Concurrent sessions that all find the cache stale wait a random slice of this before fetching, then re-read it. */
const FETCH_JITTER_MS = 1_500;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sessions started together would otherwise tick and fetch in lockstep forever;
 * each session spreads its interval by ±15% so they drift apart.
 */
function jitteredInterval(baseMs: number): number {
	return Math.round(baseMs * (1 + (Math.random() * 0.3 - 0.15)));
}

/** Fresh within one poll interval; stale (served while revalidating) up to MAX_STALE_MS; absent otherwise. */
function readSharedCache(hash: string, maxAgeMs: number): { snapshot: QuotaSnapshot; fresh: boolean } | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(cachePath(), "utf8")) as Partial<CacheFile>;
		if (parsed.version !== CACHE_VERSION || parsed.keyHash !== hash || !parsed.snapshot || !Array.isArray(parsed.snapshot.limits)) return undefined;
		const age = Date.now() - parsed.snapshot.at;
		if (!Number.isFinite(age) || age < 0 || age >= MAX_STALE_MS) return undefined;
		return { snapshot: parsed.snapshot, fresh: age < maxAgeMs };
	} catch {
		return undefined;
	}
}

/** A fetch in progress, as { pid, at }; older than LOCK_TTL_MS means the fetcher died and the lock is ignored. */
const LOCK_TTL_MS = 20_000;
/** How long a session that found someone else fetching waits for the shared result before fetching itself. */
const LOCK_WAIT_MS = 10_000;

function lockPath(): string {
	return `${cachePath()}.lock`;
}

function readLock(): boolean {
	try {
		const parsed = JSON.parse(fs.readFileSync(lockPath(), "utf8")) as { at?: unknown };
		const age = Date.now() - Number(parsed.at);
		return Number.isFinite(age) && age >= 0 && age < LOCK_TTL_MS;
	} catch {
		return false;
	}
}

function writeLock(): void {
	try { fs.writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, at: Date.now() })); } catch { /* the lock is an optimization */ }
}

function clearLock(): void {
	try { fs.unlinkSync(lockPath()); } catch { /* ignore */ }
}

/** Best-effort atomic write; a failed write only costs another fetch. */
function writeSharedCache(hash: string, snapshot: QuotaSnapshot): void {
	const file = cachePath();
	try {
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, keyHash: hash, snapshot } satisfies CacheFile));
		fs.renameSync(tmp, file);
	} catch {
		// ignore: the cache is an optimization
	}
}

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

/**
 * Pi's stored `zai` credential comes first, so the footer tracks the key the session's model
 * calls are actually making (a stale exported ZAI_API_KEY in a long-lived process then cannot
 * show a false "revoked" state). Env ZAI_API_KEY / Z_AI_API_KEY is the fallback for sessions
 * with no stored credential, e.g. a child whose Pi profile has none.
 */
async function resolveKey(ctx: AuthContext): Promise<string | undefined> {
	try {
		const stored = (await ctx.modelRegistry?.getProviderAuth("zai"))?.auth?.apiKey?.trim();
		if (stored) return stored;
	} catch {
		// fall through to the environment
	}
	return env("ZAI_API_KEY") ?? env("Z_AI_API_KEY");
}

/** Z.ai replies HTTP 200 with `{ code, msg, success:false }` and a Chinese `msg`; turn that into something an English reader can act on. */
function explainQuotaError(body: QuotaResponse, httpStatus: number): string {
	const code = body.code;
	// Observed codes only; anything else falls through to a generic, still-English message.
	const known: Record<number, string> = {
		1000: "authentication failed: the Z.ai key was rejected (revoked, invalid, or wrong plan) — update ~/.pi/agent/auth.json or ZAI_API_KEY",
	};
	const latin = body.msg && /^[\x20-\x7e]*$/u.test(body.msg);
	const detail = latin && body.msg ? body.msg.replace(/[。.!]+$/u, "") : undefined;
	return known[code] ?? (detail ? `Z.ai error ${code}: ${detail}` : `Z.ai error ${code}${body.msg ? " (non-English message suppressed)" : ""}`);
}

function explainHttpError(status: number): string {
	if (status === 401 || status === 403) return `HTTP ${status}: the Z.ai key was rejected (revoked, invalid, or wrong plan) — update ~/.pi/agent/auth.json or ZAI_API_KEY`;
	if (status === 429) return `HTTP 429: rate limited by the quota endpoint; it will recover`;
	if (status >= 500) return `HTTP ${status}: Z.ai quota endpoint is unavailable; it will recover`;
	return `HTTP ${status} from the quota endpoint`;
}

async function fetchQuotaWith(key: string): Promise<{ level: string | null; limits: QuotaLimit[] }> {
	const url = env("ZAI_QUOTA_URL") ?? DEFAULT_URL;
	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${key}` },
		signal: AbortSignal.timeout(15_000),
	});
	if (!res.ok) throw new Error(explainHttpError(res.status));
	const body = (await res.json()) as QuotaResponse;
	if (body.success === false || (body.code !== 200 && body.code !== 0)) throw new Error(explainQuotaError(body, res.status));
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

	const refresh = async (ctx: Parameters<typeof render>[0] & AuthContext, force = false) => {
		try {
			const key = await resolveKey(ctx);
			if (!key) throw new Error("no Z.ai key (env ZAI_API_KEY or Pi's stored zai credential)");
			const intervalMs = Number(env("ZAI_QUOTA_REFRESH_MS") ?? DEFAULT_REFRESH_MS);
			const hash = keyHash(key);
			const useCache = cacheEnabled() && !force;
			if (useCache) {
				const cached = readSharedCache(hash, intervalMs);
				if (cached?.fresh) {
					snapshot = cached.snapshot;
					error = undefined;
					return;
				}
				// Stale-while-revalidate: show the stale number now, and let only one of several
				// simultaneous sessions fetch by waiting a random slice and re-reading the cache.
				if (cached) snapshot = cached.snapshot;
				await sleep(Math.floor(Math.random() * FETCH_JITTER_MS));
				const rechecked = readSharedCache(hash, intervalMs);
				if (rechecked?.fresh) {
					snapshot = rechecked.snapshot;
					error = undefined;
					return;
				}
				// Someone else is fetching (a cold start has no cache to re-read yet): wait for their result.
				const deadline = Date.now() + LOCK_WAIT_MS;
				while (readLock() && Date.now() < deadline) {
					await sleep(200);
					const theirs = readSharedCache(hash, intervalMs);
					if (theirs?.fresh) {
						snapshot = theirs.snapshot;
						error = undefined;
						return;
					}
				}
			}
			if (cacheEnabled()) writeLock();
			try {
				snapshot = { ...(await fetchQuotaWith(key)), at: Date.now() };
				if (cacheEnabled()) writeSharedCache(hash, snapshot);
			} finally {
				if (cacheEnabled()) clearLock();
			}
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
		timer = setInterval(() => void refresh(ctx), jitteredInterval(Number(env("ZAI_QUOTA_REFRESH_MS") ?? DEFAULT_REFRESH_MS)));
		ticker = setInterval(() => render(ctx), 60_000);
	});

	pi.on("session_shutdown", async () => {
		if (timer) clearInterval(timer);
		if (ticker) clearInterval(ticker);
		timer = ticker = undefined;
	});

	/** Model-facing view of the cached snapshot: numbers and ISO times first, no bars. */
	const snapshotView = () => {
		if (error) return { ok: false as const, error };
		if (!snapshot) return { ok: false as const, error: "no snapshot yet; call again with refresh: true" };
		const now = Date.now();
		const windows = snapshot.limits.map((limit) => {
			const remaining = remainingPct(limit);
			const kind = limit.type === "TOKENS_LIMIT" ? `${windowLabel(limit)} prompt window` : `${windowLabel(limit)} ${limit.type.toLowerCase().replace(/_limit$/, "")}`;
			return {
				kind,
				type: limit.type,
				unit: limit.unit,
				number: limit.number,
				remainingPct: remaining,
				...(remaining === null ? { remaining: limit.remaining ?? limit.currentValue ?? null } : {}),
				nextResetAt: limit.nextResetTime ? new Date(limit.nextResetTime).toISOString() : null,
				msUntilReset: limit.nextResetTime ? Math.max(0, limit.nextResetTime - now) : null,
				resetsIn: limit.nextResetTime ? formatDuration(limit.nextResetTime - now) : null,
			};
		});
		const fiveHour = windows.find((w) => w.type === "TOKENS_LIMIT" && w.unit === 3 && w.number === 5) ?? null;
		return { ok: true as const, planLevel: snapshot.level, fetchedAt: new Date(snapshot.at).toISOString(), ageMs: now - snapshot.at, fiveHourWindow: fiveHour, windows };
	};

	pi.registerTool({
		name: "zai_quota",
		label: "Z.ai quota",
		description:
			"Read the Z.ai coding-plan quota snapshot this session's ⚡ footer already holds. Served from cache (polls every few minutes), so it costs no API call unless refresh=true. " +
			"Use fiveHourWindow.nextResetAt (ISO) / msUntilReset / resetsIn to time a resume a few minutes after the 5-hour prompt window resets when the plan runs low, instead of guessing. " +
			"remainingPct is the share LEFT in each window.",
		promptSnippet: "zai_quota: cached Z.ai coding-plan quota incl. the 5h window's next reset time (refresh=true to re-fetch)",
		parameters: {
			type: "object",
			properties: { refresh: { type: "boolean", description: "Re-fetch from Z.ai now instead of returning the cached snapshot." } },
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const refreshNow = (params as { refresh?: boolean }).refresh === true;
			if (refreshNow || !snapshot) await refresh(ctx as Parameters<typeof refresh>[0], refreshNow);
			const view = snapshotView();
			return { content: [{ type: "text", text: JSON.stringify(view, null, 2) }], details: view };
		},
	});

	pi.registerCommand("zai-quota", {
		description: "Show Z.ai coding plan quota (add `refresh` to re-fetch)",
		handler: async (args, ctx) => {
			if (args.trim() === "refresh") await refresh(ctx, true);
			report(ctx);
		},
	});
}
