/**
 * TEACH-NEXT LEDGER (docs/teach-ledger-plan.md):
 *
 * One append-only log (math/gaps.jsonl) for learning debt that needs a TEACH
 * session rather than more retrieval: untaught parts of a scope, declined
 * parts, items needing reteaching after repeated repair failures, missing
 * prerequisites, and cross-cutting skills.
 *
 * Pure, browser-safe: no fs, no node builtins. Folds append-only GapEvents
 * into current GapRecords, derives priority without manual scores, deduplicates
 * matching open gaps on flag, and computes fenced dimensions for R2.
 */
import { MATH_DIMENSIONS, type MathDimension } from "./math-evidence.ts";
import { textSimilarity } from "./math-concepts.ts";

export const GAP_KINDS = ["untaught", "declined", "reteach", "prereq", "skill"] as const;
export type GapKind = (typeof GAP_KINDS)[number];

/** Kinds that appear in the active Teach-next queue (declined sits in its own collapsed section). */
export const ACTIVE_GAP_KINDS = ["untaught", "reteach", "prereq", "skill"] as const;

export const GAP_SOURCES = ["learner", "tutor", "audit"] as const;
export type GapSource = (typeof GAP_SOURCES)[number];

export const GAP_OPS = ["open", "flag", "plan", "taught", "close", "decline", "reopen"] as const;
export type GapOp = (typeof GAP_OPS)[number];

export const GAP_STATUSES = ["open", "planned", "taught", "closed", "declined"] as const;
export type GapStatus = (typeof GAP_STATUSES)[number];

/** Minimum delay after `taught` before a spaced success in review/consolidation closes a gap (1 day). */
export const GAP_CLOSE_MIN_DELAY_MS = 24 * 3_600_000;

/** One line of math/gaps.jsonl (append-only). */
export interface GapEvent {
	/** Optional unique event id for idempotent writes. */
	id?: string;
	op: GapOp;
	gapId: string;
	at: string;
	chatId: string;
	messageId?: string;
	/** Required on `open`; optional override on `reopen`. */
	kind?: GapKind;
	/** Concept id this gap belongs to (absent for cross-cutting skills; may be new for prereq). */
	conceptId?: string;
	/** Dimension covered by this gap, when it fences a specific dimension (R2). */
	dimension?: MathDimension;
	/** Exact description of what was not taught, declined, needs reteaching, or broke. */
	scope?: string;
	/** Learner-sourced gaps are authoritative and never argued away. */
	source?: GapSource;
	/** Learner's own words when applicable. */
	quote?: string;
	/** Why flagged, declined, or reopened. */
	reason?: string;
	/** Concept ids blocked or broken by this gap. */
	blocks?: string[];
	/** Attempt id that marked the gap `taught` (teach chat) or `closed` (spaced review/consolidation). */
	attemptId?: string;
}

/** Folded current state of one gap id. */
export interface GapRecord {
	gapId: string;
	kind: GapKind;
	status: GapStatus;
	conceptId?: string;
	dimension?: MathDimension;
	scope: string;
	source: GapSource;
	quote?: string;
	reason?: string;
	/** Concept ids blocked or broken by this gap, deduplicated. */
	blocks: string[];
	/** Number of times opened/flagged/reopened (starts at 1). */
	flagCount: number;
	openedAt: string;
	openedIn: string;
	updatedAt: string;
	plannedAt?: string;
	plannedIn?: string;
	taughtAt?: string;
	taughtAttemptId?: string;
	closedAt?: string;
	closedAttemptId?: string;
	declinedAt?: string;
	/** Full event history for this gapId, oldest first. */
	events: GapEvent[];
}

/** Summary returned by tools (`list_gaps`, `due_items`, `search_evidence`). */
export interface GapSummary {
	gapId: string;
	kind: GapKind;
	status: GapStatus;
	conceptId?: string;
	dimension?: MathDimension;
	scope: string;
	source: GapSource;
	quote?: string;
	reason?: string;
	blocks: string[];
	flagCount: number;
	openedAt: string;
	updatedAt: string;
	taughtAt?: string;
}

