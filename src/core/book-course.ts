/**
 * Book courses (docs/book-courses-plan.md): a course that follows one book.
 * The book fixes the ORDER (the spine); the tutor binds each concept item to a
 * global concept id, may add marked detours, and slices sittings along the
 * spine. Pure: the pack, its index and the evidence facts come in as values.
 */
import type { PlanEdge, PlanNode } from "./contracts/plan.ts";
import type { CourseNodeState } from "./course.ts";
import {
	conceptKindOf, isConceptItem, itemBlock, leafSections, leavesUnder, notationUpTo, tocEntries,
	type BookIndex, type BookItem, type BookPack, type TocEntry,
} from "./book.ts";

export type ProofMode = "read" | "reconstruct" | "mixed";

export interface BookBinding {
	conceptId: string;
	/** new: a concept created from this item; same: an existing concept, the book's wording kept as its rendering; variant: a separate concept linked as confusable. */
	relation: "new" | "same" | "variant";
}

export interface CourseBook {
	bookId: string;
	/** TOC ids (leaf or parent), inclusive. */
	scope: { from: string; to: string };
	/** Section or item ids the learner chose to skip. */
	skip: string[];
	/** The item the learner chose to start at (decision 7); absent: the first item in scope. */
	start?: string;
	proofMode: ProofMode;
	/** guard: no item after the position is used before it, unless the learner asks. */
	spoilers: "guard" | "off";
	/** Book item id → its concept. */
	bindings: Record<string, BookBinding>;
	/** Exercise id → how far the learner got with it in this course (§6). */
	exercises?: Record<string, BookExerciseRecord>;
}

export type ExerciseStatus = "attempted" | "solved" | "skipped";

export interface BookExerciseRecord {
	status: ExerciseStatus;
	/** Parts solved, for an exercise with parts ("a", "b"); absent: the whole exercise. */
	parts?: string[];
	/** When the status was last set (ISO) and in which chat. */
	at: string;
	chatId?: string;
	note?: string;
}

const EXERCISE_MARK: Record<ExerciseStatus, string> = { solved: "✓", attempted: "…", skipped: "⤳" };

/** "Exercise 7" whether the pack prints "7" or "Exercise 7". */
export const exerciseLabel = (item: BookItem) => (item.number && /^\d/.test(item.number) ? `Exercise ${item.number}` : item.number ?? item.id);

/** "3✓" / "4…(a)" / "5": one exercise number with its status mark. */
export function exerciseTag(item: BookItem, record: BookExerciseRecord | undefined): string {
	const n = (item.number && /\d+(?:\.\d+)*[a-z]?$/.exec(item.number)?.[0]) ?? item.number ?? item.id;
	if (!record) return n;
	return `${n}${EXERCISE_MARK[record.status]}${record.parts?.length && record.status !== "solved" ? `(${record.parts.join(",")})` : ""}`;
}

/** Exercise counts for a section: total and by status. */
export function exerciseCounts(index: BookIndex, book: CourseBook, sectionId: string): { total: number; solved: number; attempted: number; skipped: number } {
	const all = (index.bySection.get(sectionId) ?? []).filter((i) => i.kind === "exercise");
	const of = (status: ExerciseStatus) => all.filter((e) => book.exercises?.[e.id]?.status === status).length;
	return { total: all.length, solved: of("solved"), attempted: of("attempted"), skipped: of("skipped") };
}

export function newCourseBook(pack: BookPack, input: { from?: string; to?: string; proofMode?: ProofMode } = {}): CourseBook | { error: string } {
	const leaves = leafSections(pack.manifest.toc);
	const from = input.from ?? leaves[0]?.id;
	const to = input.to ?? leaves.at(-1)?.id;
	if (!from || !to) return { error: "The book has no sections." };
	const ids = new Set(tocEntries(pack.manifest.toc).map((e) => e.id));
	for (const id of [from, to]) if (!ids.has(id)) return { error: `"${id}" is not a section of ${pack.manifest.title}.` };
	const scope = { from, to };
	if (!scopeLeaves(pack.manifest.toc, scope).length) return { error: `The scope ${from}–${to} is empty: "${to}" comes before "${from}".` };
	return { bookId: pack.manifest.id, scope, skip: [], proofMode: input.proofMode ?? "mixed", spoilers: "guard", bindings: {} };
}

