/**
 * Book packs (docs/book-courses-plan.md §2, format spec docs/book-pack-format.md):
 * a textbook in an LLM-friendly form — a manifest with the table of contents,
 * one Markdown file per leaf section with every numbered item fenced, and a
 * notation file. The item index is DERIVED from the section files (one source
 * of truth); nothing here touches the filesystem.
 */

export const BOOK_FORMAT = 1;
export const BOOK_ID_PATTERN = /^bk_[a-z0-9][a-z0-9_-]*$/;
/** Section and item ids: the printed numbering with a prefix, e.g. "2.3", "thm:2.3.4", "ex-in-text:2.3.a". */
const SECTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ITEM_ID_PATTERN = /^[a-z][a-z-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface TocEntry {
	id: string;
	/** As printed: "§2.3", "Chapter 2". */
	number?: string;
	title: string;
	/** Printed pages, inclusive. */
	pages?: [number, number];
	/** Leaf sections only: the section file, relative to the pack ("sections/2.3.md"). */
	file?: string;
	/** A section the book marks as skippable (starred). */
	optional?: boolean;
	children?: TocEntry[];
}

export interface BookManifest {
	format: typeof BOOK_FORMAT;
	id: string;
	title: string;
	authors: string[];
	edition?: string;
	year?: number;
	/** The book's language ("en"): quoting and notation follow it. */
	language: string;
	/** Printed page = PDF page − offset. */
	pageOffset?: number;
	/** The book's own statement of what it assumes (preface), verbatim. */
	assumes?: string;
	/** The learner's PDF of the book, for the page view: an absolute path, or relative to the pack. Absent: `source.pdf` in the pack, if there. */
	pdf?: string;
	toc: TocEntry[];
}

export interface BookSymbol {
	latex: string;
	meaning: string;
	/** Item or section id where the book introduces it. Absent: from the start. */
	introducedAt?: string;
	/** Common alternatives the tutor must NOT write. */
	notThis?: string[];
}

export interface BookNotation {
	conventions: string[];
	symbols: BookSymbol[];
	macros?: Record<string, string>;
	terminology?: Array<{ term: string; meaning: string; notThis?: string[] }>;
}

export const ITEM_KINDS = [
	"definition", "axiom", "theorem", "lemma", "proposition", "corollary", "technique", "algorithm",
	"example", "remark", "notation", "exercise", "proof",
] as const;
export type BookItemKind = (typeof ITEM_KINDS)[number];

/** Item kinds that are concepts (map nodes): one testable unit each (decision 1). */
const CONCEPT_KIND: Partial<Record<BookItemKind, "definition" | "theorem" | "technique" | "fact">> = {
	definition: "definition",
	axiom: "fact",
	theorem: "theorem", lemma: "theorem", proposition: "theorem", corollary: "theorem",
	technique: "technique", algorithm: "technique",
};
export const conceptKindOf = (kind: BookItemKind) => CONCEPT_KIND[kind];
export const isConceptItem = (item: Pick<BookItem, "kind">) => CONCEPT_KIND[item.kind] !== undefined;

export interface BookItem {
	id: string;
	kind: BookItemKind;
	/** As printed: "Theorem 2.3.4", "7". */
	number?: string;
	title?: string;
	page?: number;
	sectionId: string;
	/** Item ids this one relies on, as the pack declares them. */
	uses: string[];
	/** Proofs: the item they prove. */
	of?: string;
	/** The block's body, verbatim. */
	text: string;
	/** Position in the whole book (0-based, book order). */
	order: number;
	/** 1-based line of the opening fence in its section file. */
	line: number;
	/** 1-based line of the closing fence in its section file. */
	endLine?: number;
}

export interface BookPack {
	manifest: BookManifest;
	notation: BookNotation;
	/** Leaf section id → its Markdown. */
	sections: Map<string, string>;
	/** Item ids the learner checked against the PDF (review.json). */
	checked: Set<string>;
	/** Exercise id → its solution, verbatim (solutions/*.md, from the learner's solution manual). For grading and hints only. */
	solutions?: Map<string, string>;
	/** The PDF on disk, when the pack names one or holds source.pdf. */
	pdfPath?: string;
}

/** The port the app reads books through (adapter: src/store/books.ts). */
export interface BookStore {
	list(): Array<{ id: string; title: string; authors: string[]; sections: number }>;
	get(id: string): BookPack | null;
	/** Mark items checked (or unchecked) against the PDF: review.json. Absent: read-only store. */
	setChecked?(id: string, itemIds: readonly string[], checked: boolean): void;
}

/** The PDF page of a printed page (pageOffset: front matter). */
export const pdfPageOf = (manifest: Pick<BookManifest, "pageOffset">, printed: number) => printed + (manifest.pageOffset ?? 0);

// ─── Shape checks ────────────────────────────────────────────────────────────

const isStr = (v: unknown): v is string => typeof v === "string";

export function manifestProblems(value: unknown): string[] {
	const m = value as Partial<BookManifest> | null;
	if (!m || typeof m !== "object") return ["book.json is not an object."];
	const problems: string[] = [];
	if (m.format !== BOOK_FORMAT) problems.push(`book.json: format must be ${BOOK_FORMAT}.`);
	if (!isStr(m.id) || !BOOK_ID_PATTERN.test(m.id)) problems.push(`book.json: id must match ${BOOK_ID_PATTERN} (e.g. "bk_author-short-title").`);
	if (!isStr(m.title) || !m.title.trim()) problems.push("book.json: title is required.");
	if (!Array.isArray(m.authors) || !m.authors.every(isStr)) problems.push("book.json: authors must be a list of names.");
	if (!isStr(m.language)) problems.push("book.json: language is required (\"en\").");
	if (m.pdf !== undefined && (!isStr(m.pdf) || !m.pdf.trim())) problems.push("book.json: pdf must be a path to the book's PDF.");
	if (!Array.isArray(m.toc) || m.toc.length === 0) { problems.push("book.json: toc must be a non-empty list."); return problems; }
	const seen = new Set<string>();
	const walk = (entries: unknown[], where: string) => {
		for (const raw of entries) {
			const e = raw as Partial<TocEntry>;
			if (!e || !isStr(e.id) || !SECTION_ID_PATTERN.test(e.id)) { problems.push(`toc (${where}): an entry has no valid id.`); continue; }
			if (seen.has(e.id)) problems.push(`toc: duplicate id "${e.id}".`);
			seen.add(e.id);
			if (!isStr(e.title)) problems.push(`toc "${e.id}": title is required.`);
			if (e.pages && !(Array.isArray(e.pages) && e.pages.length === 2 && e.pages.every((p) => Number.isInteger(p)) && e.pages[0]! <= e.pages[1]!)) problems.push(`toc "${e.id}": pages must be [first, last].`);
			const kids = e.children ?? [];
			if (!Array.isArray(kids)) { problems.push(`toc "${e.id}": children must be a list.`); continue; }
			if (kids.length === 0 && !isStr(e.file)) problems.push(`toc "${e.id}": a leaf section needs a file ("sections/${e.id}.md").`);
			if (kids.length > 0 && e.file) problems.push(`toc "${e.id}": only leaf sections have a file; put the text in its subsections.`);
			walk(kids, e.id);
		}
	};
	walk(m.toc, "top");
	return problems;
}

export function notationProblems(value: unknown): string[] {
	const n = value as Partial<BookNotation> | null;
	if (!n || typeof n !== "object") return ["notation.json is not an object."];
	const problems: string[] = [];
	if (!Array.isArray(n.conventions) || !n.conventions.every(isStr)) problems.push("notation.json: conventions must be a list of strings.");
	if (!Array.isArray(n.symbols)) problems.push("notation.json: symbols must be a list.");
	else n.symbols.forEach((s, i) => {
		if (!s || !isStr(s.latex) || !isStr(s.meaning)) problems.push(`notation.json: symbols[${i}] needs latex and meaning.`);
		if (s?.notThis && !(Array.isArray(s.notThis) && s.notThis.every(isStr))) problems.push(`notation.json: symbols[${i}].notThis must be a list of strings.`);
	});
	if (n.macros !== undefined) {
		if (!n.macros || typeof n.macros !== "object" || Array.isArray(n.macros)) {
			problems.push("notation.json: macros must be an object mapping \\command names to strings.");
		} else {
			for (const [k, v] of Object.entries(n.macros)) {
				if (!/^\\[A-Za-z@]+$/.test(k)) problems.push(`notation.json: macro key "${k}" must be a TeX control sequence starting with \\ (letters/@ only).`);
				if (!isStr(v)) problems.push(`notation.json: macro "${k}" value must be a string.`);
			}
		}
	}
	return problems;
}

// ─── TOC ─────────────────────────────────────────────────────────────────────

/** Every TOC entry in book order (depth first), with its depth. */
export function tocEntries(toc: readonly TocEntry[]): Array<TocEntry & { depth: number }> {
	const out: Array<TocEntry & { depth: number }> = [];
	const walk = (entries: readonly TocEntry[], depth: number) => {
		for (const e of entries) { out.push({ ...e, depth }); walk(e.children ?? [], depth + 1); }
	};
	walk(toc, 0);
	return out;
}

export const leafSections = (toc: readonly TocEntry[]) => tocEntries(toc).filter((e) => !(e.children?.length));

/** The leaf sections under an entry (itself when it is a leaf). */
export function leavesUnder(toc: readonly TocEntry[], id: string): TocEntry[] {
	const entry = tocEntries(toc).find((e) => e.id === id);
	return entry ? leafSections([entry]) : [];
}

// ─── Section parsing ─────────────────────────────────────────────────────────

const OPEN = /^:::\s*([a-z-]+)\s*(?:\{(.*)\})?\s*$/;
const CLOSE = /^:::\s*$/;

/** `{#thm:2.3.4 number="Theorem 2.3.4" page=86 uses="a, b"}` → attributes. */
export function parseAttributes(raw: string): { id?: string; attrs: Record<string, string>; problems: string[] } {
	const attrs: Record<string, string> = {};
	const problems: string[] = [];
	let id: string | undefined;
	const re = /#([^\s"}]+)|([A-Za-z][\w-]*)\s*=\s*(?:"([^"]*)"|([^\s"]+))|(\S+)/g;
	for (const m of raw.matchAll(re)) {
		if (m[1]) id = m[1];
		else if (m[2]) attrs[m[2]] = m[3] ?? m[4] ?? "";
		else if (m[5]) problems.push(`unreadable attribute "${m[5]}"`);
	}
	return { ...(id ? { id } : {}), attrs, problems };
}

const listAttr = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** The fenced items of one section file, in order. `order` is section-local here; indexBook makes it global. */
export function parseSection(sectionId: string, markdown: string): { items: BookItem[]; problems: string[] } {
	const items: BookItem[] = [];
	const problems: string[] = [];
	const lines = markdown.split(/\r?\n/);
	let open: { kind: string; head: string; line: number; body: string[] } | null = null;
	const proofsByTarget = new Map<string, number>();
	lines.forEach((text, index) => {
		const line = index + 1;
		if (open) {
			if (CLOSE.test(text)) {
				const parsed = parseAttributes(open.head);
				for (const p of parsed.problems) problems.push(`${sectionId}:${open.line}: ${p}.`);
				if (!(ITEM_KINDS as readonly string[]).includes(open.kind)) problems.push(`${sectionId}:${open.line}: unknown item kind "${open.kind}" (one of ${ITEM_KINDS.join(", ")}).`);
				const kind = open.kind as BookItemKind;
				const of = parsed.attrs.of;
				let id = parsed.id;
				if (!id && kind === "proof" && of) {
					const n = (proofsByTarget.get(of) ?? 0) + 1;
					proofsByTarget.set(of, n);
					id = `proof:${of.replace(/^[a-z-]+:/, "")}${n > 1 ? `-${n}` : ""}`;
				}
				if (!id) problems.push(`${sectionId}:${open.line}: ${kind} block has no id ({#kind:number}).`);
				else if (!ITEM_ID_PATTERN.test(id)) problems.push(`${sectionId}:${open.line}: item id "${id}" must look like "thm:2.3.4".`);
				const page = parsed.attrs.page !== undefined ? Number(parsed.attrs.page) : undefined;
				if (page !== undefined && !Number.isInteger(page)) problems.push(`${sectionId}:${open.line}: page must be a whole number.`);
				const body = open.body.join("\n").trim();
				if (!body) problems.push(`${sectionId}:${open.line}: ${id ?? kind} is empty.`);
				if (id) items.push({
					id,
					kind,
					...(parsed.attrs.number ? { number: parsed.attrs.number } : {}),
					...(parsed.attrs.title ? { title: parsed.attrs.title } : {}),
					...(page !== undefined && Number.isInteger(page) ? { page } : {}),
					sectionId,
					uses: listAttr(parsed.attrs.uses),
					...(of ? { of } : {}),
					text: body,
					order: items.length,
					line: open.line,
					endLine: line,
				});
				open = null;
				return;
			}
			if (OPEN.test(text)) problems.push(`${sectionId}:${line}: a block opens inside ${open.kind} (line ${open.line}); close it with ":::" first.`);
			open.body.push(text);
			return;
		}
		const m = OPEN.exec(text);
		if (m) open = { kind: m[1]!, head: m[2] ?? "", line, body: [] };
	});
	if (open) problems.push(`${sectionId}:${(open as { line: number }).line}: ${(open as { kind: string }).kind} block is never closed.`);
	return { items, problems };
}

/**
 * A solutions file (solutions/*.md, from the learner's own solution manual):
 * `::: solution {of="exr:2.3.4"}` … `:::` blocks; text between them is ignored.
 */
export function parseSolutions(file: string, markdown: string): { solutions: Map<string, string>; problems: string[] } {
	const solutions = new Map<string, string>();
	const problems: string[] = [];
	let open: { of?: string; line: number; body: string[] } | null = null;
	markdown.split(/\r?\n/).forEach((text, index) => {
		const line = index + 1;
		if (open) {
			if (CLOSE.test(text)) {
				const body = open.body.join("\n").trim();
				if (!open.of) problems.push(`${file}:${open.line}: a solution needs of="exr:…".`);
				else if (!body) problems.push(`${file}:${open.line}: the solution of ${open.of} is empty.`);
				else if (solutions.has(open.of)) problems.push(`${file}:${open.line}: a second solution of ${open.of}.`);
				else solutions.set(open.of, body);
				open = null;
				return;
			}
			if (OPEN.test(text)) problems.push(`${file}:${line}: a block opens inside the solution at line ${open.line}; close it with ":::" first.`);
			open.body.push(text);
			return;
		}
		const m = OPEN.exec(text);
		if (!m) return;
		if (m[1] !== "solution") { problems.push(`${file}:${line}: only solution blocks belong in a solutions file, not "${m[1]}".`); return; }
		const of = parseAttributes(m[2] ?? "").attrs.of;
		open = { ...(of ? { of } : {}), line, body: [] };
	});
	if (open) problems.push(`${file}:${(open as { line: number }).line}: solution block is never closed.`);
	return { solutions, problems };
}

// ─── Index and validation ────────────────────────────────────────────────────

export interface BookIndex {
	items: BookItem[];
	byId: Map<string, BookItem>;
	/** Leaf section id → its items, in order. */
	bySection: Map<string, BookItem[]>;
	/** Leaf section ids in book order. */
	sectionOrder: string[];
}

export function indexBook(pack: Pick<BookPack, "manifest" | "sections">): BookIndex & { problems: string[] } {
	const problems: string[] = [];
	const items: BookItem[] = [];
	const byId = new Map<string, BookItem>();
	const bySection = new Map<string, BookItem[]>();
	const sectionOrder = leafSections(pack.manifest.toc).map((e) => e.id);
	for (const sectionId of sectionOrder) {
		const markdown = pack.sections.get(sectionId);
		if (markdown === undefined) { bySection.set(sectionId, []); continue; }
		const parsed = parseSection(sectionId, markdown);
		problems.push(...parsed.problems);
		const own: BookItem[] = [];
		for (const item of parsed.items) {
			if (byId.has(item.id)) { problems.push(`${sectionId}:${item.line}: duplicate item id "${item.id}" (also in ${byId.get(item.id)!.sectionId}).`); continue; }
			const placed = { ...item, order: items.length };
			items.push(placed);
			own.push(placed);
			byId.set(placed.id, placed);
		}
		bySection.set(sectionId, own);
	}
	return { items, byId, bySection, sectionOrder, problems };
}

/** LaTeX spans of a text: $$…$$, \[…\], $…$, \(…\). Escaped \$ is not a delimiter. */
export function latexSpans(text: string): Array<{ tex: string; display: boolean }> {
	const spans: Array<{ tex: string; display: boolean }> = [];
	const re = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|(?<!\\)\$((?:\\\$|[^$])+?)(?<!\\)\$|\\\(([\s\S]+?)\\\)/g;
	for (const m of text.matchAll(re)) {
		const tex = m[1] ?? m[2] ?? m[3] ?? m[4];
		if (tex !== undefined) spans.push({ tex, display: m[1] !== undefined || m[2] !== undefined });
	}
	return spans;
}

// A number is digits (or an appendix letter, "E.2.1") with an optional roman last part ("1.2.iv").
const REFERENCE = /\b(Theorem|Lemma|Proposition|Corollary|Definition|Example|Exercise)\s+((?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)+)(?:[a-z]|\.[ivxlc]+)?)\b/g;
const ROMAN: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };
const romanValue = (r: string) => [...r].reduce((sum, ch, k) => (ROMAN[ch]! < (ROMAN[r[k + 1] ?? ""] ?? 0) ? sum - ROMAN[ch]! : sum + ROMAN[ch]!), 0);
/** The dotted number in a printed label: "1.1.1 Definition", "Theorem 2.3.4" → "1.1.1", "2.3.4". */
export const printedNumber = (label: string | undefined) =>
	/(?:\b[A-Z]|\d+)(?:\.\d+)*\.[ivxlc]+\b|\b[A-Z](?:\.\d+)+[a-z]?|\d+(?:\.\d+)+[a-z]?/.exec(label ?? "")?.[0] ?? /\d+[a-z]?/.exec(label ?? "")?.[0];
