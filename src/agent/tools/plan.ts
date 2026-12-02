import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { PlanToolResult, PlanTree } from "../../core/contracts.ts";
import type { ChatStore } from "../../core/ports.ts";
import { createTree, PlanTreeError } from "../../core/plan-tree.ts";
import { parseMermaidPlan } from "./mermaid-plan.ts";
import { evidenceFromMessages, nodeStatus } from "../../core/math-evidence.ts";
import { budgetNodeLimit } from "../../core/session-clock.ts";
import { COURSE_MAP_SOFT_LIMIT, droppedEvidencedNodes, type CourseStore } from "../../core/course.ts";
import { ensureCourseForChat, evidencedCourseNodes, saveCourseMap, courseOfChat } from "../../core/course-ops.ts";
import {
	CONCEPT_KINDS, newConceptIdProblem, sanitizeChecks, scopeProblems, similarConcepts, withEdges,
	type Concept, type ConceptScopeInput, type MathStore,
} from "../../core/math-concepts.ts";
import { foldGaps, newGapEventId, openGapsFor } from "../../core/math-gaps.ts";
import { storeSnapshot } from "../../core/memory/items.ts";
import { recordGapEntry } from "./gaps.ts";
import type { BookStore } from "../../core/book.ts";
import { bookContextOf, bookItemsInput, bookPlan, positionNote } from "./book.ts";

/** The binding-id reminder riding plan_init's slim content (owner,
 *  2026-10-09): plan_init is the exact moment the node ids become
 *  load-bearing — every later quiz/explain call must reference one. The
 *  field-drop incidents (tools_fails_2) showed the turn's tail is where
 *  discipline slips; the reminder lands right there. */
const PLAN_NODE_IDS_REMINDER =
	"These are the plan's node ids — the only valid nodeId values for every quiz and explain call from here on. Reference them exactly.";

/** What the plan tools close over (the plan-tree half of the tool context). */
export interface PlanToolContext {
	chatId: string;
	/** The storage port plan tools persist through. */
	chatStore: ChatStore;
	/** Courses (docs/course-plans-plan.md): present = a time-boxed teach
	 *  session's map is its course's map. Absent in bare tests. */
	courseStore?: CourseStore;
	/** The global math record (concepts + attempts): present = math-mode node ids are global concepts. */
	mathStore?: MathStore;
	/** Book packs: present = a book course's map is generated from its book (tools/book.ts). */
	bookStore?: BookStore;
}

/**
 * The plan tool — AUTHOR-ONCE protocol (2026-09-03 design pass): the teacher
 * WRITES the map and never tracks progress. One tool, plan_init, takes the
 * whole dependency map as a mermaid `graph TD` block:
 *
 *   - call it ONCE right after the probe concludes, to present the map (the
 *     LEARNER'S ACCEPTANCE of the presented plan, not this call, ends
 *     planning — docs/archive/probe-teach-split.md §4)
 *   - statuses (current / visited / upcoming) are DERIVED from the quiz
 *     nodeId tags the teacher fires (contracts.ts derivePlanStatuses) — the
 *     teacher never declares them, and there is no "done" bookkeeping
 *   - re-call it any time the map is wrong: the new block replaces the tree
 *     wholesale. Node slugs are permanent — the map tracks nothing between
 *     rewrites
 *   - checks name the node they assess (quiz nodeId, validated against the
 *     live tree at the call boundary) — that tag is the only thing statuses
 *     derive from
 *
 * The former mutation tools (add/update/remove node/edge, set_current,
 * mark_done) are gone by design: restructuring is a rewrite, tracking is
 * derived. SERVER-SIDE with execute: parse → validate → persist. The
 * result is CONTEXT-SLIM (owner, context diet 2026-10-09): the model
 * WROTE the mermaid one message ago, so content never echoes the tree —
 * it carries the validated nodeIds + the binding-nodeId reminder (the
 * exact moment the ids become load-bearing); `details` keeps the full
 * tree for the record and the plan popup (latestTree reads it — the
 * agent-invisible channel, serializer-verified).
 */
