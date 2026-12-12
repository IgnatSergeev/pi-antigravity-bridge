// Unit tests for subscription plan usage publishing and periodic polling
// (src/plan-usage.ts + planUsagePollSec in src/config.ts).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	buildPlanUsage,
	createPlanUsagePoller,
	PLAN_USAGE_EVENT,
	PLAN_USAGE_SOURCE,
	publishPlanUsage,
	selectQuotaGroup,
	type PlanUsage,
} from "../src/plan-usage.js";
import type { AgyQuotaReport } from "../src/usage.js";
import { loadConfig, saveConfig } from "../src/config.js";

/** Live-captured agy /usage report shape (matching tests/usage.test.ts). */
const REAL_REPORT: AgyQuotaReport = {
	groups: [
		{
			name: "Gemini Models",
			description: "Models within this group: Gemini Flash, Gemini Pro",
			buckets: [
				{
					id: "gemini-weekly",
					name: "Weekly Limit Remaining",
					window: "weekly",
					remainingFraction: 0.8991343975067139,
					resetTime: "2026-09-30T23:20:40Z",
				},
				{
					id: "gemini-5h",
					name: "Five Hour Limit Remaining",
					window: "5h",
					remainingFraction: 0.63,
					resetTime: "2026-09-25T01:36:24Z",
				},
			],
		},
		{
			name: "Claude and GPT models",
			buckets: [
				{
					id: "3p-weekly",
					name: "Weekly Limit Remaining",
					window: "weekly",
					remainingFraction: 0.5,
					resetTime: "2026-10-01T20:36:24Z",
				},
				{
					id: "3p-5h",
					name: "Five Hour Limit Remaining",
					window: "5h",
					remainingFraction: 0.25,
					resetTime: "2026-09-25T02:00:00Z",
				},
			],
		},
	],
};

afterEach(() => {
	vi.useRealTimers();
});

describe("selectQuotaGroup", () => {
	test("matches Gemini models to Gemini group and Claude/GPT models to 3p group", () => {
		assert.equal(selectQuotaGroup(REAL_REPORT, "gemini-4-neon")?.name, "Gemini Models");
		assert.equal(selectQuotaGroup(REAL_REPORT, "antigravity/gemini-3.1-pro")?.name, "Gemini Models");
		assert.equal(selectQuotaGroup(REAL_REPORT, "claude-sonnet-5-5")?.name, "Claude and GPT models");
		assert.equal(selectQuotaGroup(REAL_REPORT, "gpt-5")?.name, "Claude and GPT models");
	});

	test("matches third-party models not named in title via 3p bucket id", () => {
		assert.equal(selectQuotaGroup(REAL_REPORT, "o3-mini")?.name, "Claude and GPT models");
	});

	test("prefers variant-specific group when a family is split", () => {
		const splitReport: AgyQuotaReport = {
			groups: [
				{
					name: "Gemini Flash",
					buckets: [{ id: "flash-5h", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: "2026-09-25T01:00:00Z" }],
				},
				{
					name: "Gemini Pro",
					buckets: [{ id: "pro-5h", name: "5h", window: "5h", remainingFraction: 0.2, resetTime: "2026-09-25T01:00:00Z" }],
				},
			],
		};
		assert.equal(selectQuotaGroup(splitReport, "gemini-3.8-flash")?.name, "Gemini Flash");
		assert.equal(selectQuotaGroup(splitReport, "gemini-3.1-pro")?.name, "Gemini Pro");
	});

	test("falls back to Gemini group when modelId is omitted", () => {
		assert.equal(selectQuotaGroup(REAL_REPORT, undefined)?.name, "Gemini Models");
	});
});

describe("buildPlanUsage", () => {
	test("converts remainingFraction to consumed percent and ISO resetTime to Unix seconds", () => {
		const usage = buildPlanUsage(REAL_REPORT, "gemini-4-neon", PLAN_USAGE_SOURCE, 1700000000000);
		assert.deepEqual(usage, {
			source: "antigravity-bridge",
			updatedAt: 1700000000000,
			primary: 5,
			windows: {
				5: {
					percent: 37,
					resetsAt: Math.round(Date.parse("2026-09-25T01:36:24Z") / 1000),
				},
				168: {
					percent: 10.1,
					resetsAt: Math.round(Date.parse("2026-09-30T23:20:40Z") / 1000),
				},
			},
		});
	});

	test("picks the matching group for third-party models", () => {
		const usage = buildPlanUsage(REAL_REPORT, "claude-sonnet-5-5", PLAN_USAGE_SOURCE, 1700000000000);
		assert.equal(usage?.windows[5]?.percent, 75);
		assert.equal(usage?.windows[168]?.percent, 50);
		assert.equal(usage?.primary, 5);
	});

	test("returns undefined when report is absent or has no valid windows", () => {
		assert.equal(buildPlanUsage(undefined), undefined);
		assert.equal(buildPlanUsage({ groups: [] }), undefined);
		assert.equal(
			buildPlanUsage({
				groups: [{ name: "Gemini", buckets: [{ name: "5h", window: "5h", remainingFraction: 0.5 }] }],
			}),
			undefined,
		);
	});

	test("falls back primary to weekly when 5h bucket is absent or invalid", () => {
		const usage = buildPlanUsage({
			groups: [
				{
					name: "Gemini",
					buckets: [
						{ name: "5h", window: "5h", remainingFraction: 0.5, resetTime: "not-a-date" },
						{ name: "weekly", window: "weekly", remainingFraction: 0.4, resetTime: "2026-10-01T00:00:00Z" },
					],
				},
			],
		});
		assert.deepEqual(Object.keys(usage?.windows ?? {}), ["168"]);
		assert.equal(usage?.primary, 168);
		assert.equal(usage?.windows[168]?.percent, 60);
	});
});

