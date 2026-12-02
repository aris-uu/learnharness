/**
 * Teach-next ledger tools (docs/teach-ledger-plan.md §3–§4):
 *   - `log_gap`: open, flag, plan, mark taught/closed, decline or reopen a learning gap.
 *   - `list_gaps`: read prioritized OPEN gaps (declined/taught/closed are omitted by default).
 *
 * Shared by teacher, prober, reviewer and consolidator whenever `mathStore` is present.
 */
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { MATH_DIMENSIONS, type MathDimension } from "../../core/math-evidence.ts";
import type { MathStore } from "../../core/math-concepts.ts";
import {
	declinedGaps,
	findMatchingGap,
	foldGaps,
	GAP_CLOSE_MIN_DELAY_MS,
	GAP_KINDS,
	GAP_OPS,
	GAP_SOURCES,
	gapSummary,
	newGapEventId,
	newGapId,
	openGaps,
	prioritizeGaps,
	type GapEvent,
	type GapKind,
	type GapOp,
	type GapRecord,
	type GapSource,
	type GapSummary,
} from "../../core/math-gaps.ts";
import { storeSnapshot } from "../../core/memory/items.ts";
import type { FsrsWeightsStore } from "../../core/memory/fsrs.ts";
import type { ChatStore } from "../../core/ports.ts";
import { invalidInputResult } from "../tool-execute.ts";

export const LOG_GAP_TOOL = "log_gap";
export const LIST_GAPS_TOOL = "list_gaps";

const literals = <T extends string>(values: readonly T[]) => Type.Union(values.map((v) => Type.Literal(v)));
const ok = (details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(details) }], details });

export interface GapToolContext {
	chatId: string;
	chatStore: ChatStore;
	mathStore: MathStore;
	weightsStore?: FsrsWeightsStore;
	now?: () => number;
}

export interface UpsertGapInput {
	kind: GapKind;
	scope: string;
	conceptId?: string;
	dimension?: MathDimension;
	source?: GapSource;
	quote?: string;
	reason?: string;
	blocks?: string[];
	messageId?: string;
}

export interface UpsertGapResult {
	action: "opened" | "flagged" | "declined" | "reopened";
	gap: GapRecord;
	event: GapEvent;
}

/**
 * Open a new gap or flag/update a matching existing one (deduplicating against open/taught gaps).
 * Shared by `log_gap`, `close_session` (`teachNext`), `record_review` (discovery / untaught / reteach),
 * and `plan_init` (declined node).
 */
export function recordGapEntry(
	mathStore: MathStore,
	chatId: string,
	input: UpsertGapInput,
	nowMs = Date.now(),
): UpsertGapResult {
	const at = new Date(nowMs).toISOString();
	const scope = input.scope.trim();
	const folded = foldGaps(mathStore.gaps());
	const existing = findMatchingGap(
		folded,
		{ conceptId: input.conceptId, kind: input.kind, dimension: input.dimension, scope },
		{ includeTaught: true, includeDeclined: input.kind === "declined" },
	);

	let event: GapEvent;
	let action: UpsertGapResult["action"];

	if (existing) {
		if (input.kind === "declined") {
			event = {
				id: newGapEventId(nowMs),
				op: "decline",
				gapId: existing.gapId,
				at,
				chatId,
				...(input.messageId ? { messageId: input.messageId } : {}),
				...(input.source ? { source: input.source } : {}),
				...(input.quote?.trim() ? { quote: input.quote.trim() } : {}),
				...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
				...(input.blocks?.length ? { blocks: input.blocks } : {}),
			};
			action = "declined";
		} else if (existing.status === "taught") {
			event = {
				id: newGapEventId(nowMs),
				op: "reopen",
				gapId: existing.gapId,
				at,
				chatId,
				kind: input.kind,
				...(input.messageId ? { messageId: input.messageId } : {}),
				...(input.source ? { source: input.source } : {}),
				...(input.quote?.trim() ? { quote: input.quote.trim() } : {}),
				...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
				...(input.blocks?.length ? { blocks: input.blocks } : {}),
			};
			action = "reopened";
		} else {
			event = {
				id: newGapEventId(nowMs),
				op: "flag",
				gapId: existing.gapId,
				at,
				chatId,
				...(input.messageId ? { messageId: input.messageId } : {}),
				...(input.dimension ? { dimension: input.dimension } : {}),
				...(input.source ? { source: input.source } : {}),
				...(input.quote?.trim() ? { quote: input.quote.trim() } : {}),
				...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
				...(input.blocks?.length ? { blocks: input.blocks } : {}),
			};
			action = "flagged";
		}
	} else {
		const blocks = input.blocks?.length ? [...new Set(input.blocks)] : input.conceptId ? [input.conceptId] : [];
		event = {
			id: newGapEventId(nowMs),
			op: "open",
			gapId: newGapId(nowMs),
			at,
			chatId,
			kind: input.kind,
			scope,
			source: input.source ?? "tutor",
			...(input.messageId ? { messageId: input.messageId } : {}),
			...(input.conceptId ? { conceptId: input.conceptId } : {}),
			...(input.dimension ? { dimension: input.dimension } : {}),
			...(input.quote?.trim() ? { quote: input.quote.trim() } : {}),
			...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
			...(blocks.length ? { blocks } : {}),
		};
		action = input.kind === "declined" ? "declined" : "opened";
	}

	mathStore.appendGap(event);
	const updated = foldGaps(mathStore.gaps()).find((g) => g.gapId === event.gapId)!;
	return { action, gap: updated, event };
}