const conceptScopeInput = Type.Object({
	id: Type.String({ description: "The node id (a NEW global concept id)." }),
	kind: Type.Union(CONCEPT_KINDS.map((k) => Type.Literal(k))),
	statement: Type.String({ description: "Exactly what is tested: the definition with every clause, the theorem with every hypothesis, or the technique's steps and when it applies." }),
	checks: Type.Optional(Type.Object({ K: Type.Optional(Type.String()), U: Type.Optional(Type.String()), S: Type.Optional(Type.String()), P: Type.Optional(Type.String()) }, { additionalProperties: false })),
	summary: Type.Optional(Type.String()),
});

const planInitInput = Type.Object({
	concepts: Type.Optional(Type.Array(conceptScopeInput, {
		description: "Math mode: the scope of every NEW concept in the map (node ids are global concepts shared by all sessions; ids that already exist are reused and need no entry). " +
			"One concept = one testable unit: one definition, theorem, technique, example family or fact.",
	})),
	mermaid: Type.String({
		minLength: 1,
		description:
			"A mermaid graph block (any direction), e.g.:\ngraph TD\n  primitives[Number primitives] --> operators[Arithmetic operators] --> expressions[Evaluating expressions]\n" +
			"The only strict rule: ids are permanent lowercase slugs (a-z, 0-9, hyphens/underscores) — checks reference them via nodeId. " +
			"Titles are free single-line text; `-->` means 'from = prerequisite' (chains fine); no subgraphs, styles, or classes.",
	}),
});

/** plan_init in a book course (docs/book-courses-plan.md §4): the spine is
 *  generated from the bound items; mermaid carries detours only. */
const bookPlanInitInput = Type.Object({
	bookItems: Type.Optional(bookItemsInput),
	concepts: Type.Optional(Type.Array(conceptScopeInput, { description: "The scope of every NEW detour concept in mermaid (book items take the book's statement automatically)." })),
	mermaid: Type.Optional(Type.String({
		description: "Detour nodes only (not from the book), e.g.:\ngraph TD\n  epsilon-delta-warmup[ε-δ warm-up] --> limit-def-2-1\n" +
			"An edge may point at a spine node's concept id. Omit to keep the map's current detours.",
	})),
});

/** Math mode's soft scope guard (2026-11-18): past this many nodes, or from
 *  the third map of a session on, plan_init still succeeds but says so. The
 *  2026-11 session analysis found math-mode goals receding as maps were
 *  rebuilt finer and finer (one session: four maps, 35 nodes). */
export const MATH_PLAN_NODE_SOFT_LIMIT = 15;
export const MATH_PLAN_REWRITE_SOFT_LIMIT = 2;

/** How many earlier plan_init calls in this record succeeded. */
export function successfulPlanInits(messages: readonly unknown[]): number {
	let count = 0;
	for (const raw of messages as Array<{ role?: unknown; toolName?: unknown; isError?: unknown; details?: unknown }>) {
		if (raw?.role !== "toolResult" || raw.toolName !== "plan_init" || raw.isError === true) continue;
		if ((raw.details as { ok?: unknown } | undefined)?.ok === true) count++;
	}
	return count;
}

/** The math-mode scope warnings for a map about to be saved; empty when none. */
export function mathPlanWarnings(nodeCount: number, earlierMaps: number): string[] {
	const warnings: string[] = [];
	if (nodeCount > MATH_PLAN_NODE_SOFT_LIMIT) {
		warnings.push(`This map has ${nodeCount} nodes. A math-mode session goal should fit in about 6–${MATH_PLAN_NODE_SOFT_LIMIT}: ` +
			"keep the path to the goal and leave the rest for a later session, telling the learner what was deferred.");
	}
	if (earlierMaps >= MATH_PLAN_REWRITE_SOFT_LIMIT) {
		warnings.push(`This is map number ${earlierMaps + 1} for this session. Each rebuild moves the goal further away: ` +
			"prefer inserting the one missing prerequisite on the current path, and ask the learner before widening the goal.");
	}
	return warnings;
}

