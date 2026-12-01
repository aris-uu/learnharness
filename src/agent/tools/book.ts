/**
 * The book tools (docs/book-courses-plan.md §5.5): in a book-course sitting
 * the prober and the teacher read the book through these, so statements are
 * quoted from the pack, never typed from memory. Plus `book_start` and
 * `book_skip`, the learner's choices about where to go, and the book branch
 * of plan_init (`bookPlan`): the spine becomes the map.
 */
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { ChatStore } from "../../core/ports.ts";
import type { PlanEdge, PlanNode, PlanTree } from "../../core/contracts.ts";
import type { CourseRecord, CourseStore } from "../../core/course.ts";
import type { Attempt, MathStore } from "../../core/math-concepts.ts";
import { ratingFor } from "../../core/memory/review.ts";
import { isConceptItem, itemBlock, searchBook, tocEntries, type BookIndex, type BookItem, type BookPack, type BookStore } from "../../core/book.ts";
import { bookPosition, bookSpine, exerciseLabel, exerciseTag, itemLabel, scopeFromItem, scopeLeaves, spineMap, type BookBinding, type BookExerciseRecord, type CourseBook } from "../../core/book-course.ts";
import { renderBookPage } from "./book-page.ts";
import { courseOfChat, openCourseBook, saveCourseBook, taughtInCourse, type CoursePorts } from "../../core/course-ops.ts";

export interface BookToolContext {
	chatId: string;
	chatStore: ChatStore;
	courseStore: CourseStore;
	bookStore: BookStore;
	mathStore?: MathStore;
}

export const BOOK_TOOL_NAMES = ["book_toc", "book_read", "book_item", "book_search", "book_page", "book_start", "book_skip", "book_exercise", "book_solution"] as const;
/** What a book practice session gets (no start or skip: it is not a sitting). */
export const BOOK_PRACTICE_TOOL_NAMES = ["book_toc", "book_read", "book_item", "book_search", "book_page", "book_exercise", "book_solution"] as const;

/** The fence that shows an item as a book block in chat (components/book-block.tsx renders it). */
export const bookFence = (bookId: string, itemId: string) => "```book\n" + `${bookId}/${itemId}` + "\n```";
/** A section read in one call stops here; longer ones are read by item range. */
const READ_CAP_CHARS = 40_000;

const portsOf = (ctx: BookToolContext): CoursePorts => ({
	chatStore: ctx.chatStore, courseStore: ctx.courseStore, bookStore: ctx.bookStore, ...(ctx.mathStore ? { mathStore: ctx.mathStore } : {}),
});

/** The chat's book course and its pack, or null: a sitting's course, or a book practice session's. */
export function bookContextOf(ctx: Omit<BookToolContext, "bookStore"> & { bookStore?: BookStore }): { course: CourseRecord; book: CourseBook; pack: BookPack; index: BookIndex } | null {
	if (!ctx.bookStore) return null;
	const practice = ctx.chatStore.getChat(ctx.chatId)?.settings?.bookPractice;
	const course = practice ? ctx.courseStore.get(practice.courseId) : courseOfChat({ chatStore: ctx.chatStore, courseStore: ctx.courseStore }, ctx.chatId);
	if (!course?.book) return null;
	const opened = openCourseBook({ bookStore: ctx.bookStore }, course);
	return opened ? { course, ...opened } : null;
}

function sectionSlice(pack: BookPack, index: BookIndex, sectionId: string, from?: string, to?: string): string | { error: string } {
	const markdown = pack.sections.get(sectionId);
	if (markdown === undefined) {
		const known = index.sectionOrder.includes(sectionId);
		return { error: known ? `§${sectionId} is not transcribed yet: the pack has no text for it. Tell the learner; don't reconstruct it from memory.` : `No section "${sectionId}". book_toc lists the sections.` };
	}
	if (!from && !to) return markdown;
	const items = index.bySection.get(sectionId) ?? [];
	const a = from ? items.find((i) => i.id === from) : items[0];
	const b = to ? items.find((i) => i.id === to) : items.at(-1);
	if (!a || !b) return { error: `${!a ? from : to} is not an item of §${sectionId}. Items: ${items.map((i) => i.id).join(", ")}.` };
	if (a.order > b.order) return { error: `fromItem "${a.id}" comes after toItem "${b.id}" in §${sectionId}.` };
	const lines = markdown.split(/\r?\n/);
	const next = items.find((i) => i.order > b.order);
	const start = from ? a.line - 1 : 0;
	const end = to ? (next ? next.line - 1 : lines.length) : lines.length;
	return lines.slice(start, end).join("\n");
}

