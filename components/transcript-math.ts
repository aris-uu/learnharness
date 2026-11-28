import { createMathPlugin } from "@streamdown/math";
import type { Element, Root } from "hast";
import type { Plugin, Transformer } from "unified";

const math = createMathPlugin({ singleDollarTextMath: true });
type KatexOptions = { output?: "html"; errorColor?: string; macros?: Record<string, string> };
type File = Parameters<Transformer<Root>>[1];
type RenderKatex = (this: ThisParameterType<Plugin>, options: KatexOptions) => (tree: Root, file: File) => void;
// @streamdown/math supplies a [rehype-katex, options] tuple. Keep its
// parsing, error recovery and defaults, changing only the output format.
const [renderKatex, options] = math.rehypePlugin as [RenderKatex, KatexOptions];

function hasClass(node: Element, name: string): boolean {
	const classes = node.properties.className;
	return Array.isArray(classes) && classes.includes(name);
}

/** `macros`: a book's notation.json definitions, passed as the plugin's options:
 * Streamdown caches processors by plugin name plus serialized options, so a
 * macro set held in a closure would share another set's processor. KaTeX's
 * \def and \gdef write into the object it is given: each render gets a copy. */
const htmlWithSource: Plugin<[{ macros?: Readonly<Record<string, string>> }?], Root> = function (settings) {
	const plugin = this;
	return (tree, file) => {
		const render = renderKatex.call(plugin, { ...options, output: "html", ...(settings?.macros ? { macros: { ...settings.macros } } : {}) });
		const sources: { parent: Root | Element; index: number; tex: string }[] = [];
		const collect = (parent: Root | Element) => {
			parent.children.forEach((node, index) => {
				if (node.type !== "element") return;
				// Display math is <pre><code class=language-math>; rehype-katex
				// swaps the whole <pre>. Inline math replaces just its own node.
				const token = node.tagName === "pre"
					? node.children.find((child): child is Element => child.type === "element" && child.tagName === "code" && hasClass(child, "language-math"))
					: node;
				if (token && (hasClass(token, "language-math") || hasClass(token, "math-inline") || hasClass(token, "math-display"))) {
					const tex = token.children.map((child) => child.type === "text" ? child.value : "").join("");
					sources.push({ parent, index, tex });
				} else collect(node);
			});
		};
		collect(tree);
		// rehype-katex replaces each token with a single span in place. Reuse
		// that span rather than keeping a second tree just to recover the TeX.
		render(tree, file);
		for (const { parent, index, tex } of sources) {
			const result = parent.children[index];
			if (result?.type !== "element") continue;
			const formula = hasClass(result, "katex-display")
				? result.children.find((child): child is Element => child.type === "element" && hasClass(child, "katex"))
				: result;
			if (formula && hasClass(formula, "katex")) formula.properties.dataTex = tex;
		}
	};
};

export const transcriptMath = { ...math, rehypePlugin: htmlWithSource };

// One config per macro set, so Streamdown's memoized plugin identity holds.
const withMacros = new Map<string, typeof transcriptMath>();
/** The math plugin with these KaTeX macros (the plain plugin when there are none). */
export function transcriptMathWith(macros: Readonly<Record<string, string>>): typeof transcriptMath {
	const sorted = Object.fromEntries(Object.entries(macros).sort(([a], [b]) => (a < b ? -1 : 1)));
	const key = JSON.stringify(sorted);
	if (key === "{}") return transcriptMath;
	let plugin = withMacros.get(key);
	if (!plugin) withMacros.set(key, (plugin = { ...math, rehypePlugin: [htmlWithSource, { macros: sorted }] } as unknown as typeof transcriptMath));
	return plugin;
}