/** A course map's guard (course-plans-plan.md §4): the map is not cut to the
 *  sitting; it only warns when it grows past one course's worth. */
export function courseMapWarnings(nodeCount: number, earlierMaps: number): string[] {
	const warnings: string[] = [];
	if (nodeCount > COURSE_MAP_SOFT_LIMIT) {
		warnings.push(`This course map has ${nodeCount} nodes. Past about ${COURSE_MAP_SOFT_LIMIT}, ask the learner whether this is two courses.`);
	}
	if (earlierMaps >= MATH_PLAN_REWRITE_SOFT_LIMIT) {
		warnings.push(`This is map number ${earlierMaps + 1} for this sitting. Prefer inserting the one missing prerequisite, and keep every existing node id.`);
	}
	return warnings;
}

/** A time-boxed sitting's scope guard: only NEW nodes count (not ones already solid here or held on the global record). */
export function budgetPlanWarnings(nodeIds: readonly string[], messages: readonly unknown[], budgetMin: number, math: boolean, earlierMaps: number, held: (id: string) => boolean = () => false): string[] {
	const evidence = evidenceFromMessages(messages);
	const fresh = nodeIds.filter((id) => nodeStatus(id, evidence) !== "solid" && !held(id));
	const limit = budgetNodeLimit(budgetMin, math);
	const warnings: string[] = [];
	if (fresh.length > limit) {
		warnings.push(`This map has ${fresh.length} new nodes, but a ${budgetMin}-minute sitting fits about ${limit}. ` +
			"Keep the path to this sitting's goals, put the rest on the hand-off's \"later\" list, and tell the learner what was deferred.");
	}
	if (earlierMaps >= MATH_PLAN_REWRITE_SOFT_LIMIT) {
		warnings.push(`This is map number ${earlierMaps + 1} for this sitting. Prefer inserting the one missing prerequisite, and ask the learner before widening the goal.`);
	}
	return warnings;
}

