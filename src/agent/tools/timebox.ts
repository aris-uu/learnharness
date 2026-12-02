/**
 * Time-boxed sittings, phase 1 (2026-11-20, docs/timeboxed-sessions-plan.md):
 * the teacher's goal and close tools. Goals live on the chat's settings
 * (ChatSettings.timebox); close_session ends the sitting, after which the
 * learner continues in a new session seeded with the hand-off.
 */
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { ChatStore } from "../../core/ports.ts";
import { evidenceFromMessages, MATH_DIMENSIONS } from "../../core/math-evidence.ts";
import { evidenceOf } from "../../core/memory/items.ts";
import type { ClosedTeachNextItem, SessionGoal } from "../../core/session-clock.ts";
import type { MathStore } from "../../core/math-concepts.ts";
import { foldGaps, GAP_KINDS, GAP_SOURCES } from "../../core/math-gaps.ts";
import { formatGapSummaryLine, recordGapEntry } from "./gaps.ts";
import type { FsrsWeightsStore } from "../../core/memory/fsrs.ts";
import { owedContrasts } from "../../core/memory/review.ts";
import { pickedItems } from "./review.ts";
import { COURSE_DIGEST_MAX_CHARS, type CourseStore } from "../../core/course.ts";
import { courseFacts, courseOfChat, courseViews, ensureCourseForChat, saveDigest, syncSitting, type CoursePorts } from "../../core/course-ops.ts";
import type { BookStore } from "../../core/book.ts";
import { bookGoalWarnings } from "../../core/book-course.ts";
import { bookContextOf, positionNote } from "./book.ts";

export const SET_GOALS_TOOL = "set_goals";
export const CLOSE_SESSION_TOOL = "close_session";
export const RECORD_DIGEST_TOOL = "record_digest";

const recordDigestInput = Type.Object({
	digest: Type.String({ minLength: 40, maxLength: COURSE_DIGEST_MAX_CHARS, description: "Markdown transcription of the course's sources: the syllabus outline, or every problem with its number and full statement, plus what the learner said about the context (exam date, what is weighted). Later sittings get this instead of the attachments." }),
	learnerAgreed: Type.Optional(Type.Boolean({ description: "Required to replace an existing digest: the learner agreed." })),
});

const setGoalsInput = Type.Object({
	goals: Type.Array(Type.Object({
		id: Type.String({ pattern: "^[a-z0-9_-]+$", description: "Lowercase slug." }),
		text: Type.String({ minLength: 3, description: "A checkable goal: \"Prove …\", \"Compute …\", \"State and use …\"." }),
		nodeIds: Type.Array(Type.String(), { description: "plan_init slugs of the nodes that serve this goal." }),
	}), { minItems: 1, maxItems: 3 }),
	learnerAgreed: Type.Optional(Type.Boolean({ description: "Required when goals are already set: the learner agreed to change them." })),
});

const literals = <T extends string>(values: readonly T[]) => Type.Union(values.map((v) => Type.Literal(v)));

const teachNextItemInput = Type.Object({
	conceptId: Type.Optional(Type.String({ minLength: 1, description: "Global concept id (optional for skill gaps; may name a new prerequisite for prereq)." })),
	dimension: Type.Optional(literals(MATH_DIMENSIONS)),
	scope: Type.String({ minLength: 3, description: "Exact part that was not taught, declined, needs reteaching, or broke." }),
	kind: literals(GAP_KINDS),
	reason: Type.String({ minLength: 2, description: "Why this needs a teach session (or why declined)." }),
	source: Type.Optional(literals(GAP_SOURCES)),
	quote: Type.Optional(Type.String({ minLength: 1, description: "Learner's own words when applicable." })),
	blocks: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Concept ids blocked or broken by this gap." })),
});

const closeInput = Type.Object({
	verdicts: Type.Array(Type.Object({
		goalId: Type.String(),
		status: Type.Union([Type.Literal("met"), Type.Literal("partial"), Type.Literal("unmet")]),
	}), { description: "One per goal set with set_goals; empty when the sitting has no goals (review and consolidation)." }),
	handoff: Type.String({ minLength: 20, description: "Markdown: what holds, what is fragile (name habits), what the next sitting should start with, and the deferred \"later\" items." }),
	teachNext: Type.Array(teachNextItemInput, { description: "Required (may be empty): structured list of gaps to teach next. Each entry opens or flags an entry in the Teach-next ledger (math/gaps.jsonl)." }),
	closeChecksSkipped: Type.Optional(Type.String({ minLength: 3, description: "Consolidation only: why some items got no blank-page close check (the learner stopped, or time ran out). Name the items." })),
	contrastSkipped: Type.Optional(Type.String({ minLength: 3, description: "Consolidation only: why a required contrast (a pair confused before) was not asked. Name the pair." })),
});