const isStr = (v: unknown): v is string => typeof v === "string";
const inList = <T extends string>(list: readonly T[], v: unknown): v is T => (list as readonly unknown[]).includes(v);

export function isGapEvent(value: unknown): value is GapEvent {
	const r = value as Record<string, unknown> | null;
	if (!r || typeof r !== "object") return false;
	if (!inList(GAP_OPS, r.op) || !isStr(r.gapId) || r.gapId.trim().length === 0) return false;
	if (!isStr(r.at) || !Number.isFinite(Date.parse(r.at))) return false;
	if (!isStr(r.chatId)) return false;
	if (r.id !== undefined && !isStr(r.id)) return false;
	if (r.messageId !== undefined && !isStr(r.messageId)) return false;
	if (r.kind !== undefined && !inList(GAP_KINDS, r.kind)) return false;
	if (r.conceptId !== undefined && !isStr(r.conceptId)) return false;
	if (r.dimension !== undefined && !inList(MATH_DIMENSIONS, r.dimension)) return false;
	if (r.scope !== undefined && !isStr(r.scope)) return false;
	if (r.source !== undefined && !inList(GAP_SOURCES, r.source)) return false;
	if (r.quote !== undefined && !isStr(r.quote)) return false;
	if (r.reason !== undefined && !isStr(r.reason)) return false;
	if (r.attemptId !== undefined && !isStr(r.attemptId)) return false;
	if (r.blocks !== undefined && (!Array.isArray(r.blocks) || !r.blocks.every(isStr))) return false;
	if (r.op === "open" && (!inList(GAP_KINDS, r.kind) || !isStr(r.scope) || r.scope.trim().length === 0)) return false;
	return true;
}