/** The leaf sections in scope, in book order. */
export function scopeLeaves(toc: readonly TocEntry[], scope: CourseBook["scope"]): TocEntry[] {
	const leaves = leafSections(toc);
	const first = leavesUnder(toc, scope.from)[0]?.id;
	const last = leavesUnder(toc, scope.to).at(-1)?.id;
	const a = leaves.findIndex((l) => l.id === first);
	const b = leaves.findIndex((l) => l.id === last);
	return a < 0 || b < 0 || b < a ? [] : leaves.slice(a, b + 1);
}

export interface SpineItem {
	item: BookItem;
	binding?: BookBinding;
	skipped: boolean;
	/** Before the learner's chosen start. */
	beforeStart: boolean;
}

/** The concept items in scope, in book order, with their binding and skip state. */
export function bookSpine(pack: BookPack, index: BookIndex, book: CourseBook): SpineItem[] {
	const skip = new Set(book.skip);
	const startOrder = book.start ? index.byId.get(book.start)?.order ?? -1 : -1;
	return scopeLeaves(pack.manifest.toc, book.scope).flatMap((leaf) => (index.bySection.get(leaf.id) ?? [])
		.filter(isConceptItem)
		.map((item) => ({
			item,
			...(book.bindings[item.id] ? { binding: book.bindings[item.id] } : {}),
			skipped: skip.has(item.id) || skip.has(item.sectionId),
			beforeStart: item.order < startOrder,
		})));
}

export const itemLabel = (item: BookItem) => `${item.number ?? item.id}${item.title ? ` (${item.title})` : ""}`;

/**
 * The map's book part: one node per bound, active spine item, with the
 * book's `uses` as requires-edges (followed through unbound items, so a
 * theorem that uses a lemma not yet bound still hangs off what that lemma
 * uses). Edges only point forward in book order, so the map stays acyclic.
 */
export function spineMap(index: BookIndex, spine: readonly SpineItem[]): { nodes: PlanNode[]; edges: PlanEdge[] } {
	// Bound items stay on the map even when skipped later or before the start: their ids are memory keys.
	const active = spine.filter((s) => s.binding);
	const conceptOf = new Map(active.map((s) => [s.item.id, s.binding!.conceptId]));
	const nodes: PlanNode[] = active.map((s) => ({
		id: s.binding!.conceptId,
		title: itemLabel(s.item).slice(0, 80),
		summary: `${s.item.number ?? s.item.id}${s.item.page !== undefined ? `, p. ${s.item.page}` : ""} (book item ${s.item.id})`,
		origin: "book" as const,
	}));
	const edges: PlanEdge[] = [];
	const seen = new Set<string>();
	for (const s of active) {
		const to = s.binding!.conceptId;
		const visit = (ref: string, depth: number, from: Set<string>) => {
			if (from.has(ref) || depth > 4) return;
			from.add(ref);
			const target = index.byId.get(ref);
			if (!target || target.order >= s.item.order) return;
			const concept = conceptOf.get(ref);
			if (concept) {
				if (concept !== to && !seen.has(`${concept}>${to}`)) { seen.add(`${concept}>${to}`); edges.push({ from: concept, to }); }
				return;
			}
			for (const next of target.uses) visit(next, depth + 1, from);
		};
		const visited = new Set<string>();
		for (const ref of s.item.uses) visit(ref, 0, visited);
	}
	return { nodes, edges };
}

