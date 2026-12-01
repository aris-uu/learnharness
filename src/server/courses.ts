/**
 * Courses, server side (docs/course-plans-plan.md): the ports bound to the
 * wired stores, and the operations the course routes call. The logic lives
 * in core/course-ops.ts and core/course.ts; this file only binds stores and
 * shapes route payloads.
 */
import type { ChatRecord } from "../core/contracts.ts";
import {
	buildCourseFactsCache, courseOfChat, courseViews, createBookCourse, ensureCourseForChat, joinCourse, openCourseBook, startCourseSitting, syncSitting, taughtInCourse, ungroupChat, saveDigest, sittingFromChat, sourceFromChat,
	type CoursePorts,
} from "../core/course-ops.ts";
import { bookPosition, bookSpine, exerciseCounts, itemLabel, scopeLeaves, type CourseBook, type ProofMode } from "../core/book-course.ts";
import {
	courseProgress, emptyCourse, mapFromMatches, matchTableProblems, proposeNodeMatches, reconstructedHandoff, upsertSitting,
	type CourseNodeView, type CourseRecord, type NodeMatchRow,
} from "../core/course.ts";
import { stores } from "./stores.ts";
import { mergeConcepts, validateConceptMerge } from "./concepts.ts";

export function coursePorts(): CoursePorts {
	return {
		chatStore: stores.chatStore,
		courseStore: stores.courseStore,
		mathStore: stores.mathStore,
		weights: () => stores.fsrsWeightsStore.read(),
		bookStore: stores.bookStore,
	};
}

/** A book course's book, for the course page (docs/book-courses-plan.md §7). */
export interface CourseBookView {
	bookId: string;
	title: string;
	installed: boolean;
	scope: CourseBook["scope"];
	start?: string;
	proofMode: ProofMode;
	skip: string[];
	next?: string;
	spine: Array<{ itemId: string; label: string; sectionId: string; page?: number; conceptId?: string; state: CourseNodeView["state"]; skipped: boolean; beforeStart: boolean }>;
	/** Leaf sections in scope, with their exercise counts (§6). */
	sections: Array<{ id: string; title: string; exercises: ReturnType<typeof exerciseCounts> }>;
	/** Book practice sessions of this course, newest first. */
	practice: Array<{ chatId: string; title: string; sections: string[]; createdAt: string }>;
}

function bookViewOf(course: CourseRecord, nodes: readonly CourseNodeView[]): CourseBookView | undefined {
	if (!course.book) return undefined;
	const ports = coursePorts();
	const opened = openCourseBook(ports, course);
	const base = { bookId: course.book.bookId, scope: course.book.scope, ...(course.book.start ? { start: course.book.start } : {}), proofMode: course.book.proofMode, skip: course.book.skip };
	const practice = stores.chatStore.listChats()
		.filter((c) => c.settings?.bookPractice?.courseId === course.id)
		.map((c) => ({ chatId: c.id, title: c.title, sections: c.settings!.bookPractice!.sections, createdAt: c.createdAt }))
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	if (!opened) return { ...base, title: course.book.bookId, installed: false, spine: [], sections: [], practice };
	const states = new Map(nodes.map((n) => [n.id, n.state]));
	const spine = bookSpine(opened.pack, opened.index, course.book);
	const next = bookPosition(spine, taughtInCourse(ports, course)).next;
	return {
		...base,
		title: opened.pack.manifest.title,
		installed: true,
		...(next ? { next: next.item.id } : {}),
		sections: scopeLeaves(opened.pack.manifest.toc, course.book.scope).map((leaf) => ({ id: leaf.id, title: leaf.title, exercises: exerciseCounts(opened.index, course.book!, leaf.id) })),
		practice,
		spine: spine.map((s) => ({
			itemId: s.item.id, label: itemLabel(s.item), sectionId: s.item.sectionId, ...(s.item.page !== undefined ? { page: s.item.page } : {}),
			...(s.binding ? { conceptId: s.binding.conceptId } : {}),
			state: (s.binding ? states.get(s.binding.conceptId) : undefined) ?? "later", skipped: s.skipped, beforeStart: s.beforeStart,
		})),
	};
}

export function listBooks() {
	return stores.bookStore.list();
}

/** Each installed book's KaTeX macros (notation.json), for rendering its text and a tutor that writes `\Set`. */
export function installedBookMacros(): Record<string, Record<string, string>> {
	const out: Record<string, Record<string, string>> = {};
	for (const { id } of stores.bookStore.list()) {
		const macros = stores.bookStore.get(id)?.notation.macros;
		if (macros && Object.keys(macros).length) out[id] = macros;
	}
	return out;
}