/** Generate a unique gap id (browser-safe). */
export function newGapId(nowMs = Date.now()): string {
	return `gap_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Generate a unique gap event id (browser-safe). */
export function newGapEventId(nowMs = Date.now()): string {
	return `gev_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function mergeBlocks(existing: readonly string[], incoming?: readonly string[], conceptId?: string): string[] {
	const out = new Set<string>(existing);
	if (incoming) for (const id of incoming) if (id.trim()) out.add(id.trim());
	if (conceptId?.trim() && out.size === 0) out.add(conceptId.trim());
	return [...out];
}

/** Source precedence: learner-sourced is authoritative and never downgraded by tutor or audit. */
function mergeSource(existing: GapSource, incoming?: GapSource): GapSource {
	if (existing === "learner" || incoming === "learner") return "learner";
	if (existing === "tutor" || incoming === "tutor") return "tutor";
	return incoming ?? existing;
}

/** Fold append-only GapEvents into current GapRecords (one per gapId). */
export function foldGaps(events: readonly GapEvent[]): GapRecord[] {
	const indexed = events
		.map((event, index) => ({ event, index, ts: Date.parse(event.at) }))
		.filter((x) => Number.isFinite(x.ts))
		.sort((a, b) => a.ts - b.ts || a.index - b.index);

	const byId = new Map<string, GapRecord>();
	for (const { event } of indexed) {
		const prev = byId.get(event.gapId);
		if (!prev) {
			if (event.op !== "open") continue; // Orphan transition without an open event.
			const kind = event.kind ?? "untaught";
			const initialStatus: GapStatus = kind === "declined" ? "declined" : "open";
			const rec: GapRecord = {
				gapId: event.gapId,
				kind,
				status: initialStatus,
				...(event.conceptId ? { conceptId: event.conceptId } : {}),
				...(event.dimension ? { dimension: event.dimension } : {}),
				scope: (event.scope ?? "").trim(),
				source: event.source ?? "tutor",
				...(event.quote?.trim() ? { quote: event.quote.trim() } : {}),
				...(event.reason?.trim() ? { reason: event.reason.trim() } : {}),
				blocks: mergeBlocks([], event.blocks, event.conceptId),
				flagCount: 1,
				openedAt: event.at,
				openedIn: event.chatId,
				updatedAt: event.at,
				...(initialStatus === "declined" ? { declinedAt: event.at } : {}),
				events: [event],
			};
			byId.set(event.gapId, rec);
			continue;
		}

		const next: GapRecord = {
			...prev,
			updatedAt: event.at,
			events: [...prev.events, event],
		};
		if (event.conceptId && !next.conceptId) next.conceptId = event.conceptId;
		if (event.dimension && !next.dimension) next.dimension = event.dimension;
		if (event.blocks?.length) next.blocks = mergeBlocks(next.blocks, event.blocks, next.conceptId);
		if (event.source) next.source = mergeSource(next.source, event.source);
		if (event.quote?.trim()) next.quote = event.quote.trim();
		if (event.reason?.trim()) next.reason = event.reason.trim();

		switch (event.op) {
			case "open":
			case "flag": {
				next.flagCount += 1;
				if (event.scope?.trim() && !next.scope) next.scope = event.scope.trim();
				if (next.status === "taught" || next.status === "closed") {
					// Flagged again after being taught/closed: reopen it.
					next.status = "open";
					delete next.taughtAt;
					delete next.taughtAttemptId;
					delete next.closedAt;
					delete next.closedAttemptId;
				}
				break;
			}
			case "plan": {
				if (next.status === "open" || next.status === "planned") {
					next.status = "planned";
					next.plannedAt = event.at;
					next.plannedIn = event.chatId;
				}
				break;
			}
			case "taught": {
				next.status = "taught";
				next.taughtAt = event.at;
				if (event.attemptId) next.taughtAttemptId = event.attemptId;
				delete next.declinedAt;
				break;
			}
			case "close": {
				next.status = "closed";
				next.closedAt = event.at;
				if (event.attemptId) next.closedAttemptId = event.attemptId;
				break;
			}
			case "decline": {
				next.status = "declined";
				next.declinedAt = event.at;
				break;
			}
			case "reopen": {
				next.status = "open";
				next.flagCount += 1;
				if (event.kind && event.kind !== "declined") next.kind = event.kind;
				else if (next.kind === "declined") next.kind = "untaught";
				if (event.scope?.trim()) next.scope = event.scope.trim();
				delete next.taughtAt;
				delete next.taughtAttemptId;
				delete next.closedAt;
				delete next.closedAttemptId;
				delete next.declinedAt;
				break;
			}
		}
		byId.set(event.gapId, next);
	}
	return [...byId.values()];
}

/** Active open gaps waiting for teaching (open or planned; excludes declined, taught, closed). */
export function isOpenGap(gap: GapRecord): boolean {
	return (gap.status === "open" || gap.status === "planned") && gap.kind !== "declined";
}

/** Declined gaps (collapsed section in Memory UI, still fence checks per R2). */
export function isDeclinedGap(gap: GapRecord): boolean {
	return gap.status === "declined";
}

/** Gaps taught in a teach session awaiting a spaced success ≥ 1 day later to close. */
export function isTaughtGap(gap: GapRecord): boolean {
	return gap.status === "taught";
}

/**
 * R2 fencing: an untaught gap (still open/planned) or a declined gap fences
 * checks on its scope/dimension so the item can mature on what was taught.
 * Once `taught` or `closed`, the fence comes down.
 */
export function isFencingGap(gap: GapRecord): boolean {
	if (gap.status === "declined") return true;
	return (gap.status === "open" || gap.status === "planned") && gap.kind === "untaught";
}

export const openGaps = (gaps: readonly GapRecord[]): GapRecord[] => gaps.filter(isOpenGap);
export const declinedGaps = (gaps: readonly GapRecord[]): GapRecord[] => gaps.filter(isDeclinedGap);
export const taughtGaps = (gaps: readonly GapRecord[]): GapRecord[] => gaps.filter(isTaughtGap);

/** Open gaps attached to or blocking a concept. */
export function openGapsFor(gaps: readonly GapRecord[], conceptId: string): GapRecord[] {
	return gaps.filter((g) => isOpenGap(g) && (g.conceptId === conceptId || g.blocks.includes(conceptId)));
}

/** Fencing gaps directly on a concept (open `untaught` or `declined`). */
export function fencingGapsFor(gaps: readonly GapRecord[], conceptId: string): GapRecord[] {
	return gaps.filter((g) => isFencingGap(g) && g.conceptId === conceptId);
}

/** Dimensions of `conceptId` fenced by an open `untaught` or `declined` gap (R2). */
export function fencedDimensionsFor(gaps: readonly GapRecord[], conceptId: string): MathDimension[] {
	const dims = new Set<MathDimension>();
	for (const g of fencingGapsFor(gaps, conceptId)) {
		if (g.dimension) dims.add(g.dimension);
	}
	return MATH_DIMENSIONS.filter((d) => dims.has(d));
}

/** Open `reteach` gaps directly on `conceptId`, highest flagCount first. */
export function openReteachGapsFor(gaps: readonly GapRecord[], conceptId: string): GapRecord[] {
	return gaps
		.filter((g) => isOpenGap(g) && g.kind === "reteach" && g.conceptId === conceptId)
		.sort((a, b) => b.flagCount - a.flagCount);
}

/**
 * Derived priority (docs/teach-ledger-plan.md §3):
 * 1. Learner-requested first (`source === "learner"`)
 * 2. Entries that block a due item (`blocks` or `conceptId` in `dueConceptIds`)
 * 3. Higher `flagCount` first
 * 4. Oldest first (`openedAt`)
 */
export function prioritizeGaps(gaps: readonly GapRecord[], dueConceptIds: ReadonlySet<string> = new Set()): GapRecord[] {
	const blocksDue = (g: GapRecord) =>
		g.blocks.some((id) => dueConceptIds.has(id)) || (!!g.conceptId && dueConceptIds.has(g.conceptId));
	return [...gaps].sort((a, b) =>
		Number(b.source === "learner") - Number(a.source === "learner") ||
		Number(blocksDue(b)) - Number(blocksDue(a)) ||
		b.flagCount - a.flagCount ||
		Date.parse(a.openedAt) - Date.parse(b.openedAt) ||
		a.gapId.localeCompare(b.gapId));
}

function normalizedScope(text: string): string {
	return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9α-ω]+/g, " ").trim();
}

