"use client";
/**
 * START REVIEW (retention mode, phase 2 — 2026-11-18): the Memory page's
 * button and the sidebar badge. A review starts from the new-session
 * screen (/chat/new?mode=review), like teaching and practice; any number
 * of review sessions a day.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import { BrainIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { writeDraftConsolidate } from "@/components/math-mode";

export { REVIEW_OPENING_PROMPT } from "@/components/review-prompt";
export const NEW_REVIEW_HREF = "/chat/new?mode=review";

export function StartReviewButton({ due, consolidate, mature, className }: { due: number; consolidate?: number; mature?: number; className?: string }) {
	const preferConsolidate = typeof consolidate === "number" && typeof mature === "number" && consolidate > 0 && mature === 0;
	const label = due === 0
		? "Nothing due — review anyway"
		: preferConsolidate
			? `Start consolidation (${consolidate} due)`
			: `Start review (${due} due)`;
	return (
		<Link
			href={NEW_REVIEW_HREF}
			data-testid="start-review"
			onClick={() => writeDraftConsolidate(preferConsolidate)}
			className={cn("inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm transition-colors hover:bg-accent", due === 0 && "opacity-60", className)}
		>
			<BrainIcon className="size-4" />
			{label}
		</Link>
	);
}

/**
 * R5: the new-session screen's due line, "Review (N) · Consolidate (M) · Teach next (K)".
 * Each opens its mode or the Teach-next tab. Renders nothing when all counts are 0.
 */
export function DueEntry({ className }: { className?: string }) {
	const { split } = useMemoryDueSplit();
	if (!split || split.mature + split.learning + split.teachNext === 0) return null;
	const link = "underline-offset-2 hover:text-foreground hover:underline";
	return (
		<p data-testid="due-entry" className={cn("pointer-events-auto text-center text-xs text-muted-foreground", className)}>
			Due now:{" "}
			<Link href={NEW_REVIEW_HREF} className={link} onClick={() => writeDraftConsolidate(false)} data-testid="due-entry-review">Review ({split.mature})</Link>
			{" · "}
			<Link href={NEW_REVIEW_HREF} className={link} onClick={() => writeDraftConsolidate(true)} data-testid="due-entry-consolidate">Consolidate ({split.learning})</Link>
			{split.teachNext > 0 && (
				<>
					{" · "}
					<Link href="/memory?show=gaps" className={link} data-testid="due-entry-teach-next">Teach next ({split.teachNext})</Link>
				</>
			)}
		</p>
	);
}

/** The sidebar's due count, refreshed on mount and every few minutes. */
export function useMemoryDue(): number | null {
	return useMemoryDueSplit().due;
}

/** The due count split by stage: mature items go to review, the rest to consolidation, plus open teach-next gaps. */
export function useMemoryDueSplit(): { due: number | null; split: { mature: number; learning: number; teachNext: number } | null } {
	const [due, setDue] = useState<number | null>(null);
	const [split, setSplit] = useState<{ mature: number; learning: number; teachNext: number } | null>(null);
	useEffect(() => {
		let live = true;
		const load = () => fetch("/api/memory")
			.then((res) => (res.ok ? res.json() : null))
			.then((body: { due?: unknown; mature?: unknown; learning?: unknown; teachNext?: unknown } | null) => {
				if (live && typeof body?.due === "number") {
					setDue(body.due);
					if (typeof body.mature === "number" && typeof body.learning === "number") {
						setSplit({ mature: body.mature, learning: body.learning, teachNext: typeof body.teachNext === "number" ? body.teachNext : 0 });
					}
				}
			})
			.catch(() => {});
		load();
		const timer = setInterval(load, 5 * 60_000);
		return () => { live = false; clearInterval(timer); };
	}, []);
	return { due, split };
}
