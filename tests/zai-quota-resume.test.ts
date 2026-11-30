// Auto-resume state machine of extensions/zai-quota.ts: fake clock, manual timers, injected effects.
// Run: node --experimental-strip-types --test tests/zai-quota-resume.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ACTIVE_WITHIN_MS,
	ARMED_ENTRY,
	CANCELLED_ENTRY,
	createAutoResume,
	FIRED_ENTRY,
	MAX_REARMS,
	resolveResumeSettings,
	type Armed,
	type ResumeAttention,
	type ResumeDeps,
	type ResumeEntryLike,
	type ResumeSettings,
	type ResumeWindow,
} from "../extensions/zai-quota.ts";

const ON: ResumeSettings = { delayMs: 15, lowPct: 5 };
const T0 = Date.parse("2026-11-30T10:00:00Z");
/** A window with the given share left that resets `minutes` from T0 (negative: already reset). */
const windowIn = (pct: number, minutes = 30): ResumeWindow => ({ pct, resetAt: T0 + minutes * 60_000 });

function harness(options: { settings?: ResumeSettings | null; window?: ResumeWindow | undefined; wake?: ResumeDeps["wake"] } = {}) {
	let now = T0;
	let settings = options.settings === null ? undefined : (options.settings ?? ON);
	let window = options.window;
	const wakes: { text: string; details: Record<string, unknown> }[] = [];
	const persisted: { type: string; data: unknown }[] = [];
	const attentions: ResumeAttention[] = [];
	const notices: string[] = [];
	let nextHandle = 0;
	const queue = new Map<number, () => void | Promise<void>>();
	const deps: ResumeDeps = {
		now: () => now,
		settings: () => settings,
		window: () => window,
		refresh: async () => {},
		notify: (text) => void notices.push(text),
		persist: (type, data) => void persisted.push({ type, data }),
		wake: options.wake ?? ((text, details) => void wakes.push({ text, details })),
		attention: (event) => void attentions.push(event),
		timers: {
			set: (callback) => {
				queue.set(++nextHandle, callback);
				return nextHandle;
			},
			clear: (handle) => void queue.delete(handle as number),
		},
	};
	const resume = createAutoResume(deps);
	return {
		resume,
		wakes,
		persisted,
		attentions,
		notices,
		pendingTimers: () => queue.size,
		/** Runs every pending timer (the fire time is a detail of the fake clock). */
		flush: async () => {
			const due = [...queue.values()];
			queue.clear();
			for (const callback of due) await callback();
		},
		setWindow: (w: ResumeWindow | undefined) => void (window = w),
		setSettings: (s: ResumeSettings | null) => void (settings = s === null ? undefined : s),
		advance: (ms: number) => void (now += ms),
		/** Lets a fire that restore() started run to completion. */
		tick: () => new Promise<void>((resolve) => setImmediate(resolve)),
	};
}

test("settings: off unless autoResume is exactly true; env overrides; placed children never self-wake", () => {
	assert.equal(resolveResumeSettings(undefined, {}), undefined);
	assert.equal(resolveResumeSettings({ autoResume: "yes" }, {}), undefined);
	assert.deepEqual(resolveResumeSettings({ autoResume: true }, {}), { delayMs: 180_000, lowPct: 5 });
	assert.deepEqual(resolveResumeSettings({ autoResume: true, resumeDelayMs: 1000, lowPct: 9 }, {}), { delayMs: 1000, lowPct: 9 });
	assert.deepEqual(resolveResumeSettings({ autoResume: true, resumeDelayMs: "bogus", lowPct: 500 }, { ZAI_QUOTA_RESUME_DELAY_MS: "250" }), { delayMs: 250, lowPct: 100 });
	assert.equal(resolveResumeSettings({ autoResume: true }, { PI_SUBAGENTS_HERDR_BRIDGE: "1" }), undefined);
	assert.equal(resolveResumeSettings({ autoResume: true }, { PI_SUBAGENTS_HERDR_RUN_ID: "r1" }), undefined);
});