function scopesMatch(a: string, b: string): boolean {
	const na = normalizedScope(a);
	const nb = normalizedScope(b);
	if (!na || !nb) return false;
	if (na === nb) return true;
	if ((na.length >= 12 && nb.includes(na)) || (nb.length >= 12 && na.includes(nb))) return true;
	return textSimilarity(a, b) >= 0.35;
}

/**
 * Find an existing active (or optionally declined/taught) gap matching a new
 * report so repeated flags update the existing `gapId` instead of duplicating.
 */
export function findMatchingGap(
	gaps: readonly GapRecord[],
	query: { conceptId?: string; kind?: GapKind; dimension?: MathDimension; scope: string },
	options: { includeDeclined?: boolean; includeTaught?: boolean; includeClosed?: boolean } = {},
): GapRecord | null {
	const eligible = gaps.filter((g) =>
		isOpenGap(g) ||
		(options.includeDeclined && g.status === "declined") ||
		(options.includeTaught && g.status === "taught") ||
		(options.includeClosed && g.status === "closed"),
	);
	let best: { gap: GapRecord; score: number } | null = null;
	for (const g of eligible) {
		if (query.conceptId) {
			if (g.conceptId !== query.conceptId) continue;
			// For reteach on the same concept (and same dimension if both set), collapse to one gap.
			if (query.kind === "reteach" && g.kind === "reteach" && (!query.dimension || !g.dimension || query.dimension === g.dimension)) {
				const sim = textSimilarity(g.scope, query.scope);
				const score = 0.8 + sim * 0.2;
				if (!best || score > best.score) best = { gap: g, score };
				continue;
			}
			// Same concept + same dimension + matching scope (or exact scope match across kinds).
			if (scopesMatch(g.scope, query.scope)) {
				const sim = textSimilarity(g.scope, query.scope);
				const kindBonus = !query.kind || g.kind === query.kind ? 0.2 : 0;
				const dimBonus = query.dimension && g.dimension === query.dimension ? 0.15 : 0;
				const score = Math.max(0.5, sim) + kindBonus + dimBonus;
				if (!best || score > best.score) best = { gap: g, score };
			}
		} else {
			if (g.conceptId) continue;
			if (query.kind && g.kind !== query.kind) continue;
			if (scopesMatch(g.scope, query.scope)) {
				const score = Math.max(0.5, textSimilarity(g.scope, query.scope));
				if (!best || score > best.score) best = { gap: g, score };
			}
		}
	}
	return best?.gap ?? null;
}

