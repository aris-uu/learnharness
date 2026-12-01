"use client";

/**
 * The book library (docs/book-courses-plan.md §3.3, §7): the installed packs,
 * each book's validator report, and the review of its transcription against
 * the PDF: every item of a section next to the page it starts on, with a
 * "checked" mark per item (review.json). Packs are imported with the CLI.
 */
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import Link from "next/link";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import { HostMarkdown } from "@/components/host-markdown";
import { BookMathMacros } from "@/components/math-macros";
import { BookPageViewer, invalidateBookItemCache, itemHeading, type BookItemPayload } from "@/components/book-block";
import { cn } from "@/lib/utils";

interface BookSummary { id: string; title: string; authors: string[]; sections: number }
interface LibraryView {
	id: string;
	title: string;
	authors: string[];
	edition?: string;
	hasPdf: boolean;
	pageOffset: number;
	report: { errors: string[]; warnings: string[]; stats: { sections: number; transcribed: number; items: number; byKind: Record<string, number>; latexSpans: number; solutions?: number } };
	checked: number;
	sections: Array<{ id: string; number?: string; title: string; pages?: [number, number]; transcribed: boolean; items: BookItemPayload[] }>;
}

const REVIEW_KINDS = new Set(["definition", "axiom", "theorem", "lemma", "proposition", "corollary", "technique", "algorithm"]);

export function BookLibrary({ books, initial }: { books: BookSummary[]; initial?: string }) {
	const [bookId, setBookId] = useState(initial ?? books[0]?.id ?? "");
	const [view, setView] = useState<LibraryView | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		if (!bookId) return;
		let live = true;
		setError(null);
		setView(null);
		fetch(`/api/books/${bookId}`).then((r) => r.json()).then((v: LibraryView & { error?: string }) => {
			if (!live) return;
			if (v.error) setError(v.error); else setView(v);
		}).catch(() => { if (live) setError("Could not load the book."); });
		return () => { live = false; };
	}, [bookId]);
	if (!books.length) {
		return (
			<div className="mx-auto max-w-3xl px-6 py-8">
				<h1 className="text-lg font-semibold">Books</h1>
				<p className="mt-3 text-sm text-muted-foreground">No books installed. Make a book pack (docs/book-pack-format.md), then run <code>npm run book -- import &lt;pack-dir&gt;</code>.</p>
			</div>
		);
	}
	return (
		<div className="mx-auto max-w-6xl px-6 py-8" data-testid="book-library">
			<div className="flex items-baseline gap-3">
				<h1 className="text-lg font-semibold">Books</h1>
				<Link href="/course" className="text-xs text-muted-foreground hover:text-foreground">Courses</Link>
			</div>
			<div className="mt-3 flex flex-wrap gap-2">
				{books.map((b) => (
					<button key={b.id} type="button" onClick={() => setBookId(b.id)}
						className={cn("rounded-md border px-3 py-1.5 text-left text-sm", b.id === bookId ? "border-primary" : "hover:bg-accent")}>
						<span className="font-medium">{b.title}</span>
						<span className="ml-2 text-xs text-muted-foreground">{b.authors.join(", ")}</span>
					</button>
				))}
			</div>
			{error && <p className="mt-4 text-sm text-destructive">{error}</p>}
			{view && <BookReview key={view.id} view={view} onChange={setView} />}
		</div>
	);
}

function BookReview({ view, onChange }: { view: LibraryView; onChange: Dispatch<SetStateAction<LibraryView | null>> }) {
	const { stats } = view.report;
	const [open, setOpen] = useState<string | null>(null);
	const [showWarnings, setShowWarnings] = useState(false);
	const reviewable = view.sections.flatMap((s) => s.items.filter((i) => REVIEW_KINDS.has(i.kind)));
	const checkedReviewable = reviewable.filter((i) => i.checked).length;
	const mark = async (itemIds: string[], checked: boolean) => {
		const res = await fetch(`/api/books/${view.id}/review`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ itemIds, checked }) });
		if (!res.ok) return;
		invalidateBookItemCache(view.id, itemIds);
		const ids = new Set(itemIds);
		onChange((prev) => prev && prev.id === view.id ? {
			...prev,
			sections: prev.sections.map((s) => ({ ...s, items: s.items.map((i) => (ids.has(i.itemId) ? { ...i, checked } : i)) })),
		} : prev);
	};
	return (
		<section className="mt-6">
			<h2 className="text-base font-semibold">{view.title}{view.edition ? ` (${view.edition} ed.)` : ""}</h2>
			<p className="mt-1 text-sm text-muted-foreground">
				{stats.transcribed}/{stats.sections} sections transcribed · {stats.items} items · {checkedReviewable}/{reviewable.length} definitions and results checked against the PDF
				{stats.solutions !== undefined ? ` · ${stats.solutions} solutions` : ""}
				{view.hasPdf ? "" : " · no PDF (set \"pdf\" in book.json to review against pages)"}
			</p>
			{view.report.errors.length > 0 && (
				<ul className="mt-2 list-disc pl-5 text-sm text-destructive">{view.report.errors.slice(0, 20).map((e) => <li key={e}>{e}</li>)}</ul>
			)}
			{view.report.warnings.length > 0 && (
				<div className="mt-2 text-sm">
					<button type="button" onClick={() => setShowWarnings(!showWarnings)} className="text-muted-foreground hover:text-foreground">
						{showWarnings ? "Hide" : "Show"} {view.report.warnings.length} validator warning(s)
					</button>
					{showWarnings && <ul className="mt-1 max-h-60 list-disc overflow-y-auto pl-5 text-xs text-muted-foreground">{view.report.warnings.map((w, i) => <li key={i} className="whitespace-pre-wrap">{w}</li>)}</ul>}
				</div>
			)}
			<div className="mt-4 divide-y rounded-lg border">
				{view.sections.map((section) => {
					const items = section.items.filter((i) => REVIEW_KINDS.has(i.kind));
					const done = items.filter((i) => i.checked).length;
					const isOpen = open === section.id;
					return (
						<div key={section.id}>
							<button type="button" onClick={() => setOpen(isOpen ? null : section.id)} data-testid={`library-section-${section.id}`}
								className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent/50">
								<ChevronRightIcon className={cn("size-3.5 transition-transform", isOpen && "rotate-90")} aria-hidden />
								<span className="font-medium">{section.number ?? section.id} {section.title}</span>
								{section.pages && <span className="text-xs text-muted-foreground">pp. {section.pages[0]}–{section.pages[1]}</span>}
								<span className={cn("ml-auto text-xs tabular-nums", done === items.length && items.length ? "text-primary" : "text-muted-foreground")}>
									{section.transcribed ? `${done}/${items.length} checked` : "not transcribed"}
								</span>
							</button>
							{isOpen && <SectionReview view={view} section={section} onMark={mark} />}
						</div>
					);
				})}
			</div>
		</section>
	);
}