const CREDITED = new Set(["correct", "correct_slow"]);

export function timeboxTools(ctx: { chatId: string; chatStore: ChatStore; courseStore?: CourseStore; mathStore?: MathStore; weightsStore?: FsrsWeightsStore; bookStore?: BookStore }): Record<string, AgentTool<any>> {
	const record = () => ctx.chatStore.getChat(ctx.chatId);
	const ports = () => ctx.courseStore ? { chatStore: ctx.chatStore, courseStore: ctx.courseStore, ...(ctx.mathStore ? { mathStore: ctx.mathStore } : {}), ...(ctx.weightsStore ? { weights: () => ctx.weightsStore!.read() } : {}) } : null;
	return {
		[SET_GOALS_TOOL]: {
			name: SET_GOALS_TOOL,
			label: SET_GOALS_TOOL,
			description: "Set this time-boxed sitting's 1–3 goals, sized to the budget, right after plan_init. They are shown to the learner above the map. Changing goals later needs the learner's agreement (learnerAgreed).",
			parameters: setGoalsInput,
			executionMode: "sequential",
			execute: serverExecute(SET_GOALS_TOOL, setGoalsInput, async ({ goals, learnerAgreed }) => {
				const chat = record();
				if (!chat) return { ok: false, error: `Chat not found: ${ctx.chatId}` };
				const state = chat.settings?.timebox ?? {};
				if (state.closedAt) return { ok: false, error: "This sitting is closed." };
				if (state.goals?.length && !learnerAgreed) return { ok: false, error: "Goals are already set. Change them only after the learner agrees, then pass learnerAgreed: true." };
				const planIds = new Set(chat.tree?.nodes.map((n) => n.id) ?? []);
				const unknown = goals.flatMap((g) => g.nodeIds.filter((id) => !planIds.has(id)));
				if (unknown.length) return { ok: false, error: `Not plan_init slugs: ${unknown.join(", ")}. Call plan_init first, then use its slugs.` };
				const next: SessionGoal[] = goals.map((g) => ({ ...g, status: "open" }));
				ctx.chatStore.saveSettings(ctx.chatId, { ...chat.settings, timebox: { ...state, goals: next } });
				// Book courses (docs/book-courses-plan.md §5.2): goals follow the book and fit the time. Warnings only.
				const bookWarnings = (() => {
					if (!ctx.courseStore || !ctx.bookStore) return [];
					const bctx = { chatId: ctx.chatId, chatStore: ctx.chatStore, courseStore: ctx.courseStore, bookStore: ctx.bookStore, ...(ctx.mathStore ? { mathStore: ctx.mathStore } : {}) };
					const b = bookContextOf(bctx);
					if (!b) return [];
					const p = ports();
					const states = new Map((p ? courseViews(p, b.course, { excludeChatId: ctx.chatId }) : []).map((v) => [v.id, v.state]));
					const budget = chat.settings?.timeboxMin ? chat.settings.timeboxMin + (state.extendedMin ?? 0) : undefined;
					return [...bookGoalWarnings({ pack: b.pack, index: b.index, book: b.book, goalNodeIds: goals.flatMap((g) => g.nodeIds), states, ...(budget ? { budgetMin: budget } : {}) }), positionNote(bctx) ?? ""].filter(Boolean);
				})();
				return { text: JSON.stringify({ ok: true, goals: next.map((g) => g.id), ...(state.goals?.length ? { changed: true } : {}), ...(bookWarnings.length ? { book: bookWarnings } : {}) }), details: { ok: true, goals: next } };
			}),
		},
		[CLOSE_SESSION_TOOL]: {
			name: CLOSE_SESSION_TOOL,
			label: CLOSE_SESSION_TOOL,
			description: "End this time-boxed sitting after the close ritual (one blank-page retrieval per goal). Give a verdict per goal, the hand-off, and teachNext (required array, may be empty: gaps that need a teach session next; each opens or flags an entry in the Teach-next ledger). \"met\" needs credited evidence on EVERY node of the goal in this session; a goal with an untaught or uncredited node is partial. A consolidation sitting needs a close check (record_review with check: \"close\") on every item it attempted, unless closeChecksSkipped says why not. Afterwards the session is read-only and the learner continues in a new one seeded with the hand-off.",
			parameters: closeInput,
			executionMode: "sequential",
			execute: serverExecute(CLOSE_SESSION_TOOL, closeInput, async ({ verdicts, handoff, teachNext, closeChecksSkipped, contrastSkipped }) => {
				const chat = record();
				if (!chat) return { ok: false, error: `Chat not found: ${ctx.chatId}` };
				const state = chat.settings?.timebox ?? {};
				if (state.closedAt) return { ok: false, error: "This sitting is already closed." };
				const goals = state.goals ?? [];
				const byId = new Map(verdicts.map((v) => [v.goalId, v.status]));
				const missing = goals.filter((g) => !byId.has(g.id)).map((g) => g.id);
				if (missing.length) return { ok: false, error: `Give a verdict for every goal; missing: ${missing.join(", ")}.` };
				const evidence = ctx.mathStore
					? evidenceOf(ctx.mathStore.attempts().filter((a) => a.chatId === ctx.chatId))
					: evidenceFromMessages(chat.messages);
				// Standard-mode sessions record no evidence: enforce whenever math mode is on (even with 0 evidence) or evidence exists.
				if (chat.settings?.profile === "math" || evidence.length > 0) {
					// MET MEANS EVERY NODE (owner, 2026-11-21): one credited node let a
					// goal with an untaught node and a partial blank-page answer pass.
					const uncredited = (g: SessionGoal) => g.nodeIds.filter((id) => !evidence.some((e) => e.nodeId === id && CREDITED.has(e.outcome) && e.hints <= 1));
					const unbacked = goals.filter((g) => byId.get(g.id) === "met" && (g.nodeIds.length === 0 || uncredited(g).length > 0));
					if (unbacked.length) return { ok: false, error: `"met" needs credited evidence on every node of the goal. Missing: ${unbacked.map((g) => `${g.id} (${uncredited(g).join(", ") || "no nodes"})`).join("; ")}. Mark it partial, or record the evidence first.` };
				}
				if (chat.kind === "review" && chat.settings?.consolidate && ctx.mathStore && !closeChecksSkipped) {
					const here = ctx.mathStore.attempts().filter((a) => a.chatId === ctx.chatId);
					const closed = new Set(here.filter((a) => a.role === "check" && a.check === "close").map((a) => a.conceptId));
					const owed = [...new Set(here.filter((a) => a.role === "attempt" && a.outcome !== "untaught").map((a) => a.conceptId))].filter((id) => !closed.has(id));
					if (owed.length) return { ok: false, error: `No blank-page close check yet on: ${owed.join(", ")}. Ask one per item and grade it with record_review check: "close", or pass closeChecksSkipped with the reason.` };
				}
				// B2: a pair confused before gets its side-by-side question before any review/consolidation sitting closes.
				if (chat.kind === "review" && ctx.mathStore && !contrastSkipped) {
					const partners = pickedItems(chat.messages)?.contrastPartners ?? [];
					const owedPairs = owedContrasts(ctx.mathStore.graph(), ctx.mathStore.attempts(), ctx.chatId, partners);
					if (owedPairs.length) return { ok: false, error: `Required contrast not asked yet: ${owedPairs.map((p) => `${p.itemId} vs ${p.partner}`).join("; ")}. Ask one side-by-side question and grade it with record_review check: "contrast", pairWith, or pass contrastSkipped with the reason.` };
				}
				const closedGoals = goals.map((g) => ({ ...g, status: byId.get(g.id) ?? g.status }));
				const closedNow = Date.now();
				const closedAt = new Date(closedNow).toISOString();
				const recordedTeachNext: ClosedTeachNextItem[] = [];
				const summaryLines: string[] = [];
				const touchedGapIds = new Set<string>();
				if (ctx.mathStore) {
					for (const item of teachNext) {
						const res = recordGapEntry(ctx.mathStore, ctx.chatId, {
							kind: item.kind,
							scope: item.scope,
							conceptId: item.conceptId,
							dimension: item.dimension,
							source: item.source,
							quote: item.quote,
							reason: item.reason,
							blocks: item.blocks,
						}, closedNow);
						touchedGapIds.add(res.gap.gapId);
						recordedTeachNext.push({
							gapId: res.gap.gapId,
							...(res.gap.conceptId ? { conceptId: res.gap.conceptId } : {}),
							scope: res.gap.scope,
							kind: res.gap.kind,
							action: res.action,
							flagCount: res.gap.flagCount,
						});
						summaryLines.push(formatGapSummaryLine(res.gap, res.action));
					}
					// Also surface any gaps opened/flagged earlier in this sitting (via log_gap or record_review).
					const allGaps = foldGaps(ctx.mathStore.gaps());
					for (const g of allGaps) {
						if (touchedGapIds.has(g.gapId)) continue;
						const hereEvents = g.events.filter((e) => e.chatId === ctx.chatId && (e.op === "open" || e.op === "flag" || e.op === "decline" || e.op === "reopen"));
						if (!hereEvents.length) continue;
						const firstOp = hereEvents[0]!.op;
						const action: ClosedTeachNextItem["action"] = firstOp === "open" ? (g.status === "declined" ? "declined" : "opened") : firstOp === "decline" ? "declined" : firstOp === "reopen" ? "reopened" : "flagged";
						recordedTeachNext.push({
							gapId: g.gapId,
							...(g.conceptId ? { conceptId: g.conceptId } : {}),
							scope: g.scope,
							kind: g.kind,
							action,
							flagCount: g.flagCount,
						});
						summaryLines.push(formatGapSummaryLine(g, action));
					}
				} else if (teachNext.length) {
					for (const item of teachNext) {
						recordedTeachNext.push({
							...(item.conceptId ? { conceptId: item.conceptId } : {}),
							scope: item.scope,
							kind: item.kind,
							action: item.kind === "declined" ? "declined" : "opened",
						});
					}
				}
				const breaks = state.breaks?.map(([s, e]): [number, number | null] => (e === null ? [s, closedNow] : [s, e]));
				ctx.chatStore.saveSettings(ctx.chatId, {
					...chat.settings,
					timebox: {
						...state,
						...(breaks ? { breaks } : {}),
						goals: closedGoals,
						handoff,
						...(recordedTeachNext.length ? { teachNext: recordedTeachNext } : {}),
						closedAt,
					},
				});
				// The course keeps the sitting's verdicts and hand-off (course-plans-plan.md §4).
				const p = ports();
				if (p) { try { syncSitting(p, ctx.chatId); } catch (error) { console.error(`[course] sitting sync failed for ${ctx.chatId}:`, error); } }
				return {
					text: JSON.stringify({
						ok: true,
						closedAt,
						goals: closedGoals.map((g) => `${g.id}: ${g.status}`),
						...(summaryLines.length ? { teachNextSummary: summaryLines } : {}),
					}),
					details: { ok: true, goals: closedGoals, handoff, closedAt, ...(recordedTeachNext.length ? { teachNext: recordedTeachNext } : {}), ...(summaryLines.length ? { teachNextSummary: summaryLines } : {}) },
				};
			}),
		},
		...(ctx.courseStore ? { [RECORD_DIGEST_TOOL]: recordDigestTool(ctx.chatId, ports) } : {}),
	};
}