export function bookTools(ctx: BookToolContext, options: { only?: readonly string[] } = {}): Record<string, AgentTool<any>> {
	const open = () => bookContextOf(ctx);
	const noBook = { ok: false, error: "This sitting is not in a book course, or its book is not installed." };
	const tools: AgentTool<any>[] = [
		{
			name: "book_toc",
			label: "book_toc",
			description: "The book's table of contents: every section with its pages, item and exercise counts, and whether it is in this course's scope or skipped.",
			parameters: Type.Object({}),
			execute: serverExecute("book_toc", Type.Object({}), async () => {
				const b = open();
				if (!b) return noBook;
				const inScope = new Set(scopeLeaves(b.pack.manifest.toc, b.book.scope).map((l) => l.id));
				return tocEntries(b.pack.manifest.toc).map((e) => {
					const items = b.index.bySection.get(e.id);
					const counts = items ? ` · ${items.filter(isConceptItem).length} items, ${items.filter((i) => i.kind === "exercise").length} exercises` : "";
					const leaf = !(e.children?.length);
					const marks = [leaf && !b.pack.sections.has(e.id) ? "not transcribed" : "", items && !inScope.has(e.id) ? "out of scope" : "", b.book.skip.includes(e.id) ? "skipped" : "", e.optional ? "optional" : ""].filter(Boolean).join(", ");
					return `${"  ".repeat(e.depth)}- \`${e.id}\` ${e.number ?? ""} ${e.title}${e.pages ? ` (pp. ${e.pages[0]}–${e.pages[1]})` : ""}${counts}${marks ? ` [${marks}]` : ""}`;
				}).join("\n");
			}),
		},
		{
			name: "book_read",
			label: "book_read",
			description: "Read a section of the book verbatim (its prose and item blocks), or a range of it from one item to another. Read the slice you are about to teach before planning it.",
			parameters: readInput,
			execute: serverExecute("book_read", readInput, async ({ section, fromItem, toItem }) => {
				const b = open();
				if (!b) return noBook;
				const text = sectionSlice(b.pack, b.index, section, fromItem, toItem);
				if (typeof text !== "string") return { ok: false, ...text };
				if (text.length > READ_CAP_CHARS) return { ok: false, error: `§${section} is ${text.length} characters; read it in parts with fromItem/toItem. Items: ${(b.index.bySection.get(section) ?? []).map((i) => i.id).join(", ")}.` };
				const unverified = (b.index.bySection.get(section) ?? []).filter((i) => isConceptItem(i) && !b.pack.checked.has(i.id)).map((i) => i.id);
				return `${text}${unverified.length ? `\n\n(Unverified transcription, not yet checked against the PDF: ${unverified.join(", ")}.)` : ""}`;
			}),
		},
		{
			name: "book_item",
			label: "book_item",
			description: "One item of the book verbatim (definition, theorem, example, exercise, proof …) with its number, page and what it uses. Quote statements from here, never from memory.",
			parameters: itemInput,
			execute: serverExecute("book_item", itemInput, async ({ itemId }) => {
				const b = open();
				if (!b) return noBook;
				const item = b.index.byId.get(itemId);
				if (!item) return { ok: false, error: `No item "${itemId}". book_read shows a section's item ids; book_search finds text.` };
				const proofs = b.index.items.filter((p) => p.kind === "proof" && p.of === item.id).map((p) => p.id);
				const binding = b.book.bindings[item.id];
				return [
					itemBlock(item, b.pack.checked.has(item.id)),
					`To show it to the learner, write this book block (the app renders the text above verbatim):\n${bookFence(b.pack.manifest.id, item.id)}`,
					item.uses.length ? `Uses: ${item.uses.map((u) => { const it = b.index.byId.get(u); return it ? `\`${u}\` ${itemLabel(it)}` : `\`${u}\``; }).join("; ")}` : "",
					proofs.length ? `Proof: ${proofs.map((p) => `\`${p}\``).join(", ")} (book_item to read it)` : "",
					binding ? `Concept: \`${binding.conceptId}\` (${binding.relation})` : isConceptItem(item) ? "Not bound to a concept yet (plan_init bookItems)." : "",
				].filter(Boolean).join("\n\n");
			}),
		},
		{
			name: "book_search",
			label: "book_search",
			description: "Find where the book says something (a term's definition, a symbol, a phrase): matching lines with their section and item.",
			parameters: searchInput,
			execute: serverExecute("book_search", searchInput, async ({ query }) => {
				const b = open();
				if (!b) return noBook;
				const hits = searchBook(b.pack, b.index, query);
				return hits.length ? hits.map((h) => `- §${h.sectionId}${h.itemId ? ` \`${h.itemId}\`` : ""}: ${h.snippet}`).join("\n") : `No line contains "${query}".`;
			}),
		},
		{
			name: "book_start",
			label: "book_start",
			description: "Record where in the book the learner chose to start (decision of the learner, after the placement probe). Items before it are not taught unless asked for and are not credited.",
			parameters: startInput,
			execute: serverExecute("book_start", startInput, async ({ itemId }) => {
				const b = open();
				if (!b) return noBook;
				const item = b.index.byId.get(itemId) ?? b.index.bySection.get(itemId)?.find(isConceptItem);
				if (!item) return { ok: false, error: `No item or section "${itemId}".` };
				if (!scopeLeaves(b.pack.manifest.toc, b.book.scope).some((l) => l.id === item.sectionId)) return { ok: false, error: `${item.id} is outside this course's scope (${b.book.scope.from}–${b.book.scope.to}).` };
				saveCourseBook(portsOf(ctx), b.course, { ...b.book, start: item.id });
				return { text: JSON.stringify({ ok: true, start: item.id, label: itemLabel(item) }), details: { ok: true, start: item.id } };
			}),
		},
		{
			name: "book_skip",
			label: "book_skip",
			description: "Skip (or unskip) sections or items the learner chose to leave out. Only with the learner's agreement.",
			parameters: skipInput,
			execute: serverExecute("book_skip", skipInput, async ({ ids, unskip }) => {
				const b = open();
				if (!b) return noBook;
				const known = (id: string) => b.index.byId.has(id) || b.index.bySection.has(id);
				const bad = ids.filter((id) => !known(id));
				if (bad.length) return { ok: false, error: `Not items or sections: ${bad.join(", ")}.` };
				const skip = unskip ? b.book.skip.filter((id) => !ids.includes(id)) : [...new Set([...b.book.skip, ...ids])];
				saveCourseBook(portsOf(ctx), b.course, { ...b.book, skip });
				return { text: JSON.stringify({ ok: true, skip }), details: { ok: true, skip } };
			}),
		},
		{
			name: "book_page",
			label: "book_page",
			description: "Look at one printed page of the book's PDF (an image): for figures, and when a transcribed statement reads wrong. Page numbers are the printed ones, as in book_item.",
			parameters: pageInput,
			execute: serverExecute("book_page", pageInput, async ({ page }) => {
				const b = open();
				if (!b) return noBook;
				const rendered = await renderBookPage(b.pack, page);
				if (!rendered.ok) return { ok: false, error: rendered.error };
				return {
					text: `Page ${page} of ${b.pack.manifest.title} (PDF page ${rendered.pdfPage}).`,
					images: [{ data: rendered.png.toString("base64"), mimeType: "image/png" }],
					details: { ok: true, bookId: b.pack.manifest.id, page, pdfPage: rendered.pdfPage },
				};
			}),
		},
		{
			name: "book_exercise",
			label: "book_exercise",
			description:
				"Record how the learner did on one of the book's exercises: solved, attempted (worked on, not finished), or skipped (the learner chose to leave it). " +
				"Give the parts done for an exercise with parts. With `grade`, the attempt also counts as evidence (S or P) on the bound concepts the exercise uses, or on grade.concepts: the concepts the work actually showed. " +
				"When the book names no uses for the exercise, grade.concepts is required. The grade is the evidence for this answer, so do not also record_evidence it. " +
				"Grade only what the learner wrote themselves.",
			parameters: exerciseInput,
			execute: serverExecute("book_exercise", exerciseInput, async (input, { toolCallId }) => {
				const b = open();
				if (!b) return noBook;
				const item = b.index.byId.get(input.exerciseId);
				if (!item || item.kind !== "exercise") return { ok: false, error: `"${input.exerciseId}" is not an exercise of the book. book_read lists a section's exercises.` };
				const at = new Date().toISOString();
				const previous = b.book.exercises?.[item.id];
				const parts = [...new Set([...(previous?.parts ?? []), ...(input.parts ?? [])])].sort();
				const record: BookExerciseRecord = {
					status: input.status,
					...(parts.length && input.status !== "skipped" ? { parts } : {}),
					at, chatId: ctx.chatId,
					...(input.note ? { note: input.note.slice(0, 300) } : {}),
				};
				// Evidence on what the exercise uses (§6): the bound concepts among its uses, or those the tutor names.
				const bound = exerciseConcepts(b.index, b.book, item);
				let credited: string[] = [];
				if (input.grade && input.status !== "skipped") {
					if (!ctx.mathStore) return { ok: false, error: "No evidence store: record the exercise without grade." };
					const named = [...new Set(input.grade.concepts?.length ? input.grade.concepts : bound)];
					if (!named.length) return { ok: false, error: `${exerciseLabel(item)} names no concepts it uses, so the grade needs grade.concepts: the concept(s) of this course's map that the learner's work actually showed (usually one). Or record the exercise without grade.` };
					const concepts = ctx.mathStore.graph().concepts;
					const unknown = named.filter((c) => !concepts[c]);
					if (unknown.length) return { ok: false, error: `Not concepts: ${unknown.join(", ")}. The exercise uses ${bound.length ? bound.join(", ") : "no bound concept yet (bind its items with plan_init in a sitting, or name concepts)"}.` };
					for (const conceptId of named) {
						const attempt: Attempt = {
							id: named.length > 1 ? `${toolCallId}:${conceptId}` : toolCallId,
							conceptId, chatId: ctx.chatId, at,
							source: "teach", role: "attempt",
							dimension: input.grade.dimension, outcome: input.grade.outcome, hints: input.grade.hints,
							note: `Book ${exerciseLabel(item)} (${item.id})${parts.length ? ` parts ${parts.join(",")}` : ""}: ${input.grade.note}`.slice(0, 500),
							rating: ratingFor({ outcome: input.grade.outcome, hints: input.grade.hints }),
							question: item.text.slice(0, 500),
						};
						try { ctx.mathStore.appendAttempt(attempt); }
						catch (error) { return { ok: false, error: `The evidence could not be saved (${(error as Error).message}). Try again.` }; }
					}
					credited = named;
				}
				const latest = b.course;
				saveCourseBook(portsOf(ctx), latest, { ...b.book, exercises: { ...b.book.exercises, [item.id]: record } });
				const section = (b.index.bySection.get(item.sectionId) ?? []).filter((e) => e.kind === "exercise");
				const exercises = { ...b.book.exercises, [item.id]: record };
				const summary = section.map((e) => exerciseTag(e, exercises[e.id])).join(", ");
				const result = { ok: true, exercise: item.id, status: record.status, ...(record.parts ? { parts: record.parts } : {}), ...(credited.length ? { evidenceOn: credited } : {}), section: `§${item.sectionId} exercises: ${summary}` };
				return { text: JSON.stringify(result), details: result };
			}),
		},
		{
			name: "book_solution",
			label: "book_solution",
			description:
				"The solution manual's solution of a book exercise, when the learner's pack has one: for grading and for hints. " +
				"Never show it, or its steps, before the learner has finished their own attempt; then you may compare.",
			parameters: solutionInput,
			execute: serverExecute("book_solution", solutionInput, async ({ exerciseId }) => {
				const b = open();
				if (!b) return noBook;
				const item = b.index.byId.get(exerciseId);
				if (!item || item.kind !== "exercise") return { ok: false, error: `"${exerciseId}" is not an exercise of the book.` };
				const solution = b.pack.solutions?.get(exerciseId);
				if (!solution) return { ok: false, error: `The pack has no solution for ${exerciseLabel(item)}${b.pack.solutions?.size ? "" : " (it has no solutions at all)"}: grade it yourself.` };
				return `**Solution of ${exerciseLabel(item)}** (from the learner's solution manual; for grading and hints, not to show before their attempt is done)\n\n${solution}`;
			}),
		},
	];
	const only = options.only ? new Set<string>(options.only) : null;
	return Object.fromEntries(tools.filter((t) => !only || only.has(t.name)).map((t) => [t.name, t]));
}