/** One-line consolidation/closing summary bullet for a gap touched in a sitting (§5). */
export function formatGapSummaryLine(gap: GapRecord, action: UpsertGapResult["action"]): string {
	const label = gap.conceptId ? `${gap.conceptId}: ${gap.scope}` : gap.scope;
	if (action === "opened") return `→ Teach next: ${label} (new, ${gap.kind})`;
	if (action === "declined") return `→ Declined: ${label}`;
	if (action === "reopened") return `→ Teach next: ${label} (reopened, ×${gap.flagCount})`;
	return `→ Teach next: ${label} (flagged ×${gap.flagCount}, ${gap.kind})`;
}

const logGapInput = Type.Object({
	op: Type.Optional(literals(GAP_OPS)),
	gapId: Type.Optional(Type.String({ minLength: 1, description: "Existing gap id when flagging, planning, marking taught/closed, declining or reopening." })),
	kind: Type.Optional(literals(GAP_KINDS)),
	conceptId: Type.Optional(Type.String({ minLength: 1, description: "Global concept id this gap is on (optional for skill gaps; may name a new prerequisite for prereq)." })),
	dimension: Type.Optional(literals(MATH_DIMENSIONS)),
	scope: Type.Optional(Type.String({ minLength: 3, description: "Exact part that was never taught, declined, needs reteaching, or broke." })),
	source: Type.Optional(literals(GAP_SOURCES)),
	quote: Type.Optional(Type.String({ minLength: 1, description: "The learner's own words when they reported or declined it." })),
	reason: Type.Optional(Type.String({ minLength: 1, description: "Why this gap is being opened, flagged, declined or reopened." })),
	blocks: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Concept ids blocked or broken by this gap (for skills, list the items it broke)." })),
	attemptId: Type.Optional(Type.String({ minLength: 1, description: "Credited attempt id for taught/close transitions." })),
});

const listGapsInput = Type.Object({
	conceptId: Type.Optional(Type.String({ minLength: 1, description: "Filter to gaps on or blocking this concept." })),
	kind: Type.Optional(literals(GAP_KINDS)),
	query: Type.Optional(Type.String({ minLength: 1, description: "Keywords matched against scope, conceptId, quote and reason." })),
	includeDeclined: Type.Optional(Type.Boolean({ description: "Include declined gaps as well (default false: open gaps only)." })),
});