/** One section: its items on the left, the page of the selected item on the right. */
function SectionReview({ view, section, onMark }: { view: LibraryView; section: LibraryView["sections"][number]; onMark: (ids: string[], checked: boolean) => Promise<void> }) {
	const [all, setAll] = useState(false);
	const items = useMemo(() => section.items.filter((i) => all || REVIEW_KINDS.has(i.kind)), [section.items, all]);
	const [selected, setSelected] = useState<string | null>(items[0]?.itemId ?? null);
	const current = items.find((i) => i.itemId === selected);
	const [page, setPage] = useState<number | null>(current?.page ?? section.pages?.[0] ?? null);
	const [zoom, setZoom] = useState<number | null>(null);
	useEffect(() => { if (current?.page !== undefined) setPage(current.page); }, [current?.page]);
	const unchecked = items.filter((i) => !i.checked && REVIEW_KINDS.has(i.kind)).map((i) => i.itemId);
	if (!section.transcribed) return <p className="px-9 pb-3 text-sm text-muted-foreground">This section has no file in the pack yet.</p>;
	return (
		<div className="grid grid-cols-1 gap-4 px-3 pb-4 lg:grid-cols-2">
			<div className="min-w-0 space-y-2">
				<div className="flex items-center gap-3 text-xs">
					<label className="flex items-center gap-1 text-muted-foreground"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> examples, remarks, exercises and proofs too</label>
					{unchecked.length > 0 && <button type="button" onClick={() => void onMark(unchecked, true)} className="ml-auto rounded border px-2 py-0.5 hover:bg-accent">Mark all {unchecked.length} checked</button>}
				</div>
				{items.map((item) => (
					<div key={item.itemId} onClick={() => setSelected(item.itemId)}
						className={cn("cursor-pointer rounded-md border px-3 py-2", item.itemId === selected ? "border-primary" : "hover:bg-accent/30")}>
						<div className="flex items-center gap-2 text-sm">
							<span className="font-semibold">{itemHeading(item)}</span>
							<code className="text-[11px] text-muted-foreground">{item.itemId}</code>
							{item.page !== undefined && <span className="text-xs text-muted-foreground">p. {item.page}</span>}
							<button type="button" onClick={(e) => { e.stopPropagation(); void onMark([item.itemId], !item.checked); }}
								data-testid={`library-check-${item.itemId}`} aria-pressed={item.checked}
								className={cn("ml-auto flex items-center gap-1 rounded border px-2 py-0.5 text-xs", item.checked ? "border-primary text-primary" : "text-muted-foreground hover:text-foreground")}>
								{item.checked && <CheckIcon className="size-3" aria-hidden />}{item.checked ? "Checked" : "Mark checked"}
							</button>
						</div>
						<div className="mt-1 text-sm"><BookMathMacros bookId={view.id}><HostMarkdown text={item.text} /></BookMathMacros></div>
					</div>
				))}
			</div>
			<div className="min-w-0">
				{view.hasPdf && page !== null ? (
					<div className="sticky top-4 rounded-md border bg-card">
						<div className="flex items-center gap-2 border-b px-3 py-1.5 text-xs">
							<button type="button" onClick={() => setPage(page - 1)} className="rounded px-1 hover:bg-accent">←</button>
							<span className="tabular-nums">Page {page}</span>
							<button type="button" onClick={() => setPage(page + 1)} className="rounded px-1 hover:bg-accent">→</button>
							<button type="button" onClick={() => setZoom(page)} className="ml-auto text-muted-foreground hover:text-foreground">Enlarge</button>
						</div>
						{/* eslint-disable-next-line @next/next/no-img-element */}
						<img key={page} src={`/api/books/${view.id}/pages/${page}`} alt={`Page ${page}`} className="max-h-[80vh] w-full object-contain" />
					</div>
				) : <p className="text-sm text-muted-foreground">{view.hasPdf ? "Pick an item to see its page." : "No PDF for this book."}</p>}
			</div>
			{zoom !== null && <BookPageViewer bookId={view.id} page={zoom} onPage={setZoom} onClose={() => setZoom(null)} />}
		</div>
	);
}