/**
 * The concepts a book exercise exercises: the bound concept items among its
 * uses, and what its unbound uses lead to. An exercise whose pack gives no
 * uses has none: the tutor names them (crediting a whole section's concepts
 * for one exercise inflated evidence on untaught items, 2026-11-28).
 */
export function exerciseConcepts(index: BookIndex, book: CourseBook, exercise: BookItem): string[] {
	const out = new Set<string>();
	const seen = new Set<string>();
	const visit = (id: string, depth: number) => {
		if (seen.has(id) || depth > 3) return;
		seen.add(id);
		const bound = book.bindings[id];
		if (bound) { out.add(bound.conceptId); return; }
		for (const next of index.byId.get(id)?.uses ?? []) visit(next, depth + 1);
	};
	for (const id of exercise.uses) visit(id, 0);
	return [...out];
}

const readInput = Type.Object({
	section: Type.String({ description: "A leaf section id from the spine or book_toc, e.g. \"2.3\"." }),
	fromItem: Type.Optional(Type.String({ description: "Start at this item (inclusive)." })),
	toItem: Type.Optional(Type.String({ description: "End after this item (inclusive)." })),
});
const itemInput = Type.Object({ itemId: Type.String({ description: "e.g. \"thm:2.3.4\"" }) });
const searchInput = Type.Object({ query: Type.String({ minLength: 2 }) });
const startInput = Type.Object({
	itemId: Type.String({ description: "The item (or section) the learner chose to start at." }),
	learnerChose: Type.Literal(true, { description: "The learner chose this start." }),
});
const skipInput = Type.Object({
	ids: Type.Array(Type.String(), { minItems: 1 }),
	unskip: Type.Optional(Type.Boolean()),
	learnerAgreed: Type.Literal(true),
});
const pageInput = Type.Object({ page: Type.Integer({ description: "The printed page number." }) });
const exerciseInput = Type.Object({
	exerciseId: Type.String({ description: "The exercise's item id, e.g. \"exr:2.3.4\"." }),
	status: Type.Union([Type.Literal("solved"), Type.Literal("attempted"), Type.Literal("skipped")]),
	parts: Type.Optional(Type.Array(Type.String(), { description: "Parts done, for an exercise with parts: [\"a\", \"b\"]. They add to the parts already recorded." })),
	note: Type.Optional(Type.String({ description: "One line: what held or what went wrong." })),
	grade: Type.Optional(Type.Object({
		dimension: Type.Union([Type.Literal("S"), Type.Literal("P")], { description: "S = applied results to a case or computation; P = produced a proof." }),
		outcome: Type.Union([Type.Literal("correct"), Type.Literal("correct_slow"), Type.Literal("partial"), Type.Literal("incorrect")]),
		hints: Type.Integer({ minimum: 0 }),
		note: Type.String({ description: "What the learner's written work showed." }),
		concepts: Type.Optional(Type.Array(Type.String(), { description: "The concepts the work showed; default: the bound concepts the exercise uses. Required when the exercise names no uses." })),
	}, { description: "The learner's written attempt as evidence. Omit when there is nothing written to grade." })),
});
const solutionInput = Type.Object({ exerciseId: Type.String({ description: "e.g. \"exr:2.3.4\"" }) });