const trailingNumber = (number: string | undefined) => {
	const printed = printedNumber(number) ?? "";
	const roman = /(?:^|\.)([ivxlc]+)$/.exec(printed);
	if (roman) return romanValue(roman[1]!);
	const m = /(\d+)(?!.*\d)/.exec(printed);
	return m ? Number(m[1]) : null;
};

export interface BookReport {
	errors: string[];
	warnings: string[];
	stats: { sections: number; transcribed: number; items: number; byKind: Record<string, number>; latexSpans: number; solutions?: number };
}

/**
 * Check a pack (§2.2): structure and ids are errors; numbering gaps,
 * unresolved prose references, pages outside their section and LaTeX that
 * does not parse are warnings (they usually mean a dropped page or a
 * transcription slip). `checkLatex` returns an error message or null; the
 * CLI passes KaTeX, tests pass a stub.
 */
export function validateBook(
	input: { manifest: unknown; notation: unknown; sections: Map<string, string>; files?: readonly string[]; solutionFiles?: ReadonlyMap<string, string> },
	options: { checkLatex?: (tex: string, display: boolean, macros: Record<string, string>) => string | null } = {},
): BookReport {
	const errors = [...manifestProblems(input.manifest), ...notationProblems(input.notation)];
	const warnings: string[] = [];
	const empty = { sections: 0, transcribed: 0, items: 0, byKind: {}, latexSpans: 0 };
	if (manifestProblems(input.manifest).length) return { errors, warnings, stats: empty };
	const manifest = input.manifest as BookManifest;
	const notation = (notationProblems(input.notation).length ? { conventions: [], symbols: [] } : input.notation) as BookNotation;
	const leaves = leafSections(manifest.toc);
	const missing = leaves.filter((leaf) => !input.sections.has(leaf.id));
	if (missing.length) warnings.push(`${missing.length} of ${leaves.length} sections are not transcribed yet (no file): ${missing.slice(0, 8).map((l) => l.id).join(", ")}${missing.length > 8 ? ", …" : ""}. The tutor sees them as not transcribed.`);
	if (input.files) {
		const named = new Set(leaves.map((l) => l.file?.replace(/\\/g, "/")));
		for (const file of input.files) if (!named.has(file)) warnings.push(`${file} is not named by any toc entry.`);
	}
	const index = indexBook({ manifest, sections: input.sections });
	errors.push(...index.problems);
	const pagesOf = new Map(leaves.map((l) => [l.id, l.pages]));
	// An item answers to its printed number, its id's number ("exr:2.3.9"), and, for a bare
	// printed number ("9", as exercises are printed), that number under its section ("2.3.9").
	const numbers = new Set(index.items.flatMap((i) => {
		const printed = printedNumber(i.number);
		const fromId = /^[a-z-]+:((?:\d+|[A-Z])(?:\.\d+)*(?:[a-z]|\.[ivxlc]+)?)(?:-\d+)?$/.exec(i.id)?.[1];
		const underSection = printed && !printed.includes(".") ? `${i.sectionId}.${printed}` : undefined;
		return [printed, fromId, underSection].filter(Boolean) as string[];
	}));
	let spans = 0;
	for (const item of index.items) {
		for (const ref of item.uses) if (!index.byId.has(ref)) errors.push(`${item.id}: uses "${ref}", which is no item.`);
		if (item.of && !index.byId.has(item.of)) errors.push(`${item.id}: proves "${item.of}", which is no item.`);
		if (item.kind === "proof" && !item.of) errors.push(`${item.id}: a proof needs of="…".`);
		const pages = pagesOf.get(item.sectionId);
		if (pages && item.page !== undefined && (item.page < pages[0] || item.page > pages[1])) warnings.push(`${item.id}: page ${item.page} is outside its section's pages ${pages[0]}–${pages[1]}.`);
		for (const m of item.text.matchAll(REFERENCE)) if (!numbers.has(m[2]!)) warnings.push(`${item.id}: mentions "${m[0]}", which matches no item number (a missing item, or one in another book).`);
	}
	for (const [sectionId, markdown] of input.sections) {
		for (const span of latexSpans(markdown)) {
			spans++;
			const problem = options.checkLatex?.(span.tex, span.display, notation.macros ?? {});
			if (problem) warnings.push(`${sectionId}: LaTeX does not parse: ${span.tex.slice(0, 60).replace(/\s+/g, " ")}${span.tex.length > 60 ? "…" : ""} (${problem})`);
		}
	}
	// Numbering gaps: within a section, numbered items share one counter in most
	// books; exercises have their own. A jump of more than one is a warning.
	for (const [sectionId, items] of index.bySection) {
		for (const family of [items.filter((i) => i.kind !== "exercise" && i.kind !== "proof"), items.filter((i) => i.kind === "exercise")]) {
			const seq = family.map((i) => ({ id: i.id, n: trailingNumber(i.number) })).filter((x): x is { id: string; n: number } => x.n !== null);
			for (let k = 1; k < seq.length; k++) {
				const gap = seq[k]!.n - seq[k - 1]!.n;
				if (gap > 1) warnings.push(`${sectionId}: numbering jumps from ${seq[k - 1]!.id} to ${seq[k]!.id} (a dropped page?).`);
				if (gap <= 0) warnings.push(`${sectionId}: ${seq[k]!.id} is not numbered after ${seq[k - 1]!.id}.`);
			}
		}
	}
	const seenSolutions = new Map<string, string>();
	for (const [file, markdown] of input.solutionFiles ?? []) {
		const parsed = parseSolutions(file, markdown);
		errors.push(...parsed.problems);
		for (const of of parsed.solutions.keys()) {
			const target = index.byId.get(of);
			if (!target) errors.push(`${file}: a solution of "${of}", which is no item.`);
			else if (target.kind !== "exercise") errors.push(`${file}: a solution of ${of}, which is a ${target.kind}, not an exercise.`);
			const prev = seenSolutions.get(of);
			if (prev) errors.push(`${file}: duplicate solution of ${of} (also in ${prev}).`);
			else seenSolutions.set(of, file);
		}
	}
	for (const symbol of notation.symbols) {
		if (symbol.introducedAt && !index.byId.has(symbol.introducedAt) && !index.sectionOrder.includes(symbol.introducedAt)) warnings.push(`notation ${symbol.latex}: introducedAt "${symbol.introducedAt}" is no item or section.`);
	}
	const byKind: Record<string, number> = {};
	for (const item of index.items) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
	const solutions = [...(input.solutionFiles ?? new Map()).entries()].reduce((n, [file, md]) => n + parseSolutions(file, md).solutions.size, 0);
	return { errors, warnings, stats: { sections: leaves.length, transcribed: leaves.length - missing.length, items: index.items.length, byKind, latexSpans: spans, ...(input.solutionFiles?.size ? { solutions } : {}) } };
}