/** Compact view of a GapRecord for tool responses and UI payloads. */
export function gapSummary(gap: GapRecord): GapSummary {
	return {
		gapId: gap.gapId,
		kind: gap.kind,
		status: gap.status,
		...(gap.conceptId ? { conceptId: gap.conceptId } : {}),
		...(gap.dimension ? { dimension: gap.dimension } : {}),
		scope: gap.scope,
		source: gap.source,
		...(gap.quote ? { quote: gap.quote } : {}),
		...(gap.reason ? { reason: gap.reason } : {}),
		blocks: gap.blocks,
		flagCount: gap.flagCount,
		openedAt: gap.openedAt,
		updatedAt: gap.updatedAt,
		...(gap.taughtAt ? { taughtAt: gap.taughtAt } : {}),
	};
}

/** Open gaps on a concept that match a teach session's credited evidence on `dimension`. */
export function gapsCoveredByTeach(gaps: readonly GapRecord[], conceptId: string, dimension: MathDimension): GapRecord[] {
	return gaps.filter((g) => {
		if (!isOpenGap(g) || g.conceptId !== conceptId) return false;
		// Match if the gap specifies this dimension, or has no dimension restriction (whole-concept reteach/prereq/untaught).
		return !g.dimension || g.dimension === dimension;
	});
}

/** Taught gaps eligible to close after a clean spaced success at `nowMs` (≥ 1 day after `taughtAt`). */
export function gapsReadyToClose(gaps: readonly GapRecord[], conceptId: string, dimension: MathDimension, nowMs: number): GapRecord[] {
	return gaps.filter((g) => {
		if (!isTaughtGap(g) || g.conceptId !== conceptId || !g.taughtAt) return false;
		const taughtMs = Date.parse(g.taughtAt);
		if (!Number.isFinite(taughtMs) || nowMs - taughtMs < GAP_CLOSE_MIN_DELAY_MS) return false;
		return !g.dimension || g.dimension === dimension;
	});
}

/** Rewrite concept ids in a GapEvent (used when merging `from` into `into`). */
export function rewriteGapEventConcept(event: GapEvent, from: string, into: string): { event: GapEvent; changed: boolean } {
	const conceptId = event.conceptId === from ? into : event.conceptId;
	const blocks = event.blocks?.map((id) => (id === from ? into : id));
	const dedupBlocks = blocks ? [...new Set(blocks)] : undefined;
	const blocksChanged = !!blocks && (blocks.length !== event.blocks!.length || blocks.some((id, i) => id !== event.blocks![i]));
	if (conceptId === event.conceptId && !blocksChanged) return { event, changed: false };
	const next: GapEvent = { ...event };
	if (conceptId !== undefined) next.conceptId = conceptId;
	if (dedupBlocks !== undefined) next.blocks = dedupBlocks;
	return { event: next, changed: true };
}