/** Rough minutes per item for slicing a sitting (§5.2). */
export function itemMinutes(item: BookItem, index: BookIndex, proofMode: ProofMode): number {
	if (item.kind === "definition") return 3;
	if (item.kind === "technique" || item.kind === "algorithm") return 6;
	const proof = index.items.find((p) => p.kind === "proof" && p.of === item.id);
	const proofChars = proof?.text.length ?? 0;
	const lines = proofChars / 80;
	const reconstruct = proofMode === "reconstruct" || (proofMode === "mixed" && lines <= 10);
	return Math.min(25, Math.round(4 + (proofChars ? (reconstruct ? 3 : 1.5) * Math.ceil(proofChars / 400) : 0)));
}

/**
 * The position: the last spine item (in book order) taught in this course's
 * sittings, else just before the start. Items are "taught here" when their
 * concept has an attempt in one of the course's own sittings.
 */
export function bookPosition(spine: readonly SpineItem[], taughtHere: ReadonlySet<string>): { after?: SpineItem; next?: SpineItem } {
	let after: SpineItem | undefined;
	for (const s of spine) if (s.binding && taughtHere.has(s.binding.conceptId)) after = s;
	const from = after ? after.item.order : -1;
	const next = spine.find((s) => !s.skipped && !s.beforeStart && s.item.order > from && !(s.binding && taughtHere.has(s.binding.conceptId)));
	return { ...(after ? { after } : {}), ...(next ? { next } : {}) };
}

const MARK: Record<CourseNodeState, string> = { done: "✓", stale: "~", started: "…", later: "·" };

/**
 * The book part of a sitting's seed (§5.1): the book, its conventions and the
 * notation reached so far, then the spine with states and the position. Full
 * item lines for the sections around the position; one line per section
 * further away, so a long book stays a few thousand tokens.
 */