test("a spent window arms only after a recent turn, and fires at reset + delay with one wake", async () => {
	const h = harness({ window: windowIn(3, 180) }); // resets in 3 h: it outlives the 2 h advance below
	h.resume.onSnapshot();
	assert.equal(h.resume.state(), undefined, "no turn yet: nothing to resume");

	h.resume.onAgentStart();
	h.advance(ACTIVE_WITHIN_MS + 1);
	h.resume.onSnapshot();
	assert.equal(h.resume.state(), undefined, "last turn too old: nothing to resume");

	h.resume.onAgentStart();
	h.resume.onSnapshot();
	const armed = h.resume.state();
	assert.ok(armed);
	assert.equal(armed.fireAt, windowIn(3, 180).resetAt + ON.delayMs);
	assert.equal(armed.reason, "low");
	assert.deepEqual(h.persisted, [{ type: ARMED_ENTRY, data: armed }]);
	assert.deepEqual(h.attentions, [{ kind: "quota-low", remainingPct: 3, fireAt: armed.fireAt }]);
	assert.equal(h.pendingTimers(), 1);

	h.resume.onSnapshot();
	assert.equal(h.resume.state(), armed, "an identical fire time is already armed: no re-arm");
	assert.equal(h.persisted.length, 1);
	assert.equal(h.pendingTimers(), 1);

	// A poll right after the reset shows a fresh window; the wake must still happen.
	h.setWindow(windowIn(100, -1));
	h.resume.onSnapshot();
	assert.equal(h.resume.state(), armed, "a window that rolled over is not a recovery");

	await h.flush();
	assert.equal(h.wakes.length, 1);
	assert.match(h.wakes[0].text, /5-hour quota window has reset \(100% left\)/);
	assert.match(h.wakes[0].text, /ran low at .* while this session was active\. Resume what the cap stopped/);
	assert.equal(h.resume.state(), undefined);
	assert.equal(h.pendingTimers(), 0);
	assert.deepEqual(h.persisted.at(-1), { type: FIRED_ENTRY, data: { fireAt: armed.fireAt, remainingPct: 100 } });
	assert.deepEqual(h.attentions.at(-1), { kind: "quota-resume", remainingPct: 100 });
});

test("a window above the floor, or one whose reset has passed, never arms from the poll", () => {
	const h = harness({ window: windowIn(6) });
	h.resume.onAgentStart();
	h.resume.onSnapshot();
	assert.equal(h.resume.state(), undefined);
	h.setWindow(windowIn(1, -1));
	h.resume.onSnapshot();
	assert.equal(h.resume.state(), undefined);
});

test("a window that recovers before its reset cancels the arm", () => {
	const h = harness({ window: windowIn(2) });
	h.resume.onAgentStart();
	h.resume.onSnapshot();
	assert.ok(h.resume.state());
	h.setWindow(windowIn(40));
	h.resume.onSnapshot();
	assert.equal(h.resume.state(), undefined);
	assert.equal(h.pendingTimers(), 0);
	assert.deepEqual(h.persisted.map((p) => p.type), [ARMED_ENTRY, CANCELLED_ENTRY]);
});

test("still spent at fire time: re-arm for the later reset, at most MAX_REARMS times, then give up without waking", async () => {
	const h = harness({ window: windowIn(0, 0.5) }); // resets in 30 s: the first fire is due almost at once
	h.resume.onAgentStart();
	h.resume.onSnapshot();
	assert.ok(h.resume.state());
	for (let i = 1; i <= MAX_REARMS; i++) {
		h.setWindow(windowIn(0, 1)); // a later reset, still spent
		await h.flush();
		const again = h.resume.state();
		assert.ok(again, `re-arm ${i}`);
		assert.equal(again.rearms, i);
		assert.equal(again.fireAt, again.resetAt + ON.delayMs);
		assert.deepEqual(h.attentions.filter((a) => a.kind === "quota-stall").at(-1), { kind: "quota-stall", remainingPct: 0, fireAt: again.fireAt, rearms: i - 1, gaveUp: false });
	}
	h.setWindow(windowIn(0, 1));
	await h.flush();
	assert.equal(h.resume.state(), undefined);
	assert.equal(h.pendingTimers(), 0);
	assert.deepEqual(h.attentions.at(-1), { kind: "quota-stall", remainingPct: 0, fireAt: null, rearms: MAX_REARMS, gaveUp: true });
	assert.equal(h.wakes.length, 0);
});

test("cap: a run that ended on a 429 arms at once, without a recent turn, on status alone", async () => {
	const h = harness({ window: windowIn(1) });
	h.resume.onProviderResponse(429);
	h.resume.onTurnEnd("error");
	await h.resume.onSettled(false);
	const armed = h.resume.state();
	assert.ok(armed);
	assert.equal(armed.reason, "cap");
	assert.equal(armed.fireAt, windowIn(1).resetAt + ON.delayMs);
	assert.deepEqual(h.attentions, [{ kind: "quota-cap", remainingPct: 1, resetAt: windowIn(1).resetAt, fireAt: armed.fireAt }]);

	h.setWindow(windowIn(95, -1));
	await h.flush();
	assert.equal(h.wakes.length, 1);
	assert.match(h.wakes[0].text, /was stopped by the quota cap at .*\. Resume what the cap stopped/);
});