// ─── plan_init in a book course ──────────────────────────────────────────────

export const bookItemsInput = Type.Array(Type.Object({
	itemId: Type.String({ description: "A concept item of the spine (definition, theorem, lemma, …), e.g. \"def:2.3.1\"." }),
	conceptId: Type.String({ description: "Its concept id: a NEW specific slug (the book's statement becomes its scope), or an EXISTING concept's id when it is the same idea." }),
	relation: Type.Optional(Type.Union([Type.Literal("same"), Type.Literal("variant")], {
		description: "Only for an id that already exists: \"same\" (the same idea; the book's wording is kept as its rendering; needs learnerConfirmed) or \"variant\" (not allowed on an existing id: give the variant its own new id and name the existing one in variantOf).",
	})),
	variantOf: Type.Optional(Type.String({ description: "A new concept that is a nearby but different version of this existing concept (e.g. another definition of compactness): linked as confusable." })),
	learnerConfirmed: Type.Optional(Type.Boolean({ description: "The learner confirmed that the existing concept is the same idea." })),
}), { description: "Book courses: bind the slice's book items to concepts. Existing bindings are kept; bind only what you are about to teach." });

export interface BookPlan {
	tree: { nodes: PlanNode[]; edges: PlanEdge[] };
	/** Concept scopes for the new ids (the book's statements). */
	scopes: Array<{ id: string; kind: "definition" | "theorem" | "technique" | "fact"; statement: string; summary: string }>;
	/** Persist the bindings, renderings and confusable links (after plan_init's other checks pass). */
	commit(): void;
}

