"use client";

/**
 * Book blocks (docs/book-courses-plan.md §7): a ```book fence holding
 * "<bookId>/<itemId>" renders the book's item verbatim, bordered, with its
 * number and page, an "unverified" mark until the learner checked it, and
 * "Page n" to open the PDF page beside the transcription. The text comes
 * from the pack, so the tutor never retypes it.
 */
import { useEffect, useState } from "react";
import { BookOpenIcon, ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { HostDialog } from "@/components/host-dialog";
import { HostMarkdown } from "@/components/host-markdown";
import { BookMathMacros } from "@/components/math-macros";
import { cn } from "@/lib/utils";

export interface BookItemPayload {
	bookId: string;
	bookTitle: string;
	itemId: string;
	kind: string;
	number?: string;
	title?: string;
	page?: number;
	sectionId: string;
	text: string;
	checked: boolean;
	hasPdf: boolean;
	proofs: string[];
}

const ADDRESS = /^(bk_[a-z0-9][a-z0-9_-]*)\/([a-z][a-z-]*:[A-Za-z0-9][A-Za-z0-9._-]*)$/;

/** "bk_x/thm:2.3.4" → its parts, or null. */
export function parseBookAddress(source: string): { bookId: string; itemId: string } | null {
	const m = ADDRESS.exec(source.trim());
	return m ? { bookId: m[1]!, itemId: m[2]! } : null;
}

const cache = new Map<string, Promise<BookItemPayload | null>>();
export function invalidateBookItemCache(bookId: string, itemIds?: readonly string[]): void {
	if (!itemIds) {
		const prefix = `${bookId}/`;
		for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
		return;
	}
	for (const itemId of itemIds) cache.delete(`${bookId}/${itemId}`);
}
function fetchItem(bookId: string, itemId: string): Promise<BookItemPayload | null> {
	const key = `${bookId}/${itemId}`;
	let hit = cache.get(key);
	if (!hit) {
		hit = fetch(`/api/books/${bookId}/items/${encodeURIComponent(itemId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
		cache.set(key, hit);
		void hit.then((v) => { if (!v) cache.delete(key); });
	}
	return hit;
}

function useBookItem(bookId: string, itemId: string) {
	const [state, setState] = useState<{ item: BookItemPayload | null; loading: boolean }>({ item: null, loading: true });
	useEffect(() => {
		let live = true;
		setState({ item: null, loading: true });
		void fetchItem(bookId, itemId).then((item) => { if (live) setState({ item, loading: false }); });
		return () => { live = false; };
	}, [bookId, itemId]);
	return state;
}

const KIND_LABEL: Record<string, string> = { exercise: "Exercise", proof: "Proof", example: "Example", remark: "Remark" };

/** The bold head line: "Theorem 2.3.4 (name)", "Exercise 7", "Proof of Theorem 2.3.4". */
export function itemHeading(item: Pick<BookItemPayload, "kind" | "number" | "title" | "itemId">): string {
	const base = item.number
		? (/^\d/.test(item.number) && KIND_LABEL[item.kind] ? `${KIND_LABEL[item.kind]} ${item.number}` : item.number)
		: item.kind === "proof" ? "Proof" : item.itemId;
	return `${base}${item.title ? ` (${item.title})` : ""}`;
}

/** The fence body as a book block. Unknown or unreadable addresses fall back to the raw text. */
export function BookBlockFence({ source }: { source: string }) {
	const address = parseBookAddress(source);
	if (!address) return <pre className="my-3 rounded-md border px-3 py-2 text-sm text-muted-foreground">{source}</pre>;
	return <BookBlock bookId={address.bookId} itemId={address.itemId} />;
}

export function BookBlock({ bookId, itemId, nested = false }: { bookId: string; itemId: string; nested?: boolean }) {
	const { item, loading } = useBookItem(bookId, itemId);
	const [page, setPage] = useState<number | null>(null);
	const [proofOpen, setProofOpen] = useState(false);
	if (loading) return <div className="my-3 rounded-md border-l-4 border-primary/40 bg-muted/30 px-4 py-3 text-sm text-muted-foreground" data-testid="book-block-loading">{itemId}</div>;
	if (!item) return <div className="my-3 rounded-md border border-dashed px-4 py-3 text-sm text-muted-foreground" data-testid="book-block-missing">Book item <code>{itemId}</code> is not in the installed book {bookId}.</div>;
	return (
		<figure className={cn("my-3 rounded-md border-l-4 border-primary/60 bg-muted/30 px-4 py-3", nested && "my-2 bg-background/60")}
			data-testid="book-block" data-item={item.itemId} data-checked={item.checked}>
			<figcaption className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
				<span className="font-semibold">{itemHeading(item)}</span>
				{item.page !== undefined && (
					item.hasPdf
						? <button type="button" onClick={() => setPage(item.page!)} className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" data-testid="book-block-page" title="Open this page of the book">
							<BookOpenIcon className="size-3" aria-hidden />p. {item.page}
						</button>
						: <span className="text-xs text-muted-foreground">p. {item.page}</span>
				)}
				{!item.checked && <span className="rounded bg-warning/15 px-1.5 text-[11px] text-warning" title="Not yet checked against the PDF: may hold a transcription slip">unverified</span>}
				<span className="ml-auto text-[11px] text-muted-foreground">{item.bookTitle}</span>
			</figcaption>
			<div className="text-[0.95em]"><BookMathMacros bookId={item.bookId}><HostMarkdown text={item.text} /></BookMathMacros></div>
			{item.proofs.length > 0 && !nested && (
				<div className="mt-1">
					<button type="button" onClick={() => setProofOpen(!proofOpen)} className="text-xs text-muted-foreground hover:text-foreground" data-testid="book-block-proof-toggle">
						{proofOpen ? "Hide the book's proof" : "Show the book's proof"}
					</button>
					{proofOpen && item.proofs.map((p) => <BookBlock key={p} bookId={bookId} itemId={p} nested />)}
				</div>
			)}
			{page !== null && <BookPageViewer bookId={bookId} page={page} onPage={setPage} onClose={() => setPage(null)} />}
		</figure>
	);
}

/** A printed page of the book's PDF in a dialog, with previous / next. */
export function BookPageViewer({ bookId, page, onPage, onClose }: { bookId: string; page: number; onPage: (page: number) => void; onClose: () => void }) {
	const [failed, setFailed] = useState<string | null>(null);
	const [erroredPage, setErroredPage] = useState<number | null>(null);
	useEffect(() => { setFailed(null); setErroredPage(null); }, [bookId, page]);
	useEffect(() => {
		if (erroredPage !== page) return;
		let live = true;
		void fetch(`/api/books/${bookId}/pages/${page}`)
			.then((r) => r.json())
			.then((b: { error?: string }) => { if (live) setFailed(b.error ?? "The page could not be rendered."); })
			.catch(() => { if (live) setFailed("The page could not be rendered."); });
		return () => { live = false; };
	}, [bookId, page, erroredPage]);
	return (
		<HostDialog open aria-label={`Page ${page}`} onClose={() => { onClose(); return "closed"; }}
			backdropProps={{ className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm", "data-testid": "book-page-viewer" }}
			frame={<div className="relative flex max-h-[94vh] w-[min(900px,96vw)] flex-col rounded-lg border bg-card shadow-xl" />}>
			<div className="flex items-center gap-2 border-b px-3 py-2 text-sm">
				<button type="button" aria-label="Previous page" disabled={page <= 1} onClick={() => onPage(Math.max(1, page - 1))} className="rounded p-1 hover:bg-accent disabled:opacity-40"><ChevronLeftIcon className="size-4" /></button>
				<span className="tabular-nums">Page {page}</span>
				<button type="button" aria-label="Next page" onClick={() => onPage(page + 1)} className="rounded p-1 hover:bg-accent"><ChevronRightIcon className="size-4" /></button>
				<button type="button" aria-label="Close" onClick={onClose} className="ml-auto rounded p-1 hover:bg-accent"><XIcon className="size-4" /></button>
			</div>
			<div className="min-h-0 flex-1 overflow-auto p-2">
				{failed
					? <p className="p-4 text-sm text-destructive">{failed}</p>
					// eslint-disable-next-line @next/next/no-img-element
					: <img key={page} src={`/api/books/${bookId}/pages/${page}`} alt={`Page ${page} of the book`} className="mx-auto max-w-full"
						onError={() => setErroredPage(page)} />}
			</div>
		</HostDialog>
	);
}

/** The sitting's place in its book, beside the Time pill: "§2.3 · after Theorem 2.3.4". Absent outside book courses. */
export function BookLocationPill({ chatId, revision }: { chatId: string; revision: number }) {
	const [location, setLocation] = useState<{ bookId: string; label: string; detail: string } | null>(null);
	useEffect(() => {
		let live = true;
		fetch(`/api/chats/${chatId}/book`).then((r) => (r.ok ? r.json() : null)).then((b: { location?: typeof location } | null) => { if (live) setLocation(b?.location ?? null); }).catch(() => {});
		return () => { live = false; };
	}, [chatId, revision]);
	if (!location) return null;
	return (
		<span data-testid="book-location" title={location.detail}
			className="lh-no-drag flex shrink-0 items-center gap-1.5 rounded-full border border-border/80 px-2 py-0.5 text-xs font-medium tracking-wide text-muted-foreground">
			<BookOpenIcon className="size-3.5" aria-hidden />{location.label}
		</span>
	);
}
