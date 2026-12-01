/**
 * Rule-based PDF → book pack sections (docs/book-pack-format.md, "from-pdf").
 * No model reads the book: the learner's own PDF is converted to Markdown by
 * src/agent/subagents/pdf-markdown.ts, and this module only cuts it into the
 * TOC's sections and wraps the book's numbered items in fenced blocks. Every
 * line of the source text is kept, in order. Pure: pages come in as strings.
 */
import { leafSections, type BookItemKind, type BookManifest, type TocEntry } from "./book.ts";

export interface SourcePage {
	/** PDF page number (1-based). */
	pdf: number;
	/** Printed page number (pdf − pageOffset). */
	printed: number;
	markdown: string;
}

const KIND_WORDS: Array<[RegExp, BookItemKind]> = [
	[/^definitions?\b/i, "definition"],
	[/^theorems?\b/i, "theorem"],
	[/^lemmas?\b/i, "lemma"],
	[/^propositions?\b/i, "proposition"],
	[/^corollar(y|ies)\b/i, "corollary"],
	[/^examples?\b/i, "example"],
	[/^remarks?\b/i, "remark"],
	[/^notation\b/i, "notation"],
	[/^(algorithm|method)\b/i, "algorithm"],
	[/^exercises?\b/i, "exercise"],
];
const PREFIX: Record<BookItemKind, string> = {
	definition: "def", axiom: "ax", theorem: "thm", lemma: "lem", proposition: "prop", corollary: "cor", technique: "tech", algorithm: "alg",
	example: "ex", remark: "rem", notation: "not", exercise: "exr", proof: "proof",
};
const kindOfWord = (text: string): BookItemKind | undefined => KIND_WORDS.find(([re]) => re.test(text))?.[1];

/** Strip Markdown decoration the converter adds to a line (heading marks, bold, list bullets). */
const bare = (line: string) => line.replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "").replace(/\*\*/g, "").trim();

export interface ItemHead { number: string; kind?: BookItemKind; rest: string }

/** "2.1.4 Theorem (name) …", "Theorem 2.1.4 …", or a bare "2.1.4 Name …" at the start of a line. */
export function itemHead(line: string, sectionId: string): ItemHead | null {
	const text = bare(line);
	const numberFirst = /^((?:\d+|[A-Z])\.\d+\.\d+[a-z]?)\.?\s+(.*)$/.exec(text);
	if (numberFirst && numberFirst[1]!.startsWith(`${sectionId}.`)) {
		const kind = kindOfWord(numberFirst[2]!);
		return { number: numberFirst[1]!, ...(kind ? { kind } : {}), rest: numberFirst[2]! };
	}
	// The last part may be a roman numeral ("Exercise 1.2.iv").
	// Appendix numbers may start with a letter ("Theorem E.2.2").
	const wordFirst = /^([A-Za-z]+)\s+((?:\d+|[A-Z])(?:\.\d+)+[a-z]?|(?:\d+|[A-Z])(?:\.\d+)*\.[ivxlc]+)\.?(?:\s+(.*))?$/.exec(text);
	if (wordFirst) {
		const kind = kindOfWord(wordFirst[1]!);
		if (kind && wordFirst[2]!.startsWith(`${sectionId}.`)) return { number: wordFirst[2]!, kind, rest: wordFirst[3] ?? "" };
	}
	return null;
}

const PROOF_START = /^proof\b[.:]?/i;
const PROOF_END = /(q\.\s?e\.\s?d\.?|□|∎|■)\s*$/i;
const EXERCISES = /^exercises\b/i;
const EXERCISE_ITEM = /^(\d{1,3})\.\s+\S/;
const DEFINITION_HINT = /\b(is (said to be|called|defined)|we (say|define|call)|is denoted)\b/i;

/**
 * A page's running head or foot by shape: no lower-case letters, with a page
 * number at one end ("1.1. ABSTRACT AND CONCRETE CATEGORIES 3",
 * "4 1. CATEGORIES, FUNCTORS"). Section-wise heads repeat on too few pages for
 * runningLines to learn them. A leading "2.1" is a section number, not a page.
 */