test("cap: aborted runs, non-error outcomes and errors without a 429 are not the cap", async () => {
	const h = harness({ window: windowIn(1) });
	await h.resume.onSettled(true);
	h.resume.onTurnEnd("error");
	await h.resume.onSettled(false);
	h.resume.onProviderResponse(429);
	h.resume.onTurnEnd("completed");
	await h.resume.onSettled(false);
	assert.equal(h.resume.state(), undefined);
	assert.equal(h.attentions.length, 0);
});

test("cap with auto-resume off: announced, not armed", async () => {
	const h = harness({ window: windowIn(1), settings: null });
	h.resume.onProviderResponse(429);
	h.resume.onTurnEnd("error");
	await h.resume.onSettled(false);
	assert.equal(h.resume.state(), undefined);
	assert.deepEqual(h.attentions, [{ kind: "quota-cap", remainingPct: 1, resetAt: windowIn(1).resetAt, fireAt: null }]);
});

test("restore: a pending arm re-arms; one whose fire time passed fires now; a fired or cancelled one does not", async () => {
	const pending: Armed = { resetAt: T0 + 30 * 60_000, fireAt: T0 + 30 * 60_000 + 15, lowPct: 2, armedAt: T0 - 60_000, rearms: 0, reason: "low" };
	const future = harness();
	future.resume.restore([{ type: "custom", customType: ARMED_ENTRY, data: pending }]);
	assert.equal(future.resume.state(), pending);
	assert.equal(future.pendingTimers(), 1);
	assert.equal(future.wakes.length, 0);
	future.resume.shutdown();
	assert.equal(future.pendingTimers(), 0, "shutdown drops the timer; session_start restores it");

	const overdue = harness({ window: windowIn(90, -1) });
	overdue.resume.restore([{ type: "custom", customType: ARMED_ENTRY, data: { ...pending, fireAt: T0 - 1000 } }]);
	assert.equal(overdue.wakes.length, 0, "the fire is asynchronous");
	await overdue.tick();
	assert.equal(overdue.wakes.length, 1, "the process was down at the fire time: wake at once");
	assert.equal(overdue.resume.state(), undefined);
	assert.equal(overdue.persisted.at(-1)?.type, FIRED_ENTRY);

	const closed = harness();
	closed.resume.restore([{ type: "custom", customType: ARMED_ENTRY, data: pending }, { type: "custom", customType: FIRED_ENTRY, data: {} }]);
	assert.equal(closed.resume.state(), undefined);
	closed.resume.restore([{ type: "custom", customType: ARMED_ENTRY, data: pending }, { type: "custom", customType: CANCELLED_ENTRY, data: null }]);
	assert.equal(closed.resume.state(), undefined);
	const off = harness({ settings: null });
	off.resume.restore([{ type: "custom", customType: ARMED_ENTRY, data: { ...pending, fireAt: T0 - 1000 } }]);
	await off.tick();
	assert.equal(off.wakes.length, 0, "off means off, even for an overdue arm");
});

test("restore learns the last turn time from the session and arms a spent window at once", async () => {
	const entries: ResumeEntryLike[] = [{ type: "message", timestamp: new Date(T0 - 60_000).toISOString() }];
	const h = harness({ window: windowIn(4) });
	h.resume.restore(entries);
	assert.equal(h.resume.state()?.reason, "low", "a spent window and a turn a minute ago: armed");
	h.setWindow(windowIn(100, -1));
	await h.flush();
	assert.equal(h.wakes.length, 1);
	const stale = harness({ window: windowIn(4) });
	stale.resume.restore([{ type: "message", timestamp: new Date(T0 - ACTIVE_WITHIN_MS - 1).toISOString() }]);
	assert.equal(stale.resume.state(), undefined);
});

test("arm test rehearses the wake after the delay, whatever the quota says", async () => {
	const h = harness({ window: windowIn(80) });
	assert.equal(h.resume.armTest(), T0 + ON.delayMs);
	h.resume.onSnapshot();
	assert.ok(h.resume.state(), "a healthy window does not cancel a test arm");
	await h.flush();
	assert.equal(h.wakes.length, 1);
	assert.match(h.wakes[0].text, /test wake-up .* Reply with one line confirming/);
	h.setSettings(null);
	assert.equal(h.resume.armTest(), undefined, "off: nothing to rehearse");
});

test("a wake that fails is reported and leaves nothing pending", async () => {
	const h = harness({ window: windowIn(90, -1), wake: () => {
		throw new Error("session gone");
	} });
	h.resume.onAgentStart();
	h.resume.armTest();
	await h.flush();
	assert.deepEqual(h.notices.at(-1), "⚡ auto-resume: session gone");
	assert.equal(h.resume.state(), undefined);
	assert.equal(h.pendingTimers(), 0);
	assert.equal(h.persisted.at(-1)?.type, FIRED_ENTRY, "the wake was attempted: not retried on the next reload");
});
