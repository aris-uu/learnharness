/**
 * Book packs from the command line (docs/book-pack-format.md):
 *
 *   npm run book -- validate <pack-dir>          check a pack, exit 1 on errors
 *   npm run book -- import <pack-dir> [--force]  validate, then copy into <data>/books/<id>/
 *   npm run book -- list                         packs in the data folder
 *   npm run book -- from-pdf <book.pdf> <pack-dir> [--only 1.1,2.3] [--force]
 *        write sections/*.md from YOUR PDF by rule (no model): text per TOC
 *        section, numbered items fenced. Needs book.json with pages and
 *        pageOffset. Prints counts only, never the text.
 *
 * --data <dir> picks the data folder. Default: LH_DATA_DIR, else the desktop
 * app's (%APPDATA%/LearnHarness/data, ~/Library/Application Support/LearnHarness/data),
 * else the repo's data/.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import katex from "katex";
import { validateBook, type BookManifest, type BookReport } from "../src/core/book.ts";
import { packPdfPath, readBookDir } from "../src/store/books.ts";
import { addUses, draftSection, leavesWithNext, runningLines, sectionPdfPages, type SourcePage } from "../src/core/book-import.ts";
import { openPdfBytes } from "../src/agent/subagents/pdf-ops.ts";
import { documentToMarkdown } from "../src/agent/subagents/pdf-markdown.ts";

const PLACEHOLDER = "<!-- not transcribed yet -->";

/** from-pdf: the learner's own PDF → section files, rule-based and local. */
async function fromPdf(pdfPath: string, packDir: string, argv: string[]): Promise<number> {
	const read = readBookDir(packDir);
	const manifest = read.manifest as BookManifest | undefined;
	if (!manifest?.toc) { console.log(`${packDir}/book.json is missing or unreadable.`); return 1; }
	const onlyArg = argv[argv.indexOf("--only") + 1];
	const only = argv.includes("--only") && onlyArg ? new Set(onlyArg.split(",").map((x) => x.trim())) : null;
	const force = argv.includes("--force");
	const { doc, task } = await openPdfBytes(new Uint8Array(fs.readFileSync(pdfPath)));
	try {
		const offset = manifest.pageOffset ?? 0;
		const leaves = leavesWithNext(manifest);
		// Running heads are learned from the whole book's text pages.
		const wanted = new Set<number>();
		for (const { entry } of leaves) if (!only || only.has(entry.id)) for (const n of sectionPdfPages(manifest, entry, doc.numPages)) wanted.add(n);
		const converted = await documentToMarkdown(doc, [...wanted].sort((a, b) => a - b));
		const pages = new Map<number, SourcePage>();
		for (const page of converted) if (page.kind === "text") pages.set(page.number, { pdf: page.number, printed: page.number - offset, markdown: page.markdown });
		const imageOnly = converted.filter((p) => p.kind === "image-only").length;
		const running = runningLines([...pages.values()]);
		const drafts = new Map<string, string>();
		const report: string[] = [];
		const packRoot = path.resolve(packDir);
		const safeSectionFile = (rel: string): string => {
			const full = path.resolve(packRoot, rel);
			if (!full.startsWith(packRoot + path.sep)) throw new Error(`Section file "${rel}" escapes pack directory "${packRoot}".`);
			fs.mkdirSync(path.dirname(full), { recursive: true });
			return full;
		};
		fs.mkdirSync(path.join(packDir, "sections"), { recursive: true });
		for (const { entry, next } of leaves) {
			const file = safeSectionFile(entry.file ?? `sections/${entry.id}.md`);
			const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : null;
			const placeholder = existing === null || existing.trim() === PLACEHOLDER;
			if (only && !only.has(entry.id)) { if (existing === null) fs.writeFileSync(file, `${PLACEHOLDER}\n`); continue; }
			if (!placeholder && !force) { report.push(`§${entry.id}: kept (already written; --force replaces it)`); continue; }
			const own = sectionPdfPages(manifest, entry, doc.numPages).map((n) => pages.get(n)).filter((p): p is SourcePage => !!p);
			if (!own.length) { fs.writeFileSync(file, `${PLACEHOLDER}\n`); report.push(`§${entry.id}: no text pages (scanned PDF or no page range): placeholder`); continue; }
			const draft = draftSection({ entry, ...(next ? { next } : {}), pages: own, running });
			drafts.set(entry.id, draft.markdown);
			report.push(`§${entry.id}: ${Object.entries(draft.counts).map(([k, n]) => `${k} ${n}`).join(", ") || "no items found"}${draft.notes.length ? ` · ${draft.notes.join("; ")}` : ""}`);
		}
		for (const [sectionId, markdown] of addUses(drafts)) {
			const entry = leaves.find((l) => l.entry.id === sectionId)!.entry;
			fs.writeFileSync(safeSectionFile(entry.file ?? `sections/${entry.id}.md`), markdown);
		}
		for (const line of report) console.log(line);
		if (imageOnly) console.log(`${imageOnly} page(s) had no text layer (scanned images): those need OCR first.`);
		console.log("Math comes out as the PDF's text glyphs, not LaTeX: fix the formulas you rely on, then validate.");
		return 0;
	} finally {
		await task.destroy().catch(() => {});
	}
}