export function bookSeed(input: {
	pack: BookPack;
	index: BookIndex;
	book: CourseBook;
	states: ReadonlyMap<string, CourseNodeState>;
	taughtHere: ReadonlySet<string>;
	window?: number;
}): string {
	const { pack, index, book, states, taughtHere } = input;
	const m = pack.manifest;
	const spine = bookSpine(pack, index, book);
	const position = bookPosition(spine, taughtHere);
	const positionOrder = position.after?.item.order ?? (position.next ? position.next.item.order - 1 : -1);
	const leaves = scopeLeaves(m.toc, book.scope);
	const focus = Math.max(0, leaves.findIndex((l) => l.id === (position.next ?? position.after)?.item.sectionId));
	const window = input.window ?? 3;
	const reached = notationUpTo(pack.notation, index, Math.max(positionOrder, position.next?.item.order ?? -1));
	const terms = pack.notation.terminology ?? [];
	const stateOf = (s: SpineItem): CourseNodeState => (s.binding ? states.get(s.binding.conceptId) : undefined) ?? "later";
	const done = spine.filter((s) => !s.skipped && !s.beforeStart && stateOf(s) === "done").length;
	const active = spine.filter((s) => !s.skipped && !s.beforeStart).length;
	const lines: string[] = [];
	leaves.forEach((leaf, i) => {
		const own = spine.filter((s) => s.item.sectionId === leaf.id);
		const others = (index.bySection.get(leaf.id) ?? []).filter((it) => !isConceptItem(it) && it.kind !== "proof");
		const exercises = others.filter((it) => it.kind === "exercise");
		const untranscribed = !pack.sections.has(leaf.id);
		const head = `### ${leaf.number ?? leaf.id} ${leaf.title}${leaf.optional ? " (optional in the book)" : ""}${book.skip.includes(leaf.id) ? " (skipped)" : ""}${untranscribed ? " (not transcribed yet: teach it only from the learner's book, and say so)" : ""}`;
		if (Math.abs(i - focus) > window && i !== focus) {
			const solved = exercises.filter((e) => book.exercises?.[e.id]?.status === "solved").length;
			lines.push(`${head} · ${own.length} items, ${exercises.length} exercises${solved ? ` (${solved} solved)` : ""}${own.some((s) => stateOf(s) === "done") ? ` · ${own.filter((s) => stateOf(s) === "done").length} done` : ""}`);
			return;
		}
		lines.push(head);
		for (const s of own) {
			const flags = [
				s.skipped ? "skipped" : "",
				s.beforeStart ? "before the start" : "",
				!pack.checked.has(s.item.id) ? "unverified" : "",
				position.next?.item.id === s.item.id ? "← NEXT" : "",
			].filter(Boolean).join(", ");
			lines.push(`- ${MARK[stateOf(s)]} \`${s.item.id}\` ${itemLabel(s.item)}${s.item.page !== undefined ? ` p. ${s.item.page}` : ""} · ${s.binding ? `concept \`${s.binding.conceptId}\`${s.binding.relation !== "new" ? ` (${s.binding.relation})` : ""}` : "not bound yet"} · ~${itemMinutes(s.item, index, book.proofMode)} min${flags ? ` · ${flags}` : ""}`);
		}
		if (others.length) lines.push(`  also: ${others.filter((it) => it.kind !== "exercise").map((it) => `\`${it.id}\``).join(", ") || "—"}${exercises.length ? ` · exercises ${exercises.map((e) => exerciseTag(e, book.exercises?.[e.id])).join(", ")} (✓ solved, … attempted, ⤳ skipped)` : ""}`);
	});
	return [
		`# Book: ${m.title}${m.edition ? ` (${m.edition} ed.)` : ""} · ${m.authors.join(", ")} · \`${m.id}\``,
		`This course follows this book. Scope: ${book.scope.from}–${book.scope.to}. Proofs: ${book.proofMode}. Spoiler guard: ${book.spoilers === "guard" ? "on" : "off (the learner asked)"}. Language: ${m.language}.`,
		m.assumes ? `**The book assumes:** ${m.assumes}` : "",
		pack.notation.conventions.length ? `## Conventions (the book's; keep them)\n${pack.notation.conventions.map((c) => `- ${c}`).join("\n")}` : "",
		reached.length ? `## Notation reached so far (write exactly these)\n${reached.map((s) => `- \`${s.latex}\`: ${s.meaning}${s.notThis?.length ? ` (never ${s.notThis.map((n) => `\`${n}\``).join(", ")})` : ""}`).join("\n")}` : "",
		terms.length ? `## Terminology\n${terms.map((t) => `- **${t.term}**: ${t.meaning}${t.notThis?.length ? ` (not: ${t.notThis.join("; ")})` : ""}`).join("\n")}` : "",
		pack.notation.macros && Object.keys(pack.notation.macros).length ? `Macros: ${Object.entries(pack.notation.macros).map(([k, v]) => `\`${k}\` = \`${v}\``).join(", ")}` : "",
		`## Spine (${done}/${active} items done; position: ${position.after ? `after \`${position.after.item.id}\`` : "not started"}${position.next ? `, next \`${position.next.item.id}\`` : ", end of scope"}${book.start ? `; the learner chose to start at \`${book.start}\`` : ""})\n✓ done, ~ stale, … started, · later\n${lines.join("\n")}`,
	].filter(Boolean).join("\n\n");
}