export function planTools(ctx: PlanToolContext, options: { mathMode?: boolean } = {}): Record<string, AgentTool<any>> {
	const chat = ctx.courseStore ? ctx.chatStore.getChat(ctx.chatId) : null;
	const inCourse = !!chat && (!!chat.settings?.courseId || (!!chat.settings?.timeboxMin && (chat.kind ?? "teach") === "teach"));
	const bookCourse = !!chat && !!ctx.courseStore && !!bookContextOf({ chatId: ctx.chatId, chatStore: ctx.chatStore, courseStore: ctx.courseStore, ...(ctx.bookStore ? { bookStore: ctx.bookStore } : {}), ...(ctx.mathStore ? { mathStore: ctx.mathStore } : {}) });
	const size = bookCourse
		? "This session is a sitting of a BOOK COURSE: the map is generated from the book. Pass `bookItems` to bind the items of the slice you are about to teach (the spine nodes and the book's edges are added for you); `mermaid` holds only detour nodes. "
		: inCourse
		? "This session is a sitting of a COURSE: the map is the whole course's map, as many nodes as the learner's material needs (the full syllabus or problem set), one reasoning step per node. Keep every existing node id; the sitting's goals (set_goals) are the slice that fits the time. "
		: "5–15 nodes: a map, not a syllabus — one reasoning step per node, compress. ";
	return {
		plan_init: {
			name: "plan_init",
			label: "plan_init",
			description:
				"Write or REWRITE this session's plan map — the dependency graph the learner follows live in the plan window. " +
				"Call once right after the probe concludes, to present the map; re-call whenever the map is wrong (the new block replaces the old tree). " +
				"A mermaid graph block (any direction): one node per line (`slug[Short Title]` — slugs are permanent lowercase ids: a-z, 0-9, hyphens/underscores), " +
				"`-->` edges meaning 'from must be understood before to' (chains fine). " + size +
				"Every check you fire names the node it assesses via `nodeId`; where the lesson stands derives from those tags." +
				(options.mathMode
					? " MATH MODE: node ids are GLOBAL concept ids shared by every session. Reuse the id of an existing concept for the same idea (search_evidence finds them), so its evidence and memory carry over. " +
						"Every NEW id needs an entry in `concepts`: kind and statement (exactly what is tested; one concept = one testable unit). New ids must name the idea specifically (not \"definition\" or \"held\")."
					: ""),
			parameters: bookCourse ? bookPlanInitInput : planInitInput,
			executionMode: "sequential",
			execute: serverExecute("plan_init", bookCourse ? bookPlanInitInput : planInitInput, async (input: { mermaid?: string; concepts?: Array<ConceptScopeInput & { id: string }>; bookItems?: Array<{ itemId: string; conceptId: string; relation?: "same" | "variant"; variantOf?: string; learnerConfirmed?: boolean }> }) => {
				const { chatId, chatStore } = ctx;
				const { mermaid, concepts } = input;
				const record = chatStore.getChat(chatId);
				if (!record) return { ok: false, error: `Chat not found: ${chatId}` };

				const parsed = mermaid?.trim() ? parseMermaidPlan(mermaid) : null;
				if (parsed && (!parsed.ok || !parsed.plan)) {
					// The parser collects every problem; the teacher fixes and retries.
					// No tree echo — the model needs the problems, not a restatement of
					// the map it is rewriting (owner, context diet 2026-10-09).
					return { ok: false, error: parsed.problems.join("\n") };
				}
				// BOOK COURSES (docs/book-courses-plan.md §4): the spine is the map; mermaid adds detours.
				const book = ctx.courseStore
					? bookPlan({ chatId, chatStore, courseStore: ctx.courseStore, ...(ctx.bookStore ? { bookStore: ctx.bookStore } : {}), ...(ctx.mathStore ? { mathStore: ctx.mathStore } : {}) }, {
						...(input.bookItems ? { bookItems: input.bookItems } : {}),
						...(parsed?.plan ? { detours: parsed.plan } : {}),
					})
					: null;
				if (book && "error" in book) return { ok: false, error: book.error };
				if (!book && !parsed?.plan) return { ok: false, error: "mermaid is required: the map as a mermaid graph block." };
				try {
					// createTree validates the structure (duplicate ids, missing
					// edge endpoints, self-loops, cycles → PlanTreeError).
					const next = book ? createTree(book.tree.nodes, book.tree.edges) : createTree(parsed!.plan!.nodes, parsed!.plan!.edges);
					if (book && next.nodes.length === 0) return { ok: false, error: "The map is empty: bind the slice's items with bookItems (book_read shows their ids)." };
					// GLOBAL CONCEPTS (docs/global-concepts-plan.md): in math mode a node id IS a concept id.
					const scopes = [...(concepts ?? []), ...(book?.scopes.filter((s) => !(concepts ?? []).some((c) => c.id === s.id)) ?? [])];
					const conceptPlan = (options.mathMode || book) && ctx.mathStore ? planConcepts(ctx.mathStore, next, scopes, chatId) : null;
					if (conceptPlan && conceptPlan.problems.length) return { ok: false, error: conceptPlan.problems.join("\n") };
					const budget = record.settings?.timeboxMin;
					// THE MAP IS THE COURSE'S (course-plans-plan.md §4): a time-boxed
					// teach session's map is its course's full map; the budget
					// limits the goals (set_goals), not the map.
					const ports = ctx.courseStore ? { chatStore, courseStore: ctx.courseStore, ...(ctx.mathStore ? { mathStore: ctx.mathStore } : {}) } : null;
					const courseSitting = !!ports && (!!budget && (record.kind ?? "teach") === "teach" || !!record.settings?.courseId);
					const course = ports && courseSitting ? courseOfChat(ports, chatId) ?? ensureCourseForChat(ports, chatId) : null;
					if (ports && course) {
						const dropped = droppedEvidencedNodes(course, next, evidencedCourseNodes(ports, course));
						if (dropped.length) {
							return { ok: false, error: `The course map must keep every node that has evidence (they are memory keys): ${dropped.join(", ")}. Add them back; you may add new nodes and edges.` };
						}
					}
					const warnings = course
						? courseMapWarnings(next.nodes.length, successfulPlanInits(record.messages))
						: budget
							? budgetPlanWarnings(next.nodes.map((n) => n.id), record.messages, budget + (record.settings?.timebox?.extendedMin ?? 0), options.mathMode === true, successfulPlanInits(record.messages), conceptPlan?.held ?? (() => false))
							: options.mathMode ? mathPlanWarnings(next.nodes.length, successfulPlanInits(record.messages)) : [];
					if (conceptPlan) conceptPlan.commit();
					// R6: dropping an uncredited plan node marks it `declined`; planning a node with open gaps marks them `planned`.
					const declinedNodes: string[] = [];
					const plannedGaps: Array<{ gapId: string; conceptId?: string; scope: string }> = [];
					if ((options.mathMode || book) && ctx.mathStore) {
						const t = Date.now();
						const at = new Date(t).toISOString();
						const nextIds = new Set(next.nodes.map((n) => n.id));
						const prevNodes = record.tree?.nodes ?? [];
						const sittingAttempts = ctx.mathStore.attempts().filter((a) => a.chatId === chatId && !a.implicit);
						const creditedHere = new Set(
							sittingAttempts
								.filter((a) => (a.outcome === "correct" || a.outcome === "correct_slow") && a.hints <= 1)
								.map((a) => a.conceptId),
						);
						for (const oldNode of prevNodes) {
							if (nextIds.has(oldNode.id) || creditedHere.has(oldNode.id) || conceptPlan?.held(oldNode.id)) continue;
							recordGapEntry(ctx.mathStore, chatId, {
								kind: "declined",
								conceptId: oldNode.id,
								scope: oldNode.title,
								source: "learner",
								reason: "Dropped from session plan map.",
							}, t);
							declinedNodes.push(oldNode.id);
						}
						const folded = foldGaps(ctx.mathStore.gaps());
						const plannedSeen = new Set<string>();
						for (const node of next.nodes) {
							for (const g of openGapsFor(folded, node.id)) {
								if (plannedSeen.has(g.gapId)) continue;
								plannedSeen.add(g.gapId);
								if (g.status === "open") {
									ctx.mathStore.appendGap({
										id: newGapEventId(t),
										op: "plan",
										gapId: g.gapId,
										at,
										chatId,
									});
								}
								plannedGaps.push({ gapId: g.gapId, ...(g.conceptId ? { conceptId: g.conceptId } : {}), scope: g.scope });
							}
						}
					}
					chatStore.saveTree(chatId, next);
					if (ports && course) saveCourseMap(ports, course, next, chatId);
					if (book) book.commit();
					// Context diet: content = the validated nodeIds + the reminder (the
				// ids just became binding for every quiz/explain call); details =
					// the full tree for the record/UI — the plan popup's latestTree
					// seam, agent-invisible (the serializer sends content only).
					return {
						text: JSON.stringify({
							ok: true,
							nodeIds: next.nodes.map((n) => n.id),
							reminder: PLAN_NODE_IDS_REMINDER,
							...(conceptPlan?.reused.length ? { reusedConcepts: conceptPlan.reused, reuseNote: "These ids already existed: their evidence and memory carry over. If one is a different idea that only shares the id, rename that node and re-call plan_init." } : {}),
							...(conceptPlan?.similar.length ? { possibleDuplicates: conceptPlan.similar } : {}),
							...(plannedGaps.length ? { plannedGaps } : {}),
							...(declinedNodes.length ? { declinedNodes } : {}),
							...(warnings.length > 0 && !book ? { scopeWarnings: warnings } : {}),
							...(book ? { book: positionNote({ chatId, chatStore, courseStore: ctx.courseStore!, ...(ctx.bookStore ? { bookStore: ctx.bookStore } : {}), ...(ctx.mathStore ? { mathStore: ctx.mathStore } : {}) }) } : {}),
						}),
						details: { ok: true, tree: next },
					};
				} catch (err) {
					if (err instanceof PlanTreeError) return { ok: false, error: err.message };
					throw err;
				}
			}),
		},
	};
}
/**
 * Resolve a math-mode map against the global concepts: existing ids are
 * reused (echoed with their stored title), new ids need a scope and a
 * specific id; likely duplicates of existing concepts are flagged. Nothing is
 * written until `commit` (after the rest of plan_init's checks pass).
 */
