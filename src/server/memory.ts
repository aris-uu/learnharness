/**
 * The memory view's data: every global math concept with attempts, its
 * forgetting curve read now, its stage, and the sessions that touched it.
 * Read only — derived from the attempt log on each request
 * (core/memory/items.ts).
 */
import { curvePoints, DEFAULT_DESIRED_RETENTION, storeSnapshot, type MemoryView, type MemoryViewGap } from "../core/memory/items.ts";
import { reviewTitle } from "../core/memory/review.ts";
import { declinedGaps, foldGaps, gapSummary, newGapEventId, openGaps, prioritizeGaps } from "../core/math-gaps.ts";
import { stores } from "./stores.ts";

const DAY_MS = 86_400_000;

export function readMemoryView(nowMs = Date.now()): MemoryView {
	const titles = new Map(stores.chatStore.listChats().map((chat) => [chat.id, chat.title]));
	const weights = stores.fsrsWeightsStore.read();
	const graph = stores.mathStore.graph();
	const items = storeSnapshot(stores.mathStore, nowMs, weights).map((item) => ({
		...item,
		sessionTitle: titles.get(item.chatId) ?? item.chatId,
		curve: item.state ? curvePoints(item, nowMs + 14 * DAY_MS, undefined, weights) : [],
	}));
	const dueIds = new Set(items.filter((item) => item.due).map((item) => item.id));
	const folded = foldGaps(stores.mathStore.gaps());
	const toViewGap = (g: (typeof folded)[number]): MemoryViewGap => {
		const conceptTitle = g.conceptId ? graph.concepts[g.conceptId]?.title : undefined;
		return { ...gapSummary(g), ...(conceptTitle ? { conceptTitle } : {}) };
	};
	const open = prioritizeGaps(openGaps(folded), dueIds).map(toViewGap);
	const declined = prioritizeGaps(declinedGaps(folded), dueIds).map(toViewGap);
	return {
		now: nowMs,
		retention: DEFAULT_DESIRED_RETENTION,
		implicitCredit: stores.mathStore.options().implicitCredit,
		items,
		gaps: { open, declined },
	};
}

/** How many concepts are due now (the badge). */
export function memoryDueCount(nowMs = Date.now()): number {
	return memoryDueSplit(nowMs).due;
}

/** Due concepts by where they go: mature → review, learning and relearning → consolidation, plus open teach-next gaps (§5). */
export function memoryDueSplit(nowMs = Date.now()): { due: number; mature: number; learning: number; relearning: number; teachNext: number } {
	const due = storeSnapshot(stores.mathStore, nowMs, stores.fsrsWeightsStore.read()).filter((item) => item.due);
	const mature = due.filter((item) => item.stage === "mature").length;
	const relearning = due.filter((item) => item.stage === "relearning").length;
	const teachNext = openGaps(foldGaps(stores.mathStore.gaps())).length;
	return { due: due.length, mature, learning: due.length - mature, relearning, teachNext };
}

export class GapMutationError extends Error {
	constructor(message: string) { super(message); this.name = "GapMutationError"; }
}

/** UI mutation on a gap from the Memory page: reopen, decline, or close. */
export function mutateGap(gapId: string, action: "reopen" | "decline" | "close", reason?: string): void {
	const folded = foldGaps(stores.mathStore.gaps());
	const existing = folded.find((g) => g.gapId === gapId);
	if (!existing) throw new GapMutationError(`Gap not found: ${gapId}`);
	const nowMs = Date.now();
	stores.mathStore.appendGap({
		id: newGapEventId(nowMs),
		op: action,
		gapId,
		at: new Date(nowMs).toISOString(),
		chatId: "memory-ui",
		source: "learner",
		reason: reason?.trim() || (action === "reopen" ? "Reopened from Memory page." : action === "decline" ? "Declined from Memory page." : "Closed from Memory page."),
	});
}

/** Recall now per concept id, for tinting plan maps (R1). */
export function conceptRecall(ids: readonly string[], nowMs = Date.now()): Record<string, { recall: number | null; stale: boolean; stage: string; due: boolean }> {
	const want = new Set(ids);
	const out: Record<string, { recall: number | null; stale: boolean; stage: string; due: boolean }> = {};
	for (const item of storeSnapshot(stores.mathStore, nowMs, stores.fsrsWeightsStore.read())) {
		if (!want.has(item.id)) continue;
		out[item.id] = { recall: item.state ? Math.round(item.retrievability * 100) / 100 : null, stale: item.stale, stage: item.stage, due: item.due };
	}
	return out;
}

/** The next review session's title: today's date, numbered after the first. */
export function nextReviewTitle(nowMs = Date.now(), prefix: "Review" | "Consolidate" = "Review"): string {
	return reviewTitle(nowMs, stores.chatStore.listChats().filter((chat) => chat.kind === "review").map((chat) => chat.title), prefix);
}