function dataDir(args: string[]): string {
	const i = args.indexOf("--data");
	if (i >= 0 && args[i + 1]) return path.resolve(args[i + 1]!);
	if (process.env.LH_DATA_DIR) return path.resolve(process.env.LH_DATA_DIR);
	const desktop = process.platform === "win32"
		? path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "LearnHarness", "data")
		: process.platform === "darwin"
			? path.join(os.homedir(), "Library", "Application Support", "LearnHarness", "data")
			: path.join(os.homedir(), ".config", "LearnHarness", "data");
	if (fs.existsSync(desktop)) return desktop;
	return path.resolve(import.meta.dirname, "..", "data");
}

const checkLatex = (tex: string, display: boolean, macros: Record<string, string>): string | null => {
	try {
		katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: "ignore", macros: { ...macros } });
		return null;
	} catch (error) {
		return error instanceof Error ? error.message.replace(/^KaTeX parse error:\s*/, "").slice(0, 120) : String(error);
	}
};

function validate(dir: string): { report: BookReport; read: ReturnType<typeof readBookDir> } {
	const read = readBookDir(dir);
	const report = validateBook({ manifest: read.manifest, notation: read.notation, sections: read.sections, files: read.files, solutionFiles: read.solutionFiles }, { checkLatex });
	report.errors.unshift(...read.problems);
	return { report, read };
}

function printReport(dir: string, report: BookReport): void {
	const { stats } = report;
	console.log(`${dir}`);
	console.log(`  ${stats.transcribed}/${stats.sections} sections transcribed, ${stats.items} items (${Object.entries(stats.byKind).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}), ${stats.latexSpans} LaTeX spans${stats.solutions !== undefined ? `, ${stats.solutions} solutions` : ""}`);
	for (const e of report.errors) console.log(`  error: ${e}`);
	for (const w of report.warnings) console.log(`  warning: ${w}`);
	console.log(report.errors.length ? `  ${report.errors.length} error(s), ${report.warnings.length} warning(s)` : `  ok (${report.warnings.length} warning(s))`);
}

function copyDir(from: string, to: string): void {
	fs.mkdirSync(to, { recursive: true });
	for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
		const src = path.join(from, entry.name), dst = path.join(to, entry.name);
		if (entry.isDirectory()) copyDir(src, dst);
		else if (entry.isFile()) fs.copyFileSync(src, dst);
	}
}

async function main(argv: string[]): Promise<number> {
	const [command, target] = argv;
	if (command === "from-pdf" && target && argv[2]) return fromPdf(path.resolve(target), path.resolve(argv[2]), argv);
	if (command === "validate" && target) {
		const { report } = validate(path.resolve(target));
		printReport(target, report);
		return report.errors.length ? 1 : 0;
	}
	if (command === "import" && target) {
		const source = path.resolve(target);
		const { report, read } = validate(source);
		printReport(target, report);
		if (report.errors.length) { console.log("Not imported: fix the errors first."); return 1; }
		const id = (read.manifest as BookManifest).id;
		const dest = path.join(dataDir(argv), "books", id);
		if (fs.existsSync(dest) && !argv.includes("--force")) { console.log(`${dest} exists; pass --force to replace it (its review.json marks are kept).`); return 1; }
		// Checked marks: the pack's and the installed copy's (made in the app's library), together.
		const checked = new Set([...read.checked, ...(fs.existsSync(dest) ? readBookDir(dest).checked : [])]);
		const staging = `${dest}.importing`;
		fs.rmSync(staging, { recursive: true, force: true });
		copyDir(source, staging);
		if (checked.size) fs.writeFileSync(path.join(staging, "review.json"), JSON.stringify({ checked: [...checked].sort() }, null, 2) + "\n");
		// A relative pdf path pointing outside the source pack names a file beside it: make it absolute for the installed copy.
		let finalManifest = read.manifest as BookManifest;
		if (finalManifest.pdf && !path.isAbsolute(finalManifest.pdf)) {
			const resolvedPdf = path.resolve(source, finalManifest.pdf);
			if (!resolvedPdf.startsWith(source + path.sep)) {
				finalManifest = { ...finalManifest, pdf: resolvedPdf };
				fs.writeFileSync(path.join(staging, "book.json"), JSON.stringify(finalManifest, null, 2) + "\n");
			}
		}
		if (!packPdfPath(staging, finalManifest)) console.log("  note: no PDF found (book.json \"pdf\" or source.pdf): the page view and book_page are off for this book.");
		fs.rmSync(dest, { recursive: true, force: true });
		fs.renameSync(staging, dest);
		console.log(`Imported ${id} → ${dest}`);
		return 0;
	}
	if (command === "list") {
		const root = path.join(dataDir(argv), "books");
		const names = fs.existsSync(root) ? fs.readdirSync(root).filter((n) => n.startsWith("bk_")) : [];
		if (!names.length) console.log(`No packs in ${root}.`);
		for (const name of names) {
			const { report, read } = validate(path.join(root, name));
			const m = read.manifest as Partial<BookManifest> | undefined;
			console.log(`${name}  ${m?.title ?? "?"}  ${report.stats.sections} sections, ${report.stats.items} items${report.errors.length ? `, ${report.errors.length} errors` : ""}`);
		}
		return 0;
	}
	console.log("usage: npm run book -- validate <pack-dir> | import <pack-dir> [--force] [--data <dir>] | list [--data <dir>] | from-pdf <book.pdf> <pack-dir> [--only 1.1,2.3] [--force]");
	return 2;
}

process.exitCode = await main(process.argv.slice(2));