/** The doctrine for a book-course sitting (replaces the course doctrine's planning bullets). */
export function bookDoctrine(input: { continuation: boolean; proofMode: ProofMode; spoilers: "guard" | "off"; started: boolean }): string {
	const proof = {
		read: "**read**: show the book's proof in quoted steps, with a check question after each step that isn't obvious.",
		reconstruct: "**reconstruct**: show the statement, have the learner prove it or predict the next step, give the book's proof one step at a time as hints, and compare their proof with the book's at the end.",
		mixed: "**mixed**: reconstruct short proofs (up to about 10 lines in the book) and read long ones, as described for those two modes: reconstruct = the learner proves or predicts the next step with the book's proof as step-by-step hints; read = quoted steps with a check question after each non-obvious one.",
	}[input.proofMode];
	return [
		"# Book course",
		"This course follows one book faithfully. The book sets the order and the words; you make each step land.",
		"- **The book sets the order.** Teach the spine in book order. Within an item you may motivate it first or preview where a proof is going, but the book's next item is the next item. The planning doctrine's minimal tree and discovery path apply only inside a step, to how you make the book's step land. You may *propose* a different order with a reason; the learner decides.",
		"- **The book's words for statements.** Fetch every definition, theorem, exercise and proof you present with `book_item`, then show it as a **book block**: write the fence `book_item` gives you (a ```book code block holding the item's address). The app renders the book's text there verbatim, with its number and page, so don't retype the text around it. Never type a book statement from memory. Paraphrase only after the block, and keep every hypothesis. An item marked unverified may hold a transcription slip: if something reads wrong, look at the page with `book_page` and say what you see instead of silently fixing it. `book_page` also shows figures.",
		"- **The book's notation and terms, always,** including in your own explanations, examples and questions: the notation list in the course seed is binding, and the \"never\" forms are banned. When another notation is common and the learner may meet it, mention it once as an aside.",
		input.spoilers === "guard"
			? "- **No spoilers.** Don't use an item after the position to explain or prove one before it, unless the learner asks. What the book assumes and what the learner already holds are fine."
			: "- **Spoiler guard off** (the learner asked): later results may be used, but say so when you do.",
		"- **Detours are welcome and marked.** When a prerequisite is missing, an extra example or angle would help, or the learner asks, teach it, starting the message with **Detour (not in the book):**, in the book's notation. A detour that needs its own check is a map node: give it in plan_init's mermaid. Then return to the position.",
		"- **Exercises are the book's.** After a section, offer its exercises by number (the spine shows which are done). Your own problems are fine as warm-ups or variations; label them as yours. When the learner works one of the book's exercises, record it with `book_exercise` (solved, attempted, or skipped, with the parts done). Longer runs of exercises belong in a practice session from the course page.",
		`- **Proofs:** ${proof}`,
		"- **Already known.** If the learner's record says an item is solid, ask one quick check in the book's terms instead of teaching it; if that holds, credit it and move on.",
		"- **The map is generated from the book.** `plan_init` in a book course takes `bookItems`: bind each item of the slice you are about to teach to a concept id (a new descriptive id, or an existing concept's id when it is the same idea; `same` needs the learner's confirmation; a nearby but different definition is a `variant` with its own id). New concepts take the book's statement automatically. The spine nodes are added for you, so `mermaid` holds only detour nodes and their edges (it may be omitted). Bind only the slice, not the whole book.",
		"- **Goals are a spine range.** `set_goals` takes 1–3 goals over the next items from the position, sized to the time (the seed gives minutes per item). It warns when a goal skips ahead in the book.",
		!input.started
			? "- **Where to start.** After the placement probe, the learner decides where in the book to start: ask, suggest a start from what the probe showed, and record their choice with `book_start`. Items before the start that the probe didn't show are not credited."
			: "",
		input.continuation
			? "- **Continuing: recap, don't re-place.** Spend at most ~3 minutes on a recap: one short written question per fragile item from the last hand-off, and one per stale item you are about to build on. Then propose the next spine range."
			: "",
		"- **Hand-off.** At `close_session`, write what holds, what is fragile (with the learner's own words), and where in the book you stopped (item id).",
	].filter(Boolean).join("\n");
}

/**
 * set_goals in a book course (§5.2): goals should cover the next items in
 * book order and fit the time. Warnings, never refusals: the learner may pick
 * a different slice.
 */
