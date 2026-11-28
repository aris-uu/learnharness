"use client";

/**
 * KaTeX macros for rendered Markdown. A book pack's notation.json defines
 * macros (`\Set`, `\id`, …) that its section text and the tutor's prose
 * use; without them KaTeX shows the source in red. The root layout passes
 * every installed book's macros; a book block or the library narrows to its
 * own book, whose definitions win over another book's.
 */
import { createContext, useContext, useMemo, type ReactNode } from "react";

export type MathMacros = Readonly<Record<string, string>>;

interface MacroScope {
	byBook: Readonly<Record<string, MathMacros>>;
	/** What MessageResponse renders with. */
	active: MathMacros;
}

const EMPTY: MacroScope = { byBook: {}, active: {} };
const MathMacrosContext = createContext<MacroScope>(EMPTY);

/** Every installed book's macros. Where two books define one name, the first listed wins. */
export function InstalledMathMacros({ byBook, children }: { byBook: Record<string, MathMacros>; children: ReactNode }) {
	const value = useMemo<MacroScope>(() => {
		const active: Record<string, string> = {};
		for (const macros of Object.values(byBook)) for (const [name, body] of Object.entries(macros)) if (!(name in active)) active[name] = body;
		return { byBook, active };
	}, [byBook]);
	return <MathMacrosContext.Provider value={value}>{children}</MathMacrosContext.Provider>;
}

/** Inside a book's own text: that book's macros win over the others'. */
export function BookMathMacros({ bookId, children }: { bookId: string; children: ReactNode }) {
	const parent = useContext(MathMacrosContext);
	const value = useMemo<MacroScope>(() => {
		const own = parent.byBook[bookId];
		return own ? { byBook: parent.byBook, active: { ...parent.active, ...own } } : parent;
	}, [parent, bookId]);
	return <MathMacrosContext.Provider value={value}>{children}</MathMacrosContext.Provider>;
}

export function useMathMacros(): MathMacros {
	return useContext(MathMacrosContext).active;
}