/** "New course from a book" (§1): the course has no sittings until the first one is started from its page. */
export function newBookCourse(input: { bookId: string; title?: string; from?: string; to?: string; proofMode?: ProofMode }): CourseRecord | { error: string } {
	return createBookCourse(coursePorts(), input);
}

/** A new chat joins a course directly (its first sitting, or any sitting started from the course page with no earlier chat). */
export function joinCourseSitting(newChatId: string, courseId: string): CourseRecord | null {
	return joinCourse(coursePorts(), newChatId, courseId);
}

export interface CourseSittingView {
	chatId: string;
	title: string;
	startedAt: string;
	closedAt?: string;
	budgetMin?: number;
	kind?: string;
	goals: CourseRecord["sittings"][number]["goals"];
	handoff?: string;
	handoffSource?: "close" | "reconstructed";
}

export interface CourseView {
	course: Pick<CourseRecord, "id" | "title" | "createdAt" | "updatedAt" | "digest" | "sources" | "map">;
	nodes: CourseNodeView[];
	progress: { done: number; total: number };
	sittings: CourseSittingView[];
	book?: CourseBookView;
}

export function readCourseView(courseId: string): CourseView | null {
	const course = stores.courseStore.get(courseId);
	if (!course) return null;
	const titles = new Map(stores.chatStore.listChats().map((c) => [c.id, c.title]));
	const nodes = courseViews(coursePorts(), course);
	return {
		course: { id: course.id, title: course.title, createdAt: course.createdAt, updatedAt: course.updatedAt, ...(course.digest ? { digest: course.digest } : {}), sources: course.sources, map: course.map },
		nodes,
		progress: courseProgress(nodes),
		sittings: course.sittings.map((s) => ({ ...s, title: titles.get(s.chatId) ?? s.chatId })),
		...(course.book ? { book: bookViewOf(course, nodes)! } : {}),
	};
}

export function listCourses(): Array<{ id: string; title: string; updatedAt: string; sittings: string[]; progress: { done: number; total: number } }> {
	const ports = coursePorts();
	const courses = stores.courseStore.list();
	const cache = courses.length ? buildCourseFactsCache(ports) : null;
	return courses.map((course) => ({
		id: course.id,
		title: course.title,
		updatedAt: course.updatedAt,
		sittings: course.sittings.map((s) => s.chatId),
		progress: courseProgress(courseViews(ports, course, { cache })),
	}));
}

/** The course view of a chat's course, for the plan window. */
export function courseViewOfChat(chatId: string): CourseView | null {
	const course = courseOfChat(coursePorts(), chatId);
	return course ? readCourseView(course.id) : null;
}

/** New chat continues an earlier sitting (the Continue card; chat creation). */
export function continueCourse(newChatId: string, fromChatId: string): CourseRecord | null {
	return startCourseSitting(coursePorts(), newChatId, fromChatId);
}

/** §9.1: make a course from one session (with a reconstructed hand-off when it was never closed). */
export function adoptChat(chatId: string): CourseRecord | null {
	return ensureCourseForChat(coursePorts(), chatId, { reconstruct: true });
}

export function renameCourse(courseId: string, title: string): CourseRecord | null {
	const course = stores.courseStore.get(courseId);
	if (!course || !title.trim()) return null;
	const next = { ...course, title: title.trim().slice(0, 200), updatedAt: new Date().toISOString() };
	stores.courseStore.save(next);
	return next;
}

export function editDigest(courseId: string, digest: string): CourseRecord | null {
	const course = stores.courseStore.get(courseId);
	return course ? saveDigest(coursePorts(), course, digest.trim()) : null;
}

export function removeFromCourse(courseId: string, chatId: string): CourseRecord | null {
	return ungroupChat(coursePorts(), courseId, chatId);
}

export function refreshSitting(chatId: string): void {
	syncSitting(coursePorts(), chatId);
}

// ─── Grouping (§9.2) ─────────────────────────────────────────────────────────

export class CourseGroupError extends Error {}

function groupInputs(courseId: string | null, chatIds: readonly string[]) {
	const course = courseId ? stores.courseStore.get(courseId) : null;
	if (courseId && !course) throw new CourseGroupError(`No course ${courseId}.`);
	const chats = chatIds.map((id) => stores.chatStore.getChat(id));
	const missing = chatIds.filter((_, i) => !chats[i]);
	if (missing.length) throw new CourseGroupError(`No session ${missing.join(", ")}.`);
	const fresh = (chats as ChatRecord[]).filter((chat) => !course?.sittings.some((s) => s.chatId === chat.id));
	if (!course && fresh.length < 1) throw new CourseGroupError("Pick at least one session.");
	return { course, chats: fresh };
}