/** record_digest (course-plans-plan.md §4): the course's sources, transcribed once. */
export function recordDigestTool(chatId: string, ports: () => CoursePorts | null): AgentTool<any> {
	return {
		name: RECORD_DIGEST_TOOL,
		label: RECORD_DIGEST_TOOL,
		description: "Write this course's digest once, after reading its sources and attachments: the syllabus outline, or every problem with its number and statement, plus the learner's context. Later sittings receive the digest instead of the attachments. Replacing an existing digest needs the learner's agreement (learnerAgreed).",
		parameters: recordDigestInput,
		execute: serverExecute(RECORD_DIGEST_TOOL, recordDigestInput, async ({ digest, learnerAgreed }) => {
			const p = ports();
			if (!p) return { ok: false, error: "Courses are not available here." };
			const course = courseOfChat(p, chatId) ?? ensureCourseForChat(p, chatId);
			if (!course) return { ok: false, error: `Chat not found: ${chatId}` };
			if (course.digest && !learnerAgreed) return { ok: false, error: "This course already has a digest. Replace it only after the learner agrees, then pass learnerAgreed: true." };
			saveDigest(p, course, digest.trim());
			return { text: JSON.stringify({ ok: true, courseId: course.id, chars: digest.trim().length }), details: { ok: true, courseId: course.id } };
		}),
	};
}
