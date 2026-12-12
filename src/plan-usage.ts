// `usage:plan` — subscription plan usage, published on pi's inter-extension bus.
//
// Polls the official unmodified `agy` CLI (`agy --print /usage --output-format json`)
// via src/usage.ts (zero tokens spent) on a configurable interval while an
// Antigravity model is active and a prompt is running, and publishes the quota
// group matching the active model onto pi's shared `usage:plan` event bus.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgyQuotaBucket, AgyQuotaGroup, AgyQuotaReport } from "./usage.js";

export const PLAN_USAGE_EVENT = "usage:plan";
export const PLAN_USAGE_SOURCE = "antigravity-bridge";

const HOURS_PER_DAY = 24;
const HOURS_PER_WEEK = 7 * HOURS_PER_DAY;

export interface PlanUsageWindow {
	/** Share of the window consumed, 0-100. */
	percent: number;
	/** Unix seconds at which the window resets. */
	resetsAt: number;
}

export interface PlanUsage {
	/** Provider name */
	source: string;
	/** Unix milliseconds when this snapshot was observed. */
	updatedAt: number;
	/** Key of the window a space-constrained consumer should show. */
	primary: number;
	/** Window length in hours */
	windows: Record<number, PlanUsageWindow>;
}

/** Parse agy's bucket window tag ("5h", "weekly", "<N>h", "<N>d") to hours. */
function parseWindowHours(windowTag: string): number | undefined {
	const tag = windowTag.trim().toLowerCase();
	if (tag === "weekly") return HOURS_PER_WEEK;
	const h = /^(\d+)h$/.exec(tag);
	if (h) {
		const n = Number.parseInt(h[1], 10);
		return n > 0 ? n : undefined;
	}
	const d = /^(\d+)d$/.exec(tag);
	if (d) {
		const n = Number.parseInt(d[1], 10);
		return n > 0 ? n * HOURS_PER_DAY : undefined;
	}
	return undefined;
}

function toWindow(bucket: AgyQuotaBucket): PlanUsageWindow | undefined {
	if (!Number.isFinite(bucket.remainingFraction)) return undefined;
	if (!bucket.resetTime) return undefined;
	const resetMs = Date.parse(bucket.resetTime);
	if (!Number.isFinite(resetMs)) return undefined;
	const consumed = 1 - Math.max(0, Math.min(1, bucket.remainingFraction));
	return {
		percent: Math.min(100, Math.max(0, Math.round(consumed * 1000) / 10)),
		resetsAt: Math.round(resetMs / 1000),
	};
}

function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((t) => t.length > 0);
}

function hasWord(haystack: string, word: string): boolean {
	if (!word) return false;
	const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(haystack);
}

/** Pick the quota group matching `modelId` (e.g. "gemini-4-neon" -> "Gemini Models",
 *  "claude-sonnet-5-5" -> "Claude and GPT models"). Falls back to the Gemini group
 *  or the first group when no model is provided or nothing matches. */
