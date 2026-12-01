/**
 * BookStore — the fs adapter for book packs (docs/book-courses-plan.md §2):
 * data/books/<bookId>/{book.json, notation.json, sections/*.md, solutions/*.md, review.json}.
 * Packs are written by the import CLI (scripts/book.ts); the app writes only
 * review.json (the learner's "checked against the PDF" marks).
 * A pack is re-read only when one of its files changed (mtime signature).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { BOOK_ID_PATTERN, leafSections, manifestProblems, notationProblems, parseSolutions, type BookManifest, type BookNotation, type BookPack, type BookStore } from "../core/book.ts";

export interface BookDirContents {
	manifest: unknown;
	notation: unknown;
	sections: Map<string, string>;
	/** Section files present, relative to the pack ("sections/2.3.md"). */
	files: string[];
	checked: Set<string>;
	/** solutions/*.md, by path relative to the pack. */
	solutionFiles: Map<string, string>;
	problems: string[];
}

const readJson = (file: string): { value?: unknown; problem?: string } => {
	try { return { value: JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8")) }; }
	catch (error) { return { problem: `${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}` }; }
};

/** Read a pack folder as it is, for validation or loading. Never throws. */
export function readBookDir(dir: string): BookDirContents {
	const problems: string[] = [];
	const manifest = readJson(path.join(dir, "book.json"));
	if (manifest.problem) problems.push(manifest.problem);
	const notationFile = path.join(dir, "notation.json");
	const notation = fs.existsSync(notationFile) ? readJson(notationFile) : { value: { conventions: [], symbols: [] } };
	if (notation.problem) problems.push(notation.problem);
	const sections = new Map<string, string>();
	const m = manifest.value as Partial<BookManifest> | undefined;
	if (m && Array.isArray(m.toc) && manifestProblems(m).length === 0) {
		for (const leaf of leafSections(m.toc)) {
			if (!leaf.file) continue;
			const file = path.resolve(dir, leaf.file);
			if (!file.startsWith(path.resolve(dir) + path.sep)) { problems.push(`toc "${leaf.id}": file ${leaf.file} is outside the pack.`); continue; }
			try { sections.set(leaf.id, fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8")); } catch { /* reported as missing by validateBook */ }
		}
	}
	let files: string[] = [];
	try { files = fs.readdirSync(/* turbopackIgnore: true */ path.join(dir, "sections")).filter((f) => f.endsWith(".md")).map((f) => `sections/${f}`); } catch { /* none */ }
	const review = readJson(path.join(dir, "review.json"));
	const checkedList = (review.value as { checked?: unknown } | undefined)?.checked;
	const checked = new Set(Array.isArray(checkedList) ? checkedList.filter((x): x is string => typeof x === "string") : []);
	const solutionFiles = new Map<string, string>();
	try {
		for (const f of fs.readdirSync(/* turbopackIgnore: true */ path.join(dir, "solutions")).filter((f) => f.endsWith(".md")).sort()) {
			solutionFiles.set(`solutions/${f}`, fs.readFileSync(/* turbopackIgnore: true */ path.join(dir, "solutions", f), "utf-8"));
		}
	} catch { /* none */ }
	return { manifest: manifest.value, notation: notation.value, sections, files, checked, solutionFiles, problems };
}

/** The pack's PDF: book.json "pdf" (absolute, or relative to the pack), else source.pdf in the pack. */
export function packPdfPath(dir: string, manifest: Pick<BookManifest, "pdf">): string | undefined {
	const named = manifest.pdf ? path.resolve(dir, manifest.pdf) : path.join(dir, "source.pdf");
	return fs.existsSync(/* turbopackIgnore: true */ named) ? named : undefined;
}

function signature(dir: string): string {
	const parts: string[] = [];
	const stat = (file: string) => { try { const s = fs.statSync(/* turbopackIgnore: true */ file); parts.push(`${file}:${s.mtimeMs}:${s.size}`); } catch { parts.push(`${file}:-`); } };
	const walk = (folder: string) => {
		let entries: fs.Dirent[];
		try { entries = fs.readdirSync(/* turbopackIgnore: true */ folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
		catch { return; }
		for (const entry of entries) {
			const full = path.join(folder, entry.name);
			if (entry.isDirectory()) walk(full);
			else stat(full);
		}
	};
	for (const name of ["book.json", "notation.json", "review.json", "source.pdf"]) stat(path.join(dir, name));
	const manifest = readJson(path.join(dir, "book.json")).value as Partial<BookManifest> | undefined;
	if (typeof manifest?.pdf === "string" && manifest.pdf.trim()) stat(path.resolve(dir, manifest.pdf));
	for (const sub of ["sections", "solutions"]) walk(path.join(dir, sub));
	return parts.join("|");
}

export function createBookStore(root: string): BookStore & { dir(id: string): string; setChecked(id: string, itemIds: readonly string[], checked: boolean): void } {
	const cache = new Map<string, { signature: string; pack: BookPack | null }>();
	const dir = (id: string) => {
		if (!BOOK_ID_PATTERN.test(id)) throw new Error(`Invalid book id: ${id}`);
		return path.join(/* turbopackIgnore: true */ root, id);
	};
	const get = (id: string): BookPack | null => {
		if (!BOOK_ID_PATTERN.test(id)) return null;
		const at = dir(id);
		if (!fs.existsSync(at)) return null;
		const sig = signature(at);
		const hit = cache.get(id);
		if (hit && hit.signature === sig) return hit.pack;
		const read = readBookDir(at);
		const ok = read.problems.length === 0 && manifestProblems(read.manifest).length === 0 && notationProblems(read.notation).length === 0 && (read.manifest as BookManifest).id === id;
		const solutions = new Map<string, string>();
		for (const [file, md] of read.solutionFiles) for (const [of, text] of parseSolutions(file, md).solutions) solutions.set(of, text);
		const pdfPath = ok ? packPdfPath(at, read.manifest as BookManifest) : undefined;
		const pack: BookPack | null = ok
			? { manifest: read.manifest as BookManifest, notation: read.notation as BookNotation, sections: read.sections, checked: read.checked, ...(solutions.size ? { solutions } : {}), ...(pdfPath ? { pdfPath } : {}) }
			: null;
		if (!ok) console.error(`[books] ${id} is not a readable pack: ${[...read.problems, ...manifestProblems(read.manifest), ...notationProblems(read.notation)].join("; ") || "id mismatch"}`);
		cache.set(id, { signature: sig, pack });
		return pack;
	};
	return {
		dir,
		get,
		setChecked(id, itemIds, checked) {
			const at = dir(id);
			if (!fs.existsSync(at)) throw new Error(`No installed book "${id}".`);
			const current = readBookDir(at).checked;
			for (const item of itemIds) {
				if (checked) current.add(item);
				else current.delete(item);
			}
			const file = path.join(at, "review.json");
			writeFileAtomicSync(file, JSON.stringify({ checked: [...current].sort() }, null, 2) + "\n", { allowInPlaceFallback: true });
			cache.delete(id);
		},
		list() {
			let names: string[];
			try { names = fs.readdirSync(/* turbopackIgnore: true */ root); } catch { return []; }
			return names.filter((n) => BOOK_ID_PATTERN.test(n)).sort().flatMap((n) => {
				const pack = get(n);
				return pack ? [{ id: n, title: pack.manifest.title, authors: pack.manifest.authors, sections: pack.sections.size }] : [];
			});
		},
	};
}

export const BOOKS_DIR = path.join(/* turbopackIgnore: true */ PATHS.data, "books");
export const bookStore = createBookStore(BOOKS_DIR);