export function bookGoalWarnings(input: {
	pack: BookPack;
	index: BookIndex;
	book: CourseBook;
	goalNodeIds: readonly string[];
	states: ReadonlyMap<string, CourseNodeState>;
	budgetMin?: number;
}): string[] {
	const { index, book } = input;
	const spine = bookSpine(input.pack, index, book);
	const byConcept = new Map(spine.filter((s) => s.binding).map((s) => [s.binding!.conceptId, s]));
	const goalItems = input.goalNodeIds.map((id) => byConcept.get(id)).filter((s): s is SpineItem => !!s);
	const warnings: string[] = [];
	if (!goalItems.length) return warnings;
	const last = Math.max(...goalItems.map((s) => s.item.order));
	const inGoals = new Set(goalItems.map((s) => s.item.id));
	const passed = spine.filter((s) => !s.skipped && !s.beforeStart && s.item.order < last && !inGoals.has(s.item.id) && (!s.binding || input.states.get(s.binding.conceptId) !== "done"));
	if (passed.length) warnings.push(`These goals skip ${passed.length} earlier item(s) in book order: ${passed.slice(0, 6).map((s) => s.item.id).join(", ")}${passed.length > 6 ? ", …" : ""}. Fine only if the learner chose it (or they are known: check them quickly); otherwise include them or skip them with the learner's agreement.`);
	// A jump ahead (§5.2): name the skipped items the goals actually build on, through the book's uses edges.
	const passedIds = new Set(passed.map((s) => s.item.id));
	const needed = new Set<string>();
	const walk = (id: string) => {
		for (const dep of index.byId.get(id)?.uses ?? []) {
			if (needed.has(dep)) continue;
			needed.add(dep);
			walk(dep);
		}
	};
	for (const s of goalItems) walk(s.item.id);
	for (const proof of index.items) if (proof.kind === "proof" && proof.of && inGoals.has(proof.of)) for (const dep of proof.uses) if (!needed.has(dep)) { needed.add(dep); walk(dep); }
	const depends = passed.filter((s) => needed.has(s.item.id) && passedIds.has(s.item.id));
	if (depends.length) warnings.push(`The goals depend on ${depends.length} of those skipped item(s) (the book's uses): ${depends.slice(0, 8).map((s) => s.item.id).join(", ")}${depends.length > 8 ? ", …" : ""}. Teach or check these first, unless the learner holds them.`);
	if (input.budgetMin) {
		const fresh = goalItems.filter((s) => !s.binding || input.states.get(s.binding.conceptId) !== "done");
		const minutes = fresh.reduce((sum, s) => sum + itemMinutes(s.item, index, book.proofMode), 0);
		if (minutes > input.budgetMin * 0.8) warnings.push(`These goals are about ${minutes} minutes of new book material for a ${input.budgetMin}-minute sitting. Cut the range, or make the last goal a stretch goal.`);
	}
	return warnings;
}

/** The concept scope a new concept takes from its book item (the statement is the book's, verbatim). */
export function scopeFromItem(item: BookItem, bookTitle: string): { kind: "definition" | "theorem" | "technique" | "fact"; statement: string; summary: string } | null {
	const kind = conceptKindOf(item.kind);
	if (!kind) return null;
	return { kind, statement: item.text, summary: `${bookTitle}, ${item.number ?? item.id}${item.page !== undefined ? ` (p. ${item.page})` : ""}` };
}

/**
 * A book practice session's seed (§6): the sections' exercises in book order,
 * each with its status in this course and what it uses (with the concepts
 * those items are bound to), and the notation reached by the end of the
 * last section.
 */