describe("publishPlanUsage", () => {
	test("emits once on usage:plan and swallows throwing bus", () => {
		const seen: Array<[string, unknown]> = [];
		const bus = { emit: (c: string, d: unknown) => seen.push([c, d]), on: () => () => {} };
		publishPlanUsage(bus, REAL_REPORT, "gemini-4-neon");
		assert.equal(seen.length, 1);
		assert.equal(seen[0]?.[0], PLAN_USAGE_EVENT);
		assert.equal((seen[0]?.[1] as PlanUsage).windows[5]?.percent, 37);

		assert.doesNotThrow(() =>
			publishPlanUsage(
				{
					emit: () => {
						throw new Error("bus down");
					},
					on: () => () => {},
				},
				REAL_REPORT,
				"gemini-4-neon",
			),
		);
	});
});

describe("createPlanUsagePoller", () => {
	test("does not poll while idle; polls immediately and every pollSec while a prompt is running", async () => {
		vi.useFakeTimers();
		const seen: PlanUsage[] = [];
		let fetchCount = 0;

		const poller = createPlanUsagePoller({
			events: { emit: (_c, d) => seen.push(d as PlanUsage), on: () => () => {} },
			fetchQuota: async () => {
				fetchCount += 1;
				return REAL_REPORT;
			},
			getPollSec: () => 30,
		});

		// Model active, but no prompt running -> no polling.
		poller.setActiveModel({ provider: "antigravity", id: "gemini-4-neon" });
		await vi.advanceTimersByTimeAsync(120_000);
		assert.equal(fetchCount, 0);
		assert.equal(seen.length, 0);

		// Prompt starts -> polls immediately and every 30s.
		poller.setRunning(true);
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchCount, 1);
		assert.equal(seen.length, 1);
		assert.equal(seen[0]?.windows[5]?.percent, 37);

		await vi.advanceTimersByTimeAsync(30_000);
		assert.equal(fetchCount, 2);
		assert.equal(seen.length, 2);

		await vi.advanceTimersByTimeAsync(30_000);
		assert.equal(fetchCount, 3);
		assert.equal(seen.length, 3);

		// Prompt ends -> polling stops while idle.
		poller.setRunning(false);
		await vi.advanceTimersByTimeAsync(120_000);
		assert.equal(fetchCount, 3);
		assert.equal(seen.length, 3);

		// Next prompt starts -> polls again.
		poller.setRunning(true);
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchCount, 4);
		assert.equal(seen.length, 4);

		// Switching to another provider stops polling even while running.
		poller.setActiveModel({ provider: "anthropic", id: "claude-opus-5-5" });
		await vi.advanceTimersByTimeAsync(120_000);
		assert.equal(fetchCount, 4);
		assert.equal(seen.length, 4);

		poller.stop();
	});

	test("lets an in-flight fetch finish after prompt end, suppresses stale results after stop", async () => {
		vi.useFakeTimers();
		const seen: PlanUsage[] = [];
		let resolveNext: ((r: AgyQuotaReport | undefined) => void) | undefined;
		let fetchCount = 0;

		const poller = createPlanUsagePoller({
			events: { emit: (_c, d) => seen.push(d as PlanUsage), on: () => () => {} },
			fetchQuota: () => {
				fetchCount += 1;
				return new Promise<AgyQuotaReport | undefined>((resolve) => {
					resolveNext = resolve;
				});
			},
			getPollSec: () => 30,
		});

		poller.setActiveModel({ provider: "antigravity", id: "gemini-4-neon" });
		poller.setRunning(true);
		assert.equal(fetchCount, 1);

		// Interval ticks while first fetch is still in flight -> skipped.
		await vi.advanceTimersByTimeAsync(60_000);
		assert.equal(fetchCount, 1);

		// Short prompt ends before fetch resolves -> timer stops, but in-flight result still emits.
		poller.setRunning(false);
		resolveNext?.(REAL_REPORT);
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(seen.length, 1);

		// No further fetches while idle.
		await vi.advanceTimersByTimeAsync(60_000);
		assert.equal(fetchCount, 1);

		// Stop before a slow fetch settles -> late result must NOT emit.
		poller.setRunning(true);
		assert.equal(fetchCount, 2);
		poller.stop();
		resolveNext?.(REAL_REPORT);
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(seen.length, 1);
	});

	test("re-emits matching group immediately from cache on Antigravity model switch", async () => {
		vi.useFakeTimers();
		const seen: PlanUsage[] = [];
		let fetchCount = 0;

		const poller = createPlanUsagePoller({
			events: { emit: (_c, d) => seen.push(d as PlanUsage), on: () => () => {} },
			fetchQuota: async () => {
				fetchCount += 1;
				return REAL_REPORT;
			},
			getPollSec: () => 30,
		});

		poller.setActiveModel({ provider: "antigravity", id: "gemini-4-neon" });
		poller.setRunning(true);
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchCount, 1);
		assert.equal(seen.at(-1)?.windows[5]?.percent, 37);

		// Prompt ends, then user switches to Claude model under Antigravity ->
		// immediate re-emit for 3p group from cache, no extra fetch while idle.
		poller.setRunning(false);
		poller.setActiveModel({ provider: "antigravity", id: "claude-sonnet-5-5" });
		assert.equal(fetchCount, 1);
		assert.equal(seen.length, 2);
		assert.equal(seen.at(-1)?.windows[5]?.percent, 75);

		poller.stop();
	});

	test("respects pollSec = 0 (disabled) and reschedule() only polls when running", async () => {
		vi.useFakeTimers();
		const seen: PlanUsage[] = [];
		let pollSec = 0;
		let fetchCount = 0;

		const poller = createPlanUsagePoller({
			events: { emit: (_c, d) => seen.push(d as PlanUsage), on: () => () => {} },
			fetchQuota: async () => {
				fetchCount += 1;
				return REAL_REPORT;
			},
			getPollSec: () => pollSec,
		});

		poller.setActiveModel({ provider: "antigravity", id: "gemini-4-neon" });
		poller.setRunning(true);
		await vi.advanceTimersByTimeAsync(60_000);
		assert.equal(fetchCount, 0);

		// Enable polling while idle -> reschedule does not start polling yet.
		poller.setRunning(false);
		pollSec = 15;
		poller.reschedule();
		await vi.advanceTimersByTimeAsync(60_000);
		assert.equal(fetchCount, 0);

		// Enable polling while running -> reschedule kicks off immediately.
		poller.setRunning(true);
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(fetchCount, 1);
		assert.equal(seen.length, 1);

		await vi.advanceTimersByTimeAsync(15_000);
		assert.equal(fetchCount, 2);

		// Disable at runtime -> timer stops.
		pollSec = 0;
		poller.reschedule();
		await vi.advanceTimersByTimeAsync(60_000);
		assert.equal(fetchCount, 2);
	});
});