/**
 * The book branch of plan_init: bind items, then build the map as the spine
 * (bound items, the book's edges) plus the tutor's detour nodes from mermaid.
 * Spine nodes can't be dropped or reordered here; skipping is book_skip.
 */
export function bookPlan(
	ctx: Omit<BookToolContext, "bookStore"> & { bookStore?: BookStore },
	input: { bookItems?: ReadonlyArray<{ itemId: string; conceptId: string; relation?: "same" | "variant"; variantOf?: string; learnerConfirmed?: boolean }>; detours?: { nodes: PlanNode[]; edges: PlanEdge[] } },
): BookPlan | { error: string } | null {
	const b = bookContextOf(ctx);
	if (!b) return null;
	const graph = ctx.mathStore?.graph();
	const problems: string[] = [];
	const bindings: Record<string, BookBinding> = { ...b.book.bindings };
	const boundConcept = new Map(Object.entries(bindings).map(([item, bd]) => [bd.conceptId, item]));
	const spine = bookSpine(b.pack, b.index, b.book);
	const inSpine = new Set(spine.map((s) => s.item.id));
	const renderings: Array<{ conceptId: string; item: BookItem }> = [];
	const variants: Array<{ conceptId: string; of: string }> = [];
	for (const entry of input.bookItems ?? []) {
		const item = b.index.byId.get(entry.itemId);
		if (!item) { problems.push(`bookItems: no item "${entry.itemId}".`); continue; }
		if (!isConceptItem(item)) { problems.push(`bookItems: ${item.id} is a ${item.kind}; only definitions, axioms, theorems, lemmas, propositions, corollaries and techniques are concepts. Examples and exercises stay with their section.`); continue; }
		if (!inSpine.has(item.id)) { problems.push(`bookItems: ${item.id} is outside this course's scope (${b.book.scope.from}–${b.book.scope.to}).`); continue; }
		const previous = bindings[item.id];
		if (previous && previous.conceptId !== entry.conceptId) { problems.push(`bookItems: ${item.id} is already bound to \`${previous.conceptId}\`; bindings are permanent (they are memory keys).`); continue; }
		if (previous) continue;
		const other = boundConcept.get(entry.conceptId);
		if (other && other !== item.id) { problems.push(`bookItems: \`${entry.conceptId}\` is already bound to ${other}; one concept per item.`); continue; }
		const existing = graph?.concepts[entry.conceptId];
		let relation: BookBinding["relation"] = "new";
		if (existing) {
			if (entry.relation !== "same") { problems.push(`bookItems: \`${entry.conceptId}\` already exists (${existing.title}: ${existing.statement.slice(0, 160)}). If ${item.id} is the same idea, pass relation "same" with learnerConfirmed after asking the learner; if it differs, give ${item.id} a new id with variantOf "${entry.conceptId}".`); continue; }
			if (!entry.learnerConfirmed) { problems.push(`bookItems: binding ${item.id} to the existing \`${entry.conceptId}\` needs the learner's confirmation (show both statements, ask, then pass learnerConfirmed: true).`); continue; }
			relation = "same";
			renderings.push({ conceptId: entry.conceptId, item });
		} else if (entry.variantOf) {
			if (!graph?.concepts[entry.variantOf]) { problems.push(`bookItems: variantOf "${entry.variantOf}" is no existing concept.`); continue; }
			relation = "variant";
			variants.push({ conceptId: entry.conceptId, of: entry.variantOf });
		}
		bindings[item.id] = { conceptId: entry.conceptId, relation };
		boundConcept.set(entry.conceptId, item.id);
	}
	if (problems.length) return { error: problems.join("\n") };
	const nextBook: CourseBook = { ...b.book, bindings };
	const spineTree = spineMap(b.index, bookSpine(b.pack, b.index, nextBook));
	const spineIds = new Set(spineTree.nodes.map((n) => n.id));
	const detourNodes = (input.detours?.nodes ?? []).filter((n) => !spineIds.has(n.id)).map((n) => ({ ...n, origin: "detour" as const }));
	// Detours already on the course map stay unless the tutor rewrites them (evidenced ones are guarded by plan_init).
	const keptDetours = input.detours ? [] : b.course.map.nodes.filter((n) => n.origin !== "book" && !spineIds.has(n.id));
	const nodes = [...spineTree.nodes, ...detourNodes, ...keptDetours];
	const ids = new Set(nodes.map((n) => n.id));
	const keptEdges = input.detours ? [] : b.course.map.edges.filter((e) => !(spineIds.has(e.from) && spineIds.has(e.to)) && ids.has(e.from) && ids.has(e.to));
	const edges = [...spineTree.edges, ...(input.detours?.edges ?? []), ...keptEdges].filter((e, i, all) => ids.has(e.from) && ids.has(e.to) && all.findIndex((x) => x.from === e.from && x.to === e.to) === i);
	const scopes = Object.entries(bindings)
		.filter(([, bd]) => bd.relation !== "same" && !graph?.concepts[bd.conceptId])
		.flatMap(([itemId, bd]) => {
			const item = b.index.byId.get(itemId);
			const scope = item ? scopeFromItem(item, b.pack.manifest.title) : null;
			return scope ? [{ id: bd.conceptId, ...scope }] : [];
		});
	return {
		tree: { nodes, edges },
		scopes,
		commit() {
			const latest = courseOfChat({ chatStore: ctx.chatStore, courseStore: ctx.courseStore }, ctx.chatId) ?? b.course;
			saveCourseBook(portsOf({ ...ctx, bookStore: ctx.bookStore! }), latest, { ...(latest.book ?? b.book), bindings });
			if (!ctx.mathStore || (!renderings.length && !variants.length)) return;
			const g = ctx.mathStore.graph();
			const concepts = { ...g.concepts };
			for (const { conceptId, item } of renderings) {
				const c = concepts[conceptId];
				if (c) concepts[conceptId] = { ...c, renderings: { ...c.renderings, [b.pack.manifest.id]: { itemId: item.id, statement: item.text, label: `${b.pack.manifest.title}, ${itemLabel(item)}` } } };
			}
			for (const { conceptId, of } of variants) {
				const a = concepts[conceptId], o = concepts[of];
				if (a) concepts[conceptId] = { ...a, confusableWith: [...new Set([...(a.confusableWith ?? []), of])] };
				if (o) concepts[of] = { ...o, confusableWith: [...new Set([...(o.confusableWith ?? []), conceptId])] };
			}
			ctx.mathStore.saveGraph({ ...g, concepts });
		},
	};
}

/** The position line plan_init and set_goals echo back, so the tutor sees where the slice starts. */
export function positionNote(ctx: Omit<BookToolContext, "bookStore"> & { bookStore?: BookStore }): string | undefined {
	const b = bookContextOf(ctx);
	if (!b) return undefined;
	const pos = bookPosition(bookSpine(b.pack, b.index, b.book), taughtInCourse(portsOf({ ...ctx, bookStore: ctx.bookStore! }), b.course));
	return pos.next ? `Next in the book: ${pos.next.item.id} ${itemLabel(pos.next.item)}.` : "The spine is covered to the end of the scope.";
}

export type { PlanTree };