export function bookPracticeSeed(input: { pack: BookPack; index: BookIndex; book: CourseBook; sections: readonly string[] }): string {
	const { pack, index, book } = input;
	const m = pack.manifest;
	const leaves = new Map(leafSections(m.toc).map((l) => [l.id, l]));
	const sections = input.sections.filter((id) => leaves.has(id));
	const lastOrder = Math.max(-1, ...sections.flatMap((id) => (index.bySection.get(id) ?? []).map((i) => i.order)));
	const reached = notationUpTo(pack.notation, index, lastOrder);
	const usesLine = (item: BookItem) => item.uses.map((u) => {
		const it = index.byId.get(u);
		const bound = book.bindings[u];
		return `\`${u}\`${it ? ` ${itemLabel(it)}` : ""}${bound ? ` → concept \`${bound.conceptId}\`` : ""}`;
	}).join("; ");
	const blocks = sections.map((id) => {
		const leaf = leaves.get(id)!;
		const exercises = (index.bySection.get(id) ?? []).filter((i) => i.kind === "exercise");
		const counts = exerciseCounts(index, book, id);
		const head = `### ${leaf.number ?? leaf.id} ${leaf.title} · ${counts.total} exercises (${counts.solved} solved, ${counts.attempted} attempted, ${counts.skipped} skipped)${pack.sections.has(id) ? "" : " · not transcribed: no exercises to serve"}`;
		const lines = exercises.map((e) => {
			const r = book.exercises?.[e.id];
			const state = r ? `${r.status}${r.parts?.length ? ` (parts ${r.parts.join(",")})` : ""}${r.note ? `: ${r.note}` : ""}` : "not tried";
			return `- \`${e.id}\` ${exerciseLabel(e)}${e.page !== undefined ? ` p. ${e.page}` : ""} · ${state}${pack.solutions?.has(e.id) ? " · solution in the manual" : ""}${e.uses.length ? ` · uses ${usesLine(e)}` : ""}`;
		});
		return [head, ...lines].join("\n");
	});
	return [
		`# Book practice: ${m.title}${m.edition ? ` (${m.edition} ed.)` : ""} · \`${m.id}\``,
		`Exercises from ${sections.map((s) => `§${s}`).join(", ")}, in the book's order. Language: ${m.language}.`,
		pack.notation.conventions.length ? `## Conventions (the book's; keep them)\n${pack.notation.conventions.map((c) => `- ${c}`).join("\n")}` : "",
		reached.length ? `## Notation (write exactly these)\n${reached.map((s) => `- \`${s.latex}\`: ${s.meaning}${s.notThis?.length ? ` (never ${s.notThis.map((n) => `\`${n}\``).join(", ")})` : ""}`).join("\n")}` : "",
		`## Exercises\n${blocks.join("\n\n")}`,
	].filter(Boolean).join("\n\n");
}

/** The doctrine for a book practice session, added to the practice doctrine. */
export function bookPracticeDoctrine(input: { hasSolutions: boolean }): string {
	return [
		"# Book practice",
		"This practice session works the book's own exercises, listed in the seed below. The practice doctrine above still holds; these rules say where the problems come from.",
		"- **The book's exercises, in order.** Serve the next exercise that is not solved or skipped, unless the learner picks another. Fetch it with `book_item` and pose it with `problem`: the statement is the book's text verbatim, headed by its number and page (\"**Exercise 2.3.4** (p. 40)\"). An exercise with parts may be posed one part at a time.",
		"- **The book's notation and terms,** in your hints and your model solution too.",
		input.hasSolutions
			? "- **The solution manual** (`book_solution`) is for grading and hints: read it before writing the model solution, never show it or its steps before the learner has finished, and say when your model solution follows it."
			: "- **No solution manual** for this book: write the model solution yourself, in the book's notation, using only results from the book up to this section.",
		"- **Record every exercise** with `book_exercise` after you conclude it: solved, attempted (worked on, not finished) or skipped (only when the learner chooses to), with the parts done. Add `grade` when the learner wrote the work themselves: S for a computation or application, P for a proof.",
		"- **Variations are yours.** When the book's exercises run out, or the learner wants more of one kind, pose your own variations and label them as yours (no `book_exercise` for them).",
		"- **Stuck on a result the exercise needs?** Show it as a book block (`book_item`, then its fence) instead of re-teaching; for a whole missing idea, suggest a sitting of the course.",
	].join("\n");
}

export { itemBlock };
