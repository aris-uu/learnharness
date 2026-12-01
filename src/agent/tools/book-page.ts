/**
 * One page of a book's PDF as a PNG (docs/book-courses-plan.md §7, the page
 * view): for `book_page` (the tutor looks at the real page) and the app's
 * page route (the learner does). Pages are printed page numbers; the pack's
 * pageOffset maps them to PDF pages.
 */
import * as fs from "node:fs";
import { getHeadless } from "../subagents/headless.ts";
import { pdfPageOf, type BookPack } from "../../core/book.ts";

/** About this long side, like the PDF figures. */
const PAGE_LONG_SIDE = 1600;
const PAGE_CACHE_MAX_ENTRIES = 24;
const pageCache = new Map<string, Buffer>();

export type BookPageResult = { ok: true; png: Buffer; pdfPage: number } | { ok: false; error: string };

function pageCacheKey(pdfPath: string, pdfPage: number, longSide: number): string | null {
	try {
		const s = fs.statSync(pdfPath);
		return `${pdfPath}:${s.mtimeMs}:${s.size}:${pdfPage}:${longSide}`;
	} catch {
		return null;
	}
}

export async function renderBookPage(pack: BookPack, printedPage: number, opts: { longSide?: number } = {}): Promise<BookPageResult> {
	if (!pack.pdfPath) return { ok: false, error: `The book ${pack.manifest.id} has no PDF: set "pdf" in its book.json (or put source.pdf in the pack) and re-import.` };
	if (!Number.isInteger(printedPage)) return { ok: false, error: "page must be a whole printed page number." };
	const pdfPage = pdfPageOf(pack.manifest, printedPage);
	if (pdfPage < 1) return { ok: false, error: `Printed page ${printedPage} is before the PDF's first page.` };
	const longSide = opts.longSide ?? PAGE_LONG_SIDE;
	const cacheKey = pageCacheKey(pack.pdfPath, pdfPage, longSide);
	if (cacheKey) {
		const hit = pageCache.get(cacheKey);
		if (hit) {
			// Refresh LRU position.
			pageCache.delete(cacheKey);
			pageCache.set(cacheKey, hit);
			return { ok: true, png: hit, pdfPage };
		}
	}
	const headless = getHeadless();
	try {
		const [page] = await headless.renderPdfPages(pack.pdfPath, [pdfPage], { dpi: 200, fitLongSide: longSide });
		if (!page) return { ok: false, error: `The PDF has no page ${pdfPage} (printed ${printedPage}).` };
		if (cacheKey) {
			pageCache.set(cacheKey, page.png);
			while (pageCache.size > PAGE_CACHE_MAX_ENTRIES) {
				const oldest = pageCache.keys().next().value;
				if (oldest !== undefined) pageCache.delete(oldest);
				else break;
			}
		}
		return { ok: true, png: page.png, pdfPage };
	} catch (error) {
		return { ok: false, error: `Could not render page ${printedPage}: ${error instanceof Error ? error.message : String(error)}` };
	}
}