export function selectQuotaGroup(
	report: AgyQuotaReport | undefined,
	modelId?: string,
): AgyQuotaGroup | undefined {
	if (!report || report.groups.length === 0) return undefined;
	if (report.groups.length === 1) return report.groups[0];

	const normalizedId = modelId?.trim().toLowerCase().replace(/^antigravity\//, "");
	if (normalizedId) {
		const tokens = tokenize(normalizedId);
		const family = tokens.find((t) => /^[a-z]/.test(t));
		const isGemini = family === "gemini";

		let bestGroup: AgyQuotaGroup | undefined;
		let bestScore = 0;

		for (const group of report.groups) {
			const name = group.name.toLowerCase();
			const desc = (group.description ?? "").toLowerCase();
			const bucketIds = group.buckets
				.map((b) => (b.id ?? "").toLowerCase())
				.join(" ");
			const combined = `${name} ${desc} ${bucketIds}`;

			let score = 0;
			if (family && hasWord(name, family)) score += 20;
			else if (family && (hasWord(desc, family) || hasWord(bucketIds, family))) score += 12;

			// Secondary model-variant tokens (e.g. "flash", "pro", "sonnet", "opus")
			// break ties if Google ever splits a family into multiple groups.
			for (const tok of tokens) {
				if (tok === family || tok.length < 3 || /^\d+$/.test(tok)) continue;
				if (hasWord(name, tok)) score += 8;
				else if (hasWord(desc, tok)) score += 5;
				else if (hasWord(bucketIds, tok)) score += 3;
			}

			// Third-party models whose family isn't named explicitly in the group
			// title (e.g. o3-mini) still match a 3p / third-party bucket or label.
			if (!isGemini && score === 0) {
				if (hasWord(combined, "3p") || combined.includes("third-party") || combined.includes("third party")) {
					score += 4;
				}
			}

			if (score > bestScore) {
				bestScore = score;
				bestGroup = group;
			}
		}

		if (bestGroup) return bestGroup;
	}

	return (
		report.groups.find((g) => hasWord(g.name.toLowerCase(), "gemini")) ??
		report.groups[0]
	);
}

/** Build a `usage:plan` payload from an `AgyQuotaReport` for the active model. */
export function buildPlanUsage(
	report: AgyQuotaReport | undefined,
	modelId?: string,
	source: string = PLAN_USAGE_SOURCE,
	nowMs: number = Date.now(),
): PlanUsage | undefined {
	const group = selectQuotaGroup(report, modelId);
	if (!group) return undefined;

	const windows: Record<number, PlanUsageWindow> = {};
	let primary: number | undefined;

	for (const bucket of group.buckets) {
		const hours = parseWindowHours(bucket.window);
		if (hours === undefined) continue;
		const win = toWindow(bucket);
		if (!win) continue;
		windows[hours] = win;
		if (primary === undefined || hours < primary) primary = hours;
	}

	if (primary === undefined) return undefined;

	return {
		source,
		updatedAt: nowMs,
		primary,
		windows,
	};
}

export function publishPlanUsage(
	events: ExtensionAPI["events"] | null,
	report: AgyQuotaReport | undefined,
	modelId?: string,
	source: string = PLAN_USAGE_SOURCE,
	nowMs: number = Date.now(),
): PlanUsage | undefined {
	if (!events) return undefined;
	try {
		const usage = buildPlanUsage(report, modelId, source, nowMs);
		if (usage) events.emit(PLAN_USAGE_EVENT, usage);
		return usage;
	} catch {
		return undefined;
	}
}

export interface ActiveModelRef {
	provider?: string;
	api?: string;
	id?: string;
}

export function isAntigravityModel(model: ActiveModelRef | undefined): boolean {
	return model?.provider === "antigravity" || model?.api === "agy-bridge";
}

export interface PlanUsagePollerDeps {
	events: ExtensionAPI["events"] | null;
	fetchQuota: () => Promise<AgyQuotaReport | undefined>;
	getPollSec: () => number;
	source?: string;
	now?: () => number;
	log?: (event: string, data?: Record<string, unknown>, level?: "info" | "warn" | "error") => void;
}

export interface PlanUsagePoller {
	/** Update the active model; enables polling for Antigravity models when a prompt is running. */
	setActiveModel(model: ActiveModelRef | undefined): void;
	/** Track whether an agent prompt is currently running; polling only runs while true. */
	setRunning(running: boolean): void;
	/** Publish an already-fetched report (e.g. from `/agy quota`) and refresh cache. */
	publishReport(report: AgyQuotaReport): PlanUsage | undefined;
	/** Re-read poll interval from config and reschedule or stop the timer. */
	reschedule(): void;
	/** Stop polling and cancel any in-flight emit (restartable on next setActiveModel/setRunning). */
	stop(): void;
}

/** Background poller that publishes `usage:plan` on a fixed interval while an
 *  Antigravity model is active and an agent prompt is running. Never overlaps
 *  fetches, never emits after switching away or stopping, and unrefs its timer
 *  so headless processes exit. */
export function createPlanUsagePoller(deps: PlanUsagePollerDeps): PlanUsagePoller {
	const source = deps.source ?? PLAN_USAGE_SOURCE;
	const now = deps.now ?? (() => Date.now());

	let active = false;
	let running = false;
	let modelId: string | undefined;
	let lastReport: AgyQuotaReport | undefined;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let inFlight = false;
	let generation = 0;

	const clearTimer = () => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};

	const pollOnce = () => {
		if (!active || !running || inFlight) return;
		const gen = generation;
		inFlight = true;
		void deps
			.fetchQuota()
			.then((report) => {
				// Allow an in-flight fetch started during a short prompt to
				// still publish once it settles, as long as the Antigravity
				// model is still active and stop() wasn't called.
				if (!active || gen !== generation || !report) return;
				lastReport = report;
				publishPlanUsage(deps.events, report, modelId, source, now());
			})
			.catch((err) => {
				deps.log?.(
					"plan-usage-poll-error",
					{ error: err instanceof Error ? err.message : String(err) },
					"warn",
				);
			})
			.finally(() => {
				inFlight = false;
			});
	};

	const scheduleNext = () => {
		clearTimer();
		if (!active || !running) return;
		const sec = deps.getPollSec();
		if (!Number.isFinite(sec) || sec <= 0) return;
		timer = setTimeout(() => {
			timer = null;
			if (!active || !running) return;
			const liveSec = deps.getPollSec();
			if (!Number.isFinite(liveSec) || liveSec <= 0) return;
			pollOnce();
			scheduleNext();
		}, sec * 1000);
		timer.unref?.();
	};

	const startPolling = () => {
		const sec = deps.getPollSec();
		if (Number.isFinite(sec) && sec > 0) {
			pollOnce();
			scheduleNext();
		}
	};

	const deactivateModel = () => {
		active = false;
		modelId = undefined;
		generation += 1;
		clearTimer();
	};

	const stop = () => {
		running = false;
		deactivateModel();
	};

	return {
		setActiveModel(model) {
			if (!isAntigravityModel(model)) {
				deactivateModel();
				return;
			}
			const wasActive = active;
			const prevModelId = modelId;
			active = true;
			modelId = model?.id;

			// Switching between Antigravity models (e.g. Gemini <-> Claude):
			// re-emit immediately from the cached report so consumers update without waiting.
			if (lastReport && (!wasActive || prevModelId !== modelId)) {
				publishPlanUsage(deps.events, lastReport, modelId, source, now());
			}

			if (!wasActive && running) {
				startPolling();
			}
		},

		setRunning(nextRunning) {
			if (running === nextRunning) return;
			running = nextRunning;
			if (running) {
				if (active) startPolling();
			} else {
				clearTimer();
			}
		},

		publishReport(report) {
			lastReport = report;
			return publishPlanUsage(deps.events, report, modelId, source, now());
		},

		reschedule() {
			clearTimer();
			if (!active || !running) return;
			startPolling();
		},

		stop,
	};
}