// ─── Reading helpers ─────────────────────────────────────────────────────────

/** An item as the tutor quotes it: a header line and the verbatim body. */
export function itemBlock(item: BookItem, checked: boolean): string {
	const head = [item.number ?? item.id, item.title ? `(${item.title})` : "", item.page !== undefined ? `· p. ${item.page}` : "", checked ? "" : "· unverified transcription"].filter(Boolean).join(" ");
	return `**${head}** \`${item.id}\`\n\n${item.text}`;
}

/** Notation the learner has reached: symbols introduced at or before `uptoOrder` (absent introducedAt: always). */
export function notationUpTo(notation: BookNotation, index: BookIndex, uptoOrder: number): BookSymbol[] {
	const orderOf = (id: string) => index.byId.get(id)?.order ?? (index.bySection.get(id)?.[0]?.order ?? Number.POSITIVE_INFINITY);
	return notation.symbols.filter((s) => !s.introducedAt || orderOf(s.introducedAt) <= uptoOrder);
}

/** Case-insensitive substring search over the section files: section, nearest item, and a snippet. */
export function searchBook(pack: BookPack, index: BookIndex, query: string, limit = 12): Array<{ sectionId: string; itemId?: string; snippet: string }> {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const hits: Array<{ sectionId: string; itemId?: string; snippet: string }> = [];
	for (const sectionId of index.sectionOrder) {
		const markdown = pack.sections.get(sectionId);
		if (!markdown) continue;
		const lines = markdown.split(/\r?\n/);
		const items = index.bySection.get(sectionId) ?? [];
		lines.forEach((text, i) => {
			if (hits.length >= limit || !text.toLowerCase().includes(q)) return;
			const at = i + 1;
			const item = [...items].reverse().find((it) => it.line <= at && at <= (it.endLine ?? (it.line + it.text.split("\n").length + 1)));
			hits.push({ sectionId, ...(item ? { itemId: item.id } : {}), snippet: text.trim().slice(0, 240) });
		});
		if (hits.length >= limit) break;
	}
	return hits;
}