describe("config planUsagePollSec", () => {
	function tmpConfig(): string {
		return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-poll-cfg-")), "config.json");
	}

	test("defaults to 60, round-trips through save/load, and honors env override", () => {
		const p = tmpConfig();
		const prev = process.env.AGY_PLAN_USAGE_POLL_SEC;
		delete process.env.AGY_PLAN_USAGE_POLL_SEC;
		try {
			assert.equal(loadConfig(p).planUsagePollSec, 60);

			saveConfig({ planUsagePollSec: 90 }, p);
			assert.equal(loadConfig(p).planUsagePollSec, 90);

			saveConfig({ planUsagePollSec: 0 }, p);
			assert.equal(loadConfig(p).planUsagePollSec, 0);

			process.env.AGY_PLAN_USAGE_POLL_SEC = "45";
			assert.equal(loadConfig(p).planUsagePollSec, 45);

			process.env.AGY_PLAN_USAGE_POLL_SEC = "off";
			assert.equal(loadConfig(p).planUsagePollSec, 0);

			process.env.AGY_PLAN_USAGE_POLL_SEC = "garbage";
			const bad = loadConfig(p);
			assert.equal(bad.planUsagePollSec, 60);
			assert.ok(bad.parseWarnings?.some((w) => w.includes("AGY_PLAN_USAGE_POLL_SEC")));
		} finally {
			if (prev === undefined) delete process.env.AGY_PLAN_USAGE_POLL_SEC;
			else process.env.AGY_PLAN_USAGE_POLL_SEC = prev;
			fs.rmSync(path.dirname(p), { recursive: true, force: true });
		}
	});
});
