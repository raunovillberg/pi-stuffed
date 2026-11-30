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
 *   msUntilReset and resetsIn, so a session can time a resume after the
 *   5-hour prompt window resets instead of guessing. `autoResume` tells
 *   whether the automatic wake below is armed (then ending a turn is safe).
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
 *
 * Auto-resume: a deterministic wake after the 5-hour window resets, no model
 * involved. Enabled by settings `zaiQuota.autoResume: true` (optional
 * `.resumeDelayMs`, `.lowPct`; env ZAI_QUOTA_RESUME_DELAY_MS / ZAI_QUOTA_LOW_PCT
 * override both). One timer per window, armed when
 *   • the poll shows the window ≤ lowPct left (5) while this session ran a
 *     turn in the last 2 h — quota is shared by every session on the key, so a
 *     child spending it shows up as this session's own number — or
 *   • a run of this session ends on an HTTP 429 (status only, never error text).
 * It fires at nextResetTime + delay (3 min): re-reads the quota, re-arms (at
 * most 3 times) if the window is still spent, otherwise injects one fixed
 * message that starts a turn. The arm is persisted in the session, so a reload
 * or restart re-arms it and a restart after the fire time wakes at once.
 * Placed pi-subagents children never self-wake: the orchestrator resumes them.
 * `/zai-quota arm test` rehearses the wake. Emits process event "pi:attention"
 * (kinds quota-cap / quota-low / quota-stall / quota-resume) for discord-notify.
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

