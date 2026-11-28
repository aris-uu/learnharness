/**
 * Book macros (components/math-macros.tsx): a book pack's notation.json
 * macros reach KaTeX in chat, in book blocks and in the library, and a
 * book's own definitions win inside its text.
 *
 * Static HTML via react-dom/server; tsx's classic JSX transform needs a
 * global React (same shim as render-markdown.test.tsx).
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageResponse } from "../components/ai-elements/message.tsx";
import { BookMathMacros, InstalledMathMacros } from "../components/math-macros.tsx";

const md = "The category $\\Set$ and $\\id_X$.";
const renderIn = (byBook: Record<string, Record<string, string>>, bookId?: string) =>
	renderToStaticMarkup(
		<InstalledMathMacros byBook={byBook}>
			{bookId
				? <BookMathMacros bookId={bookId}><MessageResponse mode="static">{md}</MessageResponse></BookMathMacros>
				: <MessageResponse mode="static">{md}</MessageResponse>}
		</InstalledMathMacros>,
	);

describe("book math macros", () => {
	it("without macros, \\Set is a KaTeX error", () => {
		assert.match(renderIn({}), /katex-error|color:#cc0000/i);
	});

	it("an installed book's macros render in any message", () => {
		const html = renderIn({ bk_a: { "\\Set": "\\mathsf{Set}", "\\id": "\\operatorname{id}" } });
		assert.doesNotMatch(html, /katex-error|color:#cc0000/i);
		assert.match(html, /mathsf/);
		// The TeX source stays on the formula for copying.
		assert.match(html, /data-tex="\\Set"/);
	});

	it("inside a book's own text its definitions win over another book's", () => {
		const byBook = { bk_a: { "\\Set": "\\mathbf{Set}" }, bk_b: { "\\Set": "\\mathsf{Set}", "\\id": "1" } };
		assert.match(renderIn(byBook), /mathbf/);
		const own = renderIn(byBook, "bk_b");
		assert.match(own, /mathsf/);
		assert.doesNotMatch(own, /mathbf/);
	});

	it("two macro sets do not share Streamdown's cached processor", () => {
		const first = renderIn({ bk_a: { "\\Set": "\\mathbf{Set}" } });
		const second = renderIn({ bk_b: { "\\Set": "\\mathsf{Set}" } });
		assert.match(first, /mathbf/);
		assert.match(second, /mathsf/);
		assert.doesNotMatch(second, /mathbf/);
	});
});