export function looksLikeRunningHead(line: string): boolean {
	const text = bare(line);
	if (!text || /\p{Ll}/u.test(text) || !/\p{Lu}/u.test(text)) return false;
	return /\s\d{1,4}$/.test(text) || /^\d{1,4}\s/.test(text);
}

/** Lines that repeat across many pages (running heads, footers), with digits ignored. */
export function runningLines(pages: readonly SourcePage[]): Set<string> {
	const counts = new Map<string, number>();
	const norm = (l: string) => bare(l).replace(/\d+/g, "#").replace(/\s+/g, " ").toLowerCase();
	for (const page of pages) {
		const seen = new Set<string>();
		for (const line of page.markdown.split(/\r?\n/)) {
			const n = norm(line);
			if (!n || n.length > 90 || seen.has(n)) continue;
			seen.add(n);
			counts.set(n, (counts.get(n) ?? 0) + 1);
		}
	}
	const threshold = Math.max(3, Math.floor(pages.length / 4));
	const out = new Set<string>();
	for (const [line, n] of counts) if (n >= threshold && !/^#$/.test(line)) out.add(line);
	// A bare page number on its own line is always a footer.
	out.add("#");
	return out;
}

function headingMatches(line: string, entry: TocEntry): boolean {
	const text = bare(line).toLowerCase().replace(/\s+/g, " ");
	const words = entry.title.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter((w) => w.length > 2).slice(0, 2);
	if (!words.length) return false;
	// "2.3 Title", "2.3. Title" or "Section 2.3 Title".
	const hasId = new RegExp(`(^|\\s|section\\s)${entry.id.toLowerCase().replace(/\./g, "\\.")}\\.?(\\s|$)`).test(text);
	return hasId && words.every((w) => text.includes(w));
}

export interface SectionDraft {
	sectionId: string;
	markdown: string;
	counts: Record<string, number>;
	/** Where cutting fell back to whole pages. */
	notes: string[];
}

/**
 * One leaf section from its pages: start at its own heading, stop at the next
 * section's heading, drop running heads, then wrap items. The page markers
 * become `<!-- p. N -->` comments so every block knows its printed page.
 */
export function draftSection(input: { entry: TocEntry; next?: TocEntry; pages: readonly SourcePage[]; running: ReadonlySet<string> }): SectionDraft {
	const { entry, next } = input;
	const notes: string[] = [];
	const lines: Array<{ text: string; printed: number }> = [];
	const shaped = new Set<number>(); // indexes of running heads and feet found by shape
	for (const page of input.pages) {
		const at = lines.length;
		for (const text of page.markdown.split(/\r?\n/)) lines.push({ text, printed: page.printed });
		const filled = lines.slice(at).map((l, k) => ({ l, i: at + k })).filter(({ l }) => l.text.trim());
		for (const { l, i } of [...filled.slice(0, 2), ...filled.slice(-1)]) if (looksLikeRunningHead(l.text)) shaped.add(i);
	}
	const isHeading = (i: number, e: TocEntry) => !shaped.has(i) && headingMatches(lines[i]!.text, e);
	let start = lines.findIndex((_, i) => isHeading(i, entry));
	if (start < 0) { notes.push(`heading of §${entry.id} not found: kept its pages from the top`); start = 0; }
	let end = next ? lines.findIndex((_, i) => i > start && isHeading(i, next)) : -1;
	if (next && end < 0) {
		// Without the next heading, stop at the section's own last page.
		const last = entry.pages?.[1];
		end = last !== undefined ? lines.findIndex((l) => l.printed > last) : -1;
		notes.push(`heading of §${next.id} not found: cut at the end of page ${last ?? "?"}`);
	}
	const norm = (l: string) => bare(l).replace(/\d+/g, "#").replace(/\s+/g, " ").toLowerCase();
	const kept = lines
		.slice(start, end < 0 ? undefined : end)
		.filter((l, k) => k === 0 || (!shaped.has(start + k) && !input.running.has(norm(l.text))));
	return { sectionId: entry.id, ...wrapItems(entry.id, kept), notes };
}

/**
 * Wrap the book's items in fenced blocks. A block opens at an item heading,
 * an exercise number (inside the exercises part) or "Proof", and closes at the
 * next one, at Q.E.D./□, or at a Markdown heading. Text between blocks stays
 * as prose. Kinds come from the heading word; a bare numbered head is a
 * theorem when a proof follows, a definition when it defines, else a remark.
 */
export function wrapItems(sectionId: string, lines: ReadonlyArray<{ text: string; printed: number }>): { markdown: string; counts: Record<string, number> } {
	type Open = { kind: BookItemKind; id: string; number?: string; page: number; body: string[]; of?: string };
	const out: string[] = [];
	const counts: Record<string, number> = {};
	const used = new Set<string>();
	let open: Open | null = null;
	let lastNumbered: Open | null = null;
	let inExercises = false;
	const numbers = new Set<string>();
	let lastPage = -1;
	const uniqueId = (base: string) => { let id = base, k = 2; while (used.has(id)) id = `${base}-${k++}`; used.add(id); return id; };
	const pending: Array<{ open: Open; at: number }> = [];
	const close = () => {
		if (!open) return;
		pending.push({ open, at: out.length });
		out.push("");
		open = null;
	};
	// Bare numbered heads: decide the kind once we know whether a proof follows.
	const settle = () => {
		for (const { open: item, at } of pending) {
			const attrs = [`#${item.id}`, item.number ? `number="${item.number}"` : "", item.of ? `of="${item.of}"` : "", `page=${item.page}`].filter(Boolean).join(" ");
			const body = item.body.join("\n").replace(/^\s+|\s+$/g, "");
			out[at] = `::: ${item.kind} {${attrs}}\n${body || "(empty in the PDF text)"}\n:::`;
			counts[item.kind] = (counts[item.kind] ?? 0) + 1;
		}
		pending.length = 0;
	};
	for (const { text, printed } of lines) {
		if (printed !== lastPage) {
			// An item runs on across a page break: the marker goes inside it.
			const marker = `<!-- p. ${printed} -->`;
			if (open) (open as Open).body.push(marker);
			else out.push(marker);
			lastPage = printed;
		}
		const plain = bare(text);
		if (/^#{1,6}\s/.test(text) && !itemHead(text, sectionId)) {
			close();
			if (EXERCISES.test(plain)) inExercises = true;
			out.push(text);
			continue;
		}
		if (!open && EXERCISES.test(plain)) { inExercises = true; out.push(text); continue; }
		const found = itemHead(text, sectionId);
		// A number already seen starting a line is a reference ("Lemma 4.2.2 shows"), not a head.
		const head = found && !numbers.has(found.number) ? found : null;
		if (head) {
			numbers.add(head.number);
			close();
			const kind = head.kind ?? (DEFINITION_HINT.test(head.rest) ? "definition" : "remark");
			open = { kind, id: uniqueId(`${PREFIX[kind]}:${head.number}`), number: head.number, page: printed, body: [text] };
			lastNumbered = head.kind ? null : open;
			continue;
		}
		if (PROOF_START.test(plain) && !inExercises) {
			const lastNonProof = [...pending].reverse().find((p) => p.open.kind !== "proof")?.open;
			const target: Open | null | undefined = open && open.kind !== "proof" ? open : lastNonProof;
			close();
			// "Proof of Lemma 1.2.3." names its item; it may not be the last one.
			const named = /^proof of ([A-Za-z]+) ((?:\d+|[A-Z])(?:\.\d+)+[a-z]?)/i.exec(plain);
			const namedKind = named ? kindOfWord(named[1]!) : undefined;
			const namedId = named && namedKind ? `${PREFIX[namedKind]}:${named[2]}` : undefined;
			const namedResolved = namedId && used.has(namedId) ? namedId : undefined;
			if (!namedResolved && lastNumbered && target === lastNumbered && lastNumbered.kind !== "definition") {
				// A bare numbered head followed by an unnamed proof is a theorem.
				const old = lastNumbered.id;
				used.delete(old);
				lastNumbered.kind = "theorem";
				lastNumbered.id = uniqueId(`thm:${lastNumbered.number}`);
			}
			const of: string | undefined = namedResolved ?? (target && target.kind !== "example" && target.kind !== "remark" && target.kind !== "proof" ? target.id : undefined);
			if (of) {
				open = { kind: "proof", id: uniqueId(`proof:${of.replace(/^[a-z-]+:/, "")}`), of, page: printed, body: [text] };
				if (PROOF_END.test(plain) && plain.length > 12) close();
				continue;
			}
			out.push(text);
			continue;
		}
		if (inExercises) {
			const ex = EXERCISE_ITEM.exec(plain);
			if (ex) {
				close();
				open = { kind: "exercise", id: uniqueId(`exr:${sectionId}.${ex[1]}`), number: ex[1]!, page: printed, body: [text] };
				continue;
			}
		}
		if (open) {
			open.body.push(text);
			if (open.kind === "proof" && PROOF_END.test(plain)) close();
			continue;
		}
		out.push(text);
	}
	close();
	settle();
	return { markdown: out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n", counts };
}

/** The pages of a leaf section: its printed range plus the next page (sections often start mid-page). */
export function sectionPdfPages(manifest: BookManifest, entry: TocEntry, numPages: number): number[] {
	if (!entry.pages) return [];
	const offset = manifest.pageOffset ?? 0;
	const first = Math.max(1, entry.pages[0] + offset);
	const last = Math.min(numPages, entry.pages[1] + offset + 1);
	return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => first + i);
}

/** Leaf sections with their successor (for cutting). */
export function leavesWithNext(manifest: BookManifest): Array<{ entry: TocEntry; next?: TocEntry }> {
	const leaves = leafSections(manifest.toc);
	return leaves.map((entry, i) => ({ entry, ...(leaves[i + 1] ? { next: leaves[i + 1] } : {}) }));
}

/** `uses` from in-text references to item numbers that exist earlier in the book ("by Theorem 2.1.4", "(see 2.1.4)"). */
export function addUses(sections: Map<string, string>): Map<string, string> {
	const known = new Map<string, string>(); // number → id
	const out = new Map<string, string>();
	for (const [sectionId, markdown] of sections) {
		const lines = markdown.split("\n");
		let current: { index: number; id: string; of?: string; refs: Set<string> } | null = null;
		const flush = () => {
			if (!current || !current.refs.size) return;
			lines[current.index] = lines[current.index]!.replace(/\}$/, ` uses="${[...current.refs].join(", ")}"}`);
		};
		lines.forEach((line, i) => {
			const m = /^::: ([a-z-]+) \{#([^\s}]+)(.*)\}$/.exec(line);
			if (m) {
				flush();
				const of = /of="([^"]+)"/.exec(m[3] ?? "")?.[1];
				current = { index: i, id: m[2]!, ...(of ? { of } : {}), refs: new Set() };
				const number = /number="([^"]+)"/.exec(m[3] ?? "")?.[1];
				if (number && m[1] !== "exercise" && m[1] !== "proof") known.set(number, current.id);
				return;
			}
			if (line === ":::") { flush(); current = null; return; }
			if (!current) return;
			for (const ref of line.matchAll(/\b(\d+\.\d+\.\d+)\b/g)) {
				const id = known.get(ref[1]!);
				if (id && id !== current.id && id !== current.of) current.refs.add(id);
			}
		});
		flush();
		out.set(sectionId, lines.join("\n"));
	}
	return out;
}