/** What this extension needs from a Pi context; every handler's ctx satisfies it. */
interface SessionCtx extends AuthContext {
	cwd?: string;
	ui: {
		setStatus(key: string, text: string | undefined): void;
		notify(text: string, type: "info" | "warning" | "error"): void;
		theme: { fg(color: string, text: string): string };
	};
	sessionManager: { getBranch(): ResumeEntryLike[] };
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

// ---------------------------------------------------------------------------------------
// Auto-resume
// ---------------------------------------------------------------------------------------

/** Settings that turn auto-resume on; `undefined` means off. */
export interface ResumeSettings {
	delayMs: number;
	lowPct: number;
}

/** The session's 5-hour window as the resume logic sees it: share left, and when it resets (epoch ms). */
export interface ResumeWindow {
	pct: number;
	resetAt: number;
}

/** One armed timer. Persisted in the session as it is, so a reload or restart can re-arm it. */
export interface Armed {
	resetAt: number;
	fireAt: number;
	lowPct: number;
	armedAt: number;
	rearms: number;
	reason: "low" | "cap" | "test";
}

/** Announced on `process` as "pi:attention" (with `cwd` added) for discord-notify. */
export type ResumeAttention =
	| { kind: "quota-cap"; remainingPct: number | null; resetAt: number | null; fireAt: number | null }
	| { kind: "quota-low"; remainingPct: number | null; fireAt: number }
	| { kind: "quota-stall"; remainingPct: number | null; fireAt: number | null; rearms: number; gaveUp: boolean }
	| { kind: "quota-resume"; remainingPct: number | null };

export interface ResumeDeps {
	now(): number;
	/** The effective settings; `undefined` turns everything off. */
	settings(): ResumeSettings | undefined;
	/** The current 5-hour window from the cached snapshot, if known. */
	window(): ResumeWindow | undefined;
	/** Re-fetch the quota now. */
	refresh(): Promise<void>;
	notify(text: string, type: "info" | "warning"): void;
	/** Durable session entry; survives reload and restart. */
	persist(customType: string, data: unknown): void;
	/** Inject the wake-up message: starts a turn when idle, follows up otherwise. */
	wake(text: string, details: Record<string, unknown>): void | Promise<void>;
	attention(event: ResumeAttention): void;
	/** Timers; tests drive a manual queue. Defaults to the real ones. */
	timers?: ResumeTimers;
}

export interface ResumeTimers {
	set(callback: () => void | Promise<void>, ms: number): unknown;
	clear(handle: unknown): void;
}

const realTimers: ResumeTimers = {
	set: (callback, ms) => setTimeout(callback, ms),
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The session-entry fields the restore reads. */
export interface ResumeEntryLike {
	type: string;
	customType?: string;
	data?: unknown;
	timestamp?: string;
}

export const ARMED_ENTRY = "zai-quota-resume-armed";
export const FIRED_ENTRY = "zai-quota-resume-fired";
export const CANCELLED_ENTRY = "zai-quota-resume-cancelled";
/** A session whose last turn is older than this has nothing to resume: no wake. */
export const ACTIVE_WITHIN_MS = 2 * 60 * 60_000;
export const MAX_REARMS = 3;
/** A run counts as capped when it ended within this time of a 429. */
const CAP_WINDOW_MS = 10 * 60_000;
const DEFAULT_DELAY_MS = 3 * 60_000;
const DEFAULT_LOW_PCT = 5;

function nonNegativeNumber(value: unknown, fallback: number): number {
	const n = typeof value === "string" ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** `settings.zaiQuota` as the resume logic needs it; off unless `autoResume` is exactly true. */
export function resolveResumeSettings(raw: unknown, env: NodeJS.ProcessEnv = process.env): ResumeSettings | undefined {
	const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	if (source.autoResume !== true) return undefined;
	// pi-subagents marks every placed child Pi (Herdr / Herdr Core / Rex panes) with these;
	// only a session that dispatches wakes itself.
	if (env.PI_SUBAGENTS_HERDR_BRIDGE === "1" || !!env.PI_SUBAGENTS_HERDR_RUN_ID) return undefined;
	return {
		delayMs: nonNegativeNumber(env.ZAI_QUOTA_RESUME_DELAY_MS ?? source.resumeDelayMs, DEFAULT_DELAY_MS),
		lowPct: Math.min(100, nonNegativeNumber(env.ZAI_QUOTA_LOW_PCT ?? source.lowPct, DEFAULT_LOW_PCT)),
	};
}

function wakeText(fired: Armed | undefined, pct: number | null): string {
	const left = pct === null ? "quota unreadable" : `${pct}% left`;
	const origin =
		!fired || fired.reason === "cap"
			? `A run of this session was stopped by the quota cap${fired ? ` at ${formatResetTime(fired.armedAt)}` : ""}.`
			: fired.reason === "test"
				? "This is a test wake-up (/zai-quota arm test); nothing was stopped."
				: `The window ran low at ${formatResetTime(fired.armedAt)} while this session was active.`;
	const tail = fired?.reason === "test" ? "Reply with one line confirming the wake-up." : "Resume what the cap stopped, following your usual wake-up routine.";
	return `Automatic wake-up from the zai-quota extension: the Z.ai 5-hour quota window has reset (${left}). ${origin} ${tail}`;
}

export function createAutoResume(deps: ResumeDeps) {
	const timers = deps.timers ?? realTimers;
	let armed: Armed | undefined;
	let timer: unknown;
	let firing = false;
	let lastAgentStart: number | undefined;
	let saw429At: number | undefined;
	let turnErrorAt: number | undefined;

	const clearTimer = () => {
		if (timer !== undefined) timers.clear(timer);
		timer = undefined;
	};

	const schedule = (next: Armed) => {
		armed = next;
		clearTimer();
		timer = timers.set(() => fire(), Math.max(0, next.fireAt - deps.now()));
	};

	/** One timer per window: an identical fire time is already armed. */
	const arm = (reason: Armed["reason"], rearms = 0): Armed | undefined => {
		const settings = deps.settings();
		const window = deps.window();
		if (!settings || !window) return undefined;
		const now = deps.now();
		const fireAt = Math.max(now + 1_000, window.resetAt + settings.delayMs);
		if (armed && armed.fireAt === fireAt) return armed;
		schedule({ resetAt: window.resetAt, fireAt, lowPct: window.pct, armedAt: now, rearms, reason });
		deps.persist(ARMED_ENTRY, armed);
		deps.notify(`⚡ quota ${Math.round(window.pct)}% left — auto-resume armed for ${formatResetTime(fireAt)}`, "info");
		return armed;
	};

	const cancel = () => {
		clearTimer();
		armed = undefined;
		deps.persist(CANCELLED_ENTRY, null);
		deps.notify("⚡ quota recovered — auto-resume cancelled", "info");
	};

	const fire = async () => {
		const fired = armed;
		armed = undefined;
		clearTimer();
		firing = true;
		try {
			await deps.refresh();
			const settings = deps.settings();
			if (!settings) return;
			const window = deps.window();
			if (window && window.pct <= settings.lowPct && window.resetAt > deps.now()) {
				// Still spent, with a later reset to wait for: re-arm, a bounded number of times.
				const again = fired && fired.rearms < MAX_REARMS ? arm(fired.reason, fired.rearms + 1) : undefined;
				deps.attention({ kind: "quota-stall", remainingPct: window.pct, fireAt: again?.fireAt ?? null, rearms: fired?.rearms ?? 0, gaveUp: !again });
				return;
			}
			const pct = window ? Math.round(window.pct) : null;
			const fireAt = fired?.fireAt ?? deps.now();
			deps.persist(FIRED_ENTRY, { fireAt, remainingPct: pct });
			deps.attention({ kind: "quota-resume", remainingPct: pct });
			await deps.wake(wakeText(fired, pct), { fireAt, reason: fired?.reason ?? "cap", remainingPct: pct });
		} catch (e) {
			// A failed wake must surface, not crash the session on a timer.
			deps.notify(`⚡ auto-resume: ${e instanceof Error ? e.message : String(e)}`, "warning");
		} finally {
			firing = false;
		}
	};

	const api = {
		state(): Armed | undefined {
			return armed;
		},
		onAgentStart() {
			lastAgentStart = deps.now();
		},
		onProviderResponse(status: number) {
			if (status === 429) saw429At = deps.now();
		},
		onTurnEnd(outcome: string) {
			turnErrorAt = outcome === "error" ? deps.now() : undefined;
		},
		/** The final boundary after Pi's own retries: a 429 that ended the run is the cap, whatever the error text says. */
		async onSettled(aborted: boolean) {
			const now = deps.now();
			const capped = !aborted && turnErrorAt !== undefined && saw429At !== undefined && now - saw429At <= CAP_WINDOW_MS;
			turnErrorAt = undefined;
			if (!capped) return;
			await deps.refresh();
			const window = deps.window();
			const next = deps.settings() ? arm("cap") : undefined;
			deps.attention({ kind: "quota-cap", remainingPct: window?.pct ?? null, resetAt: window?.resetAt ?? null, fireAt: next?.fireAt ?? null });
		},
		/** After every successful poll: arm on a spent window; cancel one that recovered before its reset. */
		onSnapshot() {
			if (firing) return;
			const settings = deps.settings();
			const window = deps.window();
			if (!settings || !window) return;
			const now = deps.now();
			if (armed) {
				// Only the same window refilling before its reset is a recovery; a different reset time is a new window.
				if (armed.reason !== "test" && window.resetAt === armed.resetAt && window.pct > settings.lowPct && now < armed.resetAt) cancel();
				return;
			}
			if (window.pct > settings.lowPct || window.resetAt <= now) return;
			if (lastAgentStart === undefined || now - lastAgentStart > ACTIVE_WITHIN_MS) return;
			const next = arm("low");
			if (next) deps.attention({ kind: "quota-low", remainingPct: window.pct, fireAt: next.fireAt });
		},
		/** Re-arm from the session's persisted entries (reload, restart); a fire time already past fires now. */
		restore(entries: ResumeEntryLike[]) {
			let pending: Armed | undefined;
			for (const entry of entries) {
				if (entry.type !== "custom") continue;
				if (entry.customType === ARMED_ENTRY) pending = entry.data as Armed;
				else if (entry.customType === FIRED_ENTRY || entry.customType === CANCELLED_ENTRY) pending = undefined;
			}
			for (let i = entries.length - 1; i >= 0; i--) {
				const at = Date.parse(entries[i].timestamp ?? "");
				if (entries[i].type === "message" && Number.isFinite(at)) {
					lastAgentStart = at;
					break;
				}
			}
			if (!pending || !Number.isFinite(pending.fireAt) || !deps.settings()) {
				// Nothing pending: the entries may still show a spent window and a recent turn.
				api.onSnapshot();
				return;
			}
			if (pending.fireAt > deps.now()) {
				schedule(pending);
				deps.notify(`⚡ auto-resume re-armed for ${formatResetTime(pending.fireAt)}`, "info");
			} else {
				// The process was down at the fire time: wake now (the refresh decides whether the window is really back).
				armed = pending;
				void fire();
			}
		},
		/** Rehearse the wake: fire after the configured delay, whatever the quota says. */
		armTest(): number | undefined {
			const settings = deps.settings();
			if (!settings) return undefined;
			const now = deps.now();
			const test: Armed = { resetAt: now - 1, fireAt: now + settings.delayMs, lowPct: deps.window()?.pct ?? 0, armedAt: now, rearms: 0, reason: "test" };
			schedule(test);
			deps.persist(ARMED_ENTRY, test);
			deps.notify(`⚡ auto-resume test armed for ${formatResetTime(test.fireAt)}`, "info");
			return test.fireAt;
		},
		shutdown() {
			clearTimer();
			armed = undefined;
			firing = false;
		},
	};
	return api;
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let snapshot: { level: string | null; limits: QuotaLimit[]; at: number } | undefined;
	let error: string | undefined;
	/** The latest extension context (session_start fires again on /reload; older contexts are invalid then). */
	let latestCtx: SessionCtx | undefined;

	const render = (ctx: Pick<SessionCtx, "ui">) => {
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

	const refresh = async (ctx: SessionCtx, force = false) => {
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
		resume?.onSnapshot();
	};

	const resumeSettings = () => resolveResumeSettings((pi.getSettings() as unknown as Record<string, unknown>).zaiQuota);

	const fiveHourWindow = (): ResumeWindow | undefined => {
		const fiveHour = snapshot && pickLimits(snapshot.limits).fiveHour;
		if (!fiveHour?.nextResetTime) return undefined;
		const pct = remainingPct(fiveHour);
		return pct === null ? undefined : { pct, resetAt: fiveHour.nextResetTime };
	};

	const notify = (text: string, type: "info" | "warning") => {
		try {
			latestCtx?.ui.notify(text, type);
		} catch {
			// a context invalidated by /reload: the next one shows the next notice
		}
	};

	/** Deterministic wake after the 5-hour window resets (see the header). */
	const resume = createAutoResume({
		now: Date.now,
		settings: resumeSettings,
		window: fiveHourWindow,
		refresh: async () => {
			if (latestCtx) await refresh(latestCtx, true);
		},
		notify,
		persist: (customType, data) => pi.appendEntry(customType, data),
		wake: (text, details) => {
			pi.sendMessage({ customType: "zai-quota-resume", content: text, display: true, details }, { triggerTurn: true, deliverAs: "followUp" });
		},
		attention: (event) => {
			(process as unknown as NodeJS.EventEmitter).emit("pi:attention", { cwd: latestCtx?.cwd ?? process.cwd(), ...event });
		},
	});

	/** Model- and user-facing view of the auto-resume state. */
	const resumeView = () => {
		const settings = resumeSettings();
		const state = resume.state();
		return {
			enabled: !!settings,
			lowPct: settings?.lowPct ?? null,
			delayMs: settings?.delayMs ?? null,
			armed: state
				? { reason: state.reason, fireAt: new Date(state.fireAt).toISOString(), firesIn: formatDuration(state.fireAt - Date.now()), rearms: state.rearms }
				: null,
		};
	};

	const report = (ctx: Pick<SessionCtx, "ui">) => {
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
		const view = resumeView();
		lines.push(
			!view.enabled
				? "Auto-resume: off (settings zaiQuota.autoResume)"
				: view.armed
					? `Auto-resume: armed for ${formatResetTime(Date.parse(view.armed.fireAt))} (${view.armed.reason})`
					: "Auto-resume: on, not armed",
		);
		ctx.ui.notify(lines.join("\n"), "info");
	};

	pi.on("session_start", async (_event, ctx) => {
		latestCtx = ctx;
		await refresh(ctx);
		timer = setInterval(() => void refresh(ctx), jitteredInterval(Number(env("ZAI_QUOTA_REFRESH_MS") ?? DEFAULT_REFRESH_MS)));
		ticker = setInterval(() => render(ctx), 60_000);
		resume.restore(ctx.sessionManager.getBranch());
	});

	pi.on("session_shutdown", async () => {
		if (timer) clearInterval(timer);
		if (ticker) clearInterval(ticker);
		timer = ticker = undefined;
		latestCtx = undefined;
		resume.shutdown();
	});

	pi.on("agent_start", async () => resume.onAgentStart());
	pi.on("after_provider_response", async (event) => resume.onProviderResponse(event.status));
	pi.on("turn_end", async (event) => resume.onTurnEnd(event.outcome));
	pi.on("agent_settled", async (event) => resume.onSettled(event.aborted));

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
		return { ok: true as const, planLevel: snapshot.level, fetchedAt: new Date(snapshot.at).toISOString(), ageMs: now - snapshot.at, fiveHourWindow: fiveHour, windows, autoResume: resumeView() };
	};

	pi.registerTool({
		name: "zai_quota",
		label: "Z.ai quota",
		description:
			"Read the Z.ai coding-plan quota snapshot this session's ⚡ footer already holds. Served from cache (polls every few minutes), so it costs no API call unless refresh=true. " +
			"Use fiveHourWindow.nextResetAt (ISO) / msUntilReset / resetsIn to time a resume a few minutes after the 5-hour prompt window resets when the plan runs low, instead of guessing. " +
			"remainingPct is the share LEFT in each window. autoResume.armed is set when the extension's automatic wake after the reset is armed: then ending the turn is safe, nothing else needs scheduling.",
		promptSnippet: "zai_quota: cached Z.ai coding-plan quota incl. the 5h window's next reset time (refresh=true to re-fetch) and whether the automatic post-reset wake-up is armed",
		parameters: {
			type: "object",
			properties: { refresh: { type: "boolean", description: "Re-fetch from Z.ai now instead of returning the cached snapshot." } },
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const refreshNow = (params as { refresh?: boolean }).refresh === true;
			if (refreshNow || !snapshot) await refresh(ctx as unknown as SessionCtx, refreshNow);
			const view = snapshotView();
			return { content: [{ type: "text", text: JSON.stringify(view, null, 2) }], details: view };
		},
	});

	pi.registerCommand("zai-quota", {
		description: "Show Z.ai coding-plan quota (`refresh` to re-fetch, `arm test` to rehearse the auto-resume wake)",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "refresh") await refresh(ctx, true);
			if (arg === "arm test") {
				const fireAt = resume.armTest();
				if (fireAt === undefined) ctx.ui.notify("Auto-resume is off (settings zaiQuota.autoResume)", "warning");
			}
			report(ctx);
		},
	});
}