/**
 * The proposed matching table for grouping `chatIds` (into `courseId`, or a
 * new course). An existing course contributes its map as one more source,
 * keyed by the course id, so its nodes keep their ids.
 */
export function proposeGroup(courseId: string | null, chatIds: readonly string[]): { rows: NodeMatchRow[]; chats: Array<{ chatId: string; title: string; nodes: number; courseId?: string }> } {
	const { course, chats } = groupInputs(courseId, chatIds);
	const sources = [
		...(course ? [{ chatId: course.id, tree: course.map }] : []),
		...chats.map((chat) => ({ chatId: chat.id, tree: chat.tree })),
	];
	const rows = proposeNodeMatches(sources).map((row) => {
		// An existing course node keeps its id.
		const own = course ? row.from[course.id] : undefined;
		return own ? { ...row, courseNodeId: own } : row;
	});
	return {
		rows,
		chats: chats.map((chat) => ({
			chatId: chat.id,
			title: chat.title,
			nodes: chat.tree?.nodes.length ?? 0,
			...(courseOfChat(coursePorts(), chat.id) ? { courseId: courseOfChat(coursePorts(), chat.id)!.id } : {}),
		})),
	};
}

/**
 * Apply a confirmed matching table: chats already in another course move
 * (their old course loses them), every adopted chat becomes a sitting in
 * date order, and every merge row merges its concepts for good
 * (server/concepts.ts: attempts, graph, chats and courses are rewritten).
 */
export function applyGroup(input: { courseId: string | null; chatIds: readonly string[]; rows: readonly NodeMatchRow[]; title?: string }): CourseRecord {
	const ports = coursePorts();
	const { course: existing, chats } = groupInputs(input.courseId, input.chatIds);
	const sources = [
		...(existing ? [{ chatId: existing.id, tree: existing.map }] : []),
		...chats.map((chat) => ({ chatId: chat.id, tree: chat.tree })),
	];
	const problems = matchTableProblems(input.rows, sources);
	if (problems.length) throw new CourseGroupError(problems.join(" "));
	// The existing course map is the base: its nodes keep their ids.
	const { map, merges } = mapFromMatches(input.rows, sources, existing?.map);
	// Validate every merge BEFORE mutating any store so failures never leave partial state.
	for (const merge of merges) validateConceptMerge(merge.from, merge.into);
	const now = new Date().toISOString();
	let course: CourseRecord = existing ?? emptyCourse({ title: input.title?.trim() || chats[0]!.title, nowIso: now });
	// Apply confirmed merges first so attempts.jsonl, chat trees and goals already reflect the merged ids
	// before reconstructed hand-offs inspect courseViews.
	for (const merge of merges) mergeConcepts(merge.from, merge.into, { reason: `course grouping (${course.id})` });
	if (existing) course = stores.courseStore.get(existing.id) ?? course;
	// Move chats out of other courses.
	for (const chat of chats) {
		const other = courseOfChat(ports, chat.id);
		if (other && other.id !== existing?.id) ungroupChat(ports, other.id, chat.id);
	}
	course = { ...course, map, updatedAt: now };
	if (input.title?.trim()) course = { ...course, title: input.title.trim() };
	const rename = new Map(merges.map((m) => [m.from, m.into]));
	for (const original of [...chats].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
		const chat = stores.chatStore.getChat(original.id) ?? original;
		const source = sourceFromChat(chat);
		if (source && !course.sources.some((s) => s.chatId === chat.id)) course = { ...course, sources: [...course.sources, source] };
		let sitting = sittingFromChat(chat);
		if (!sitting.handoff && (chat.kind ?? "teach") === "teach") {
			// §9.1 step 4, per adopted teach chat: a reconstructed hand-off.
			const nodes = new Set((chat.tree?.nodes ?? []).map((n) => rename.get(n.id) ?? n.id));
			const views = courseViews(ports, course).filter((v) => nodes.has(v.id));
			sitting = { ...sitting, handoff: reconstructedHandoff({ title: chat.title, views }), handoffSource: "reconstructed" };
		}
		course = upsertSitting(course, sitting, now);
	}
	stores.courseStore.save(course);
	for (const chat of chats) stores.chatStore.saveSettings(chat.id, { ...stores.chatStore.getChat(chat.id)?.settings, courseId: course.id });
	return stores.courseStore.get(course.id) ?? course;
}
