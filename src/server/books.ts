/**
 * Books, server side (docs/book-courses-plan.md §7): what the book routes
 * return. The library page (validator report, item review against the PDF),
 * one item for a book block in chat, a rendered page, the learner's
 * "checked" marks, and a sitting's place in its book (the location pill).
 */
import { indexBook, leafSections, validateBook, type BookIndex, type BookItem, type BookPack } from "../core/book.ts";
import { bookPosition, bookSpine, exerciseCounts, itemLabel } from "../core/book-course.ts";
import { bookPracticeProblems, courseOfChat, openCourseBook, taughtInCourse } from "../core/course-ops.ts";
import { renderBookPage } from "../agent/tools/book-page.ts";
import { readBookDir } from "../store/books.ts";
import { stores } from "./stores.ts";
import { coursePorts } from "./courses.ts";

const indexes = new WeakMap<BookPack, BookIndex>();
function indexOf(pack: BookPack): BookIndex {
	let index = indexes.get(pack);
	if (!index) { index = indexBook(pack); indexes.set(pack, index); }
	return index;
}

export interface BookItemView {
	bookId: string;
	bookTitle: string;
	itemId: string;
	kind: BookItem["kind"];
	number?: string;
	title?: string;
	page?: number;
	sectionId: string;
	text: string;
	checked: boolean;
	hasPdf: boolean;
	/** The proofs of this item, for "show proof". */
	proofs: string[];
}

function itemView(pack: BookPack, index: BookIndex, item: BookItem): BookItemView {
	return {
		bookId: pack.manifest.id, bookTitle: pack.manifest.title, itemId: item.id, kind: item.kind,
		...(item.number ? { number: item.number } : {}), ...(item.title ? { title: item.title } : {}), ...(item.page !== undefined ? { page: item.page } : {}),
		sectionId: item.sectionId, text: item.text, checked: pack.checked.has(item.id), hasPdf: Boolean(pack.pdfPath),
		proofs: index.items.filter((p) => p.kind === "proof" && p.of === item.id).map((p) => p.id),
	};
}

/** One item, for a book block. */
export function bookItem(bookId: string, itemId: string): BookItemView | null {
	const pack = stores.bookStore.get(bookId);
	if (!pack) return null;
	const index = indexOf(pack);
	const item = index.byId.get(itemId);
	return item ? itemView(pack, index, item) : null;
}

export interface BookLibraryView {
	id: string;
	title: string;
	authors: string[];
	edition?: string;
	hasPdf: boolean;
	pageOffset: number;
	report: { errors: string[]; warnings: string[]; stats: ReturnType<typeof validateBook>["stats"] };
	checked: number;
	sections: Array<{ id: string; number?: string; title: string; pages?: [number, number]; transcribed: boolean; items: BookItemView[] }>;
}

/** The library page for one book: the validator's report and every section's items with their review state. */
export function bookLibrary(bookId: string): BookLibraryView | null {
	const pack = stores.bookStore.get(bookId);
	if (!pack) return null;
	const index = indexOf(pack);
	const read = readBookDir(stores.bookStore.dir(bookId));
	const report = validateBook({ manifest: read.manifest, notation: read.notation, sections: read.sections, files: read.files, solutionFiles: read.solutionFiles });
	const m = pack.manifest;
	return {
		id: m.id, title: m.title, authors: m.authors, ...(m.edition ? { edition: m.edition } : {}),
		hasPdf: Boolean(pack.pdfPath), pageOffset: m.pageOffset ?? 0,
		report: { errors: report.errors, warnings: report.warnings, stats: report.stats },
		checked: pack.checked.size,
		sections: leafSections(m.toc).map((leaf) => ({
			id: leaf.id, ...(leaf.number ? { number: leaf.number } : {}), title: leaf.title, ...(leaf.pages ? { pages: leaf.pages } : {}),
			transcribed: pack.sections.has(leaf.id),
			items: (index.bySection.get(leaf.id) ?? []).map((item) => itemView(pack, index, item)),
		})),
	};
}

/** Mark items checked (or not) against the PDF. */
export function setBookChecked(bookId: string, itemIds: readonly string[], checked: boolean): { ok: true; checked: number } | { error: string } {
	const pack = stores.bookStore.get(bookId);
	if (!pack) return { error: `No installed book "${bookId}".` };
	const index = indexOf(pack);
	const unknown = itemIds.filter((id) => !index.byId.has(id));
	if (unknown.length) return { error: `Not items of the book: ${unknown.slice(0, 5).join(", ")}.` };
	stores.bookStore.setChecked(bookId, itemIds, checked);
	return { ok: true, checked: stores.bookStore.get(bookId)?.checked.size ?? 0 };
}

/** A printed page as a PNG. */
export async function bookPage(bookId: string, page: number): Promise<{ png: Buffer } | { error: string; status: number }> {
	const pack = stores.bookStore.get(bookId);
	if (!pack) return { error: `No installed book "${bookId}".`, status: 404 };
	const rendered = await renderBookPage(pack, page);
	return rendered.ok ? { png: rendered.png } : { error: rendered.error, status: pack.pdfPath ? 422 : 404 };
}

/** Where a sitting (or book practice session) is in its book: the location pill. */
export function chatBookLocation(chatId: string): { bookId: string; label: string; detail: string } | null {
	const ports = coursePorts();
	const chat = stores.chatStore.getChat(chatId);
	const practice = chat?.settings?.bookPractice;
	const course = practice ? stores.courseStore.get(practice.courseId) : courseOfChat(ports, chatId);
	if (!course?.book) return null;
	const opened = openCourseBook(ports, course);
	if (!opened) return null;
	const { pack, index, book } = opened;
	if (practice) {
		const counts = practice.sections.map((s) => ({ s, ...exerciseCounts(index, book, s) }));
		return {
			bookId: pack.manifest.id,
			label: `${practice.sections.map((s) => `§${s}`).join(", ")} · exercises`,
			detail: counts.map((c) => `§${c.s}: ${c.solved}/${c.total} solved`).join("; "),
		};
	}
	const spine = bookSpine(pack, index, book);
	const { after, next } = bookPosition(spine, taughtInCourse(ports, course));
	const short = (item: BookItem) => `${item.number ?? item.id}`;
	const at = after ?? next;
	const label = at
		? `§${at.item.sectionId} · ${after ? `after ${short(after.item)}` : `next ${short(next!.item)}`}`
		: "end of scope";
	const done = spine.filter((s) => s.binding && !s.skipped).length;
	return {
		bookId: pack.manifest.id,
		label,
		detail: `${pack.manifest.title}: ${after ? `last taught ${itemLabel(after.item)}` : "not started"}${next ? `; next ${itemLabel(next.item)}` : ""}. ${done} of ${spine.filter((s) => !s.skipped).length} items in scope are on the map.`,
	};
}

/** A book practice request: null when it is fine. */
export function checkBookPractice(input: { courseId: string; sections: readonly string[] }): string | null {
	return bookPracticeProblems(coursePorts(), input);
}

/** Per-section exercise counts for the course page. */
export function courseExerciseCounts(courseId: string): Record<string, ReturnType<typeof exerciseCounts>> {
	const course = stores.courseStore.get(courseId);
	const opened = course ? openCourseBook(coursePorts(), course) : null;
	if (!course?.book || !opened) return {};
	const out: Record<string, ReturnType<typeof exerciseCounts>> = {};
	for (const id of opened.index.sectionOrder) {
		const counts = exerciseCounts(opened.index, opened.book, id);
		if (counts.total) out[id] = counts;
	}
	return out;
}