export function planConcepts(store: MathStore, tree: PlanTree, scopes: ReadonlyArray<ConceptScopeInput & { id: string }>, chatId: string) {
	const graph = store.graph();
	const byId = new Map(scopes.map((s) => [s.id, s]));
	const problems: string[] = [];
	const reused: Array<{ id: string; title: string; kind: string; statement: string }> = [];
	const similar: Array<{ node: string; existing: string; title: string }> = [];
	const created: Concept[] = [];
	const now = new Date().toISOString();
	const inMap = new Set(tree.nodes.map((n) => n.id));
	for (const extra of byId.keys()) if (!inMap.has(extra)) problems.push(`concepts names "${extra}", which is not a node of the map.`);
	for (const node of tree.nodes) {
		const existing = graph.concepts[node.id];
		if (existing) {
			reused.push({ id: node.id, title: existing.title, kind: existing.kind, statement: existing.statement });
			continue;
		}
		const idProblem = newConceptIdProblem(node.id);
		if (idProblem) { problems.push(idProblem); continue; }
		const scope = byId.get(node.id);
		const scopeIssues = scopeProblems(node.id, scope);
		const lookalikes = similarConcepts(graph, `${node.title} ${scope?.statement ?? ""}`, { exclude: inMap });
		for (const hit of lookalikes) similar.push({ node: node.id, existing: hit.concept.id, title: hit.concept.title });
		if (scopeIssues.length || !scope) {
			const hint = lookalikes.length ? [`  (${node.id} may be the existing ${lookalikes.map((h) => `"${h.concept.id}" (${h.concept.title})`).join(" or ")}: if so, use that id instead.)`] : [];
			problems.push(...scopeIssues, ...hint);
			continue;
		}
		const summary = scope.summary ?? node.summary;
		const checks = sanitizeChecks(scope.checks);
		created.push({
			id: node.id,
			title: node.title,
			...(summary ? { summary } : {}),
			kind: scope.kind,
			statement: scope.statement.trim(),
			...(checks ? { checks } : {}),
			createdAt: now,
			createdIn: chatId,
			status: "active",
		});
	}
	const snapshot = new Map(storeSnapshot(store, Date.now()).map((item) => [item.id, item]));
	return {
		problems,
		reused,
		similar,
		/** Solid on the global record and fresh: not new material for the budget guard. */
		held: (id: string) => { const item = snapshot.get(id); return !!item && item.mastery === "solid" && !item.stale; },
		commit() {
			const latest = store.graph();
			const concepts = { ...latest.concepts };
			for (const c of created) if (!concepts[c.id]) concepts[c.id] = c;
			store.saveGraph(withEdges({ ...latest, concepts }, tree.edges, chatId));
		},
	};
}