export function gapTools(ctx: GapToolContext): Record<string, AgentTool<any>> {
	const now = ctx.now ?? Date.now;

	const logGap: AgentTool<typeof logGapInput> = {
		name: LOG_GAP_TOOL,
		label: LOG_GAP_TOOL,
		description:
			"Record or update an entry in the Teach-next ledger (math/gaps.jsonl). " +
			"Default op is \"open\" (automatically flags an existing matching open gap instead of duplicating). " +
			"Kinds: untaught (part never taught; fences checks until taught), declined (learner chose to skip for now), " +
			"reteach (taught but breaks after repair across sittings), prereq (missing prerequisite found mid-teach), " +
			"skill (cross-cutting technique; list broken concepts in blocks). " +
			"Learner-sourced gaps (source: \"learner\") are authoritative and never argued away. " +
			"Use op: \"plan\" when a teach plan includes a gap, \"decline\" to defer, \"reopen\" to restore a declined/closed gap. " +
			"op: \"taught\" requires credited evidence in a teach chat; \"close\" requires a later spaced success ≥1 day after taught.",
		parameters: logGapInput,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const op: GapOp = input.op ?? "open";
			const t = now();
			const at = new Date(t).toISOString();
			const graph = ctx.mathStore.graph();
			const folded = foldGaps(ctx.mathStore.gaps());
			const byId = new Map(folded.map((g) => [g.gapId, g]));

			// Validate conceptId when provided (except prereq, which may name a concept not yet in the graph).
			if (input.conceptId && input.kind !== "prereq" && op === "open" && !graph.concepts[input.conceptId]) {
				return invalidInputResult(LOG_GAP_TOOL, [
					`conceptId "${input.conceptId}" is not in the global concept graph. Use kind: "prereq" for an uncreated prerequisite, omit conceptId for a cross-cutting skill (put affected items in blocks), or create the concept first.`,
				]);
			}

			if (op === "open") {
				if (!input.kind) return invalidInputResult(LOG_GAP_TOOL, [`op "open" requires kind (${GAP_KINDS.join(", ")}).`]);
				if (!input.scope?.trim()) return invalidInputResult(LOG_GAP_TOOL, ["op \"open\" requires scope naming what was not taught or needs teaching."]);
				const res = recordGapEntry(ctx.mathStore, ctx.chatId, {
					kind: input.kind,
					scope: input.scope,
					conceptId: input.conceptId,
					dimension: input.dimension,
					source: input.source,
					quote: input.quote,
					reason: input.reason,
					blocks: input.blocks,
				}, t);
				return ok({ ok: true, action: res.action, gap: gapSummary(res.gap) });
			}

			// Transitions targeting an existing gap (or matching one).
			const target = input.gapId
				? byId.get(input.gapId)
				: input.scope
					? findMatchingGap(folded, { conceptId: input.conceptId, kind: input.kind, dimension: input.dimension, scope: input.scope }, { includeDeclined: op === "reopen", includeClosed: op === "reopen", includeTaught: op === "close" || op === "flag" || op === "reopen" })
					: undefined;

			if (!target) {
				if (op === "decline" && input.scope?.trim()) {
					const res = recordGapEntry(ctx.mathStore, ctx.chatId, {
						kind: "declined",
						scope: input.scope,
						conceptId: input.conceptId,
						dimension: input.dimension,
						source: input.source ?? "learner",
						quote: input.quote,
						reason: input.reason,
						blocks: input.blocks,
					}, t);
					return ok({ ok: true, action: res.action, gap: gapSummary(res.gap) });
				}
				return invalidInputResult(LOG_GAP_TOOL, [
					input.gapId ? `No gap with id "${input.gapId}". Call list_gaps to see open gap ids.` : `op "${op}" requires gapId (or a matching conceptId + scope).`,
				]);
			}

			if (op === "taught") {
				const chat = ctx.chatStore.getChat(ctx.chatId);
				if (chat?.kind === "review") {
					return invalidInputResult(LOG_GAP_TOOL, ["A gap can only be marked taught in a teach session, never from a review or consolidation repair."]);
				}
				const attempts = ctx.mathStore.attempts().filter((a) => a.chatId === ctx.chatId && !a.implicit);
				const credited = attempts.find((a) =>
					(!input.attemptId || a.id === input.attemptId) &&
					(!target.conceptId || a.conceptId === target.conceptId) &&
					(a.outcome === "correct" || a.outcome === "correct_slow") &&
					a.hints <= 1,
				);
				if (!credited) {
					return invalidInputResult(LOG_GAP_TOOL, [
						`Marking ${target.gapId} taught requires credited teach evidence (correct or correct_slow, hints ≤ 1) in this sitting first.`,
					]);
				}
				const event: GapEvent = {
					id: newGapEventId(t),
					op: "taught",
					gapId: target.gapId,
					at,
					chatId: ctx.chatId,
					attemptId: credited.id,
					...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
				};
				ctx.mathStore.appendGap(event);
				const updated = foldGaps(ctx.mathStore.gaps()).find((g) => g.gapId === target.gapId)!;
				return ok({ ok: true, action: "taught", gap: gapSummary(updated) });
			}

			if (op === "close") {
				if (target.status !== "taught" || !target.taughtAt) {
					return invalidInputResult(LOG_GAP_TOOL, [`Cannot close ${target.gapId}: it must be taught in a teach session first (current status: ${target.status}).`]);
				}
				const taughtMs = Date.parse(target.taughtAt);
				if (t - taughtMs < GAP_CLOSE_MIN_DELAY_MS) {
					return invalidInputResult(LOG_GAP_TOOL, [`Cannot close ${target.gapId} yet: closing requires a spaced check at least 1 day after it was taught (${target.taughtAt}).`]);
				}
				const attempts = ctx.mathStore.attempts().filter((a) => a.chatId === ctx.chatId && (a.source === "review" || a.source === "consolidate") && !a.implicit);
				const spaced = attempts.find((a) =>
					(!input.attemptId || a.id === input.attemptId) &&
					(!target.conceptId || a.conceptId === target.conceptId) &&
					(a.rating ?? 0) >= 3,
				);
				if (!spaced) {
					return invalidInputResult(LOG_GAP_TOOL, [`Cannot close ${target.gapId}: requires a clean spaced success (Good or Easy) in a review or consolidation sitting.`]);
				}
				const event: GapEvent = {
					id: newGapEventId(t),
					op: "close",
					gapId: target.gapId,
					at,
					chatId: ctx.chatId,
					attemptId: spaced.id,
					...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
				};
				ctx.mathStore.appendGap(event);
				const updated = foldGaps(ctx.mathStore.gaps()).find((g) => g.gapId === target.gapId)!;
				return ok({ ok: true, action: "closed", gap: gapSummary(updated) });
			}

			const event: GapEvent = {
				id: newGapEventId(t),
				op,
				gapId: target.gapId,
				at,
				chatId: ctx.chatId,
				...(input.kind ? { kind: input.kind } : {}),
				...(input.dimension ? { dimension: input.dimension } : {}),
				...(input.scope?.trim() ? { scope: input.scope.trim() } : {}),
				...(input.source ? { source: input.source } : {}),
				...(input.quote?.trim() ? { quote: input.quote.trim() } : {}),
				...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
				...(input.blocks?.length ? { blocks: input.blocks } : {}),
			};
			ctx.mathStore.appendGap(event);
			const updated = foldGaps(ctx.mathStore.gaps()).find((g) => g.gapId === target.gapId)!;
			return ok({ ok: true, action: op, gap: gapSummary(updated) });
		},
	};

	const listGaps: AgentTool<typeof listGapsInput> = {
		name: LIST_GAPS_TOOL,
		label: LIST_GAPS_TOOL,
		description:
			"List open gaps from the Teach-next ledger, ordered by priority (learner-requested first, then blocking due items, then times flagged, then oldest). " +
			"Returns OPEN gaps only by default (never resolved/closed gaps, so stale context never comes back). " +
			"Use at the start of a teach session or probe to see known gaps for the topic, or filter by conceptId / kind / query.",
		parameters: listGapsInput,
		execute: async (_toolCallId, input) => {
			const folded = foldGaps(ctx.mathStore.gaps());
			const snapshot = storeSnapshot(ctx.mathStore, now(), ctx.weightsStore?.read());
			const dueIds = new Set(snapshot.filter((item) => item.due).map((item) => item.id));
			let rows = openGaps(folded);
			const declined = declinedGaps(folded);
			if (input.includeDeclined) rows = [...rows, ...declined];
			if (input.conceptId) {
				rows = rows.filter((g) => g.conceptId === input.conceptId || g.blocks.includes(input.conceptId!));
			}
			if (input.kind) {
				rows = rows.filter((g) => g.kind === input.kind);
			}
			if (input.query?.trim()) {
				const terms = [...new Set(input.query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2))];
				if (terms.length) {
					rows = rows.filter((g) => {
						const hay = `${g.conceptId ?? ""} ${g.scope} ${g.quote ?? ""} ${g.reason ?? ""} ${g.blocks.join(" ")}`.toLowerCase();
						return terms.some((w) => hay.includes(w));
					});
				}
			}
			const ordered = prioritizeGaps(rows, dueIds);
			const summaries: GapSummary[] = ordered.map(gapSummary);
			return ok({
				count: summaries.length,
				...(input.includeDeclined ? {} : { declinedCount: declined.length }),
				gaps: summaries,
			});
		},
	};

	return {
		[LOG_GAP_TOOL]: logGap,
		[LIST_GAPS_TOOL]: listGaps,
	};
}
