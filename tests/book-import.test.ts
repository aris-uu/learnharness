/**
 * Rule-based PDF → section files (src/core/book-import.ts). The text here is
 * made up for the tests; only its layout imitates a textbook's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { addUses, draftSection, itemHead, runningLines, wrapItems, type SourcePage } from "../src/core/book-import.ts";
import { parseSection } from "../src/core/book.ts";

const lines = (printed: number, text: string) => text.split("\n").map((t) => ({ text: t, printed }));

test("itemHead: number-first, word-first and bare numbered heads of this section only", () => {
	assert.deepEqual(itemHead("2.1.4 Theorem If a > 0 then", "2.1"), { number: "2.1.4", kind: "theorem", rest: "Theorem If a > 0 then" });
	assert.deepEqual(itemHead("**Definition 2.1.1.** A widget is", "2.1"), { number: "2.1.1", kind: "definition", rest: "A widget is" });
	assert.equal(itemHead("2.1.7 Squeeze Principle Suppose", "2.1")?.kind, undefined);
	assert.equal(itemHead("3.1.2 Theorem elsewhere", "2.1"), null);
	assert.equal(itemHead("Theorem 2.1.4 shows that", "3.2"), null);
	assert.equal(itemHead("We use 2.1.4 here.", "2.1"), null);
});

test("wrapItems: items, proofs to Q.E.D., bare heads become theorems when proved, exercises; prose and pages kept", () => {
	const text = [
		...lines(10, "Some opening prose about widgets.\n2.1.1 Definition A widget is a set W with a rule.\n2.1.2 Examples (a) The empty widget.\n(b) A small widget."),
		...lines(11, "2.1.3 Widget Bound Every widget is bounded.\nProof. Take the rule and apply it twice. Q.E.D.\nMore prose between items.\nExercises for Section 2.1\n1. Show that a widget is a widget.\n2. Use 2.1.3 to bound W."),
	];
	const { markdown, counts } = wrapItems("2.1", text);
	assert.deepEqual(counts, { definition: 1, example: 1, theorem: 1, proof: 1, exercise: 2 });
	const parsed = parseSection("2.1", markdown);
	assert.deepEqual(parsed.problems, []);
	assert.deepEqual(parsed.items.map((i) => [i.id, i.page]), [["def:2.1.1", 10], ["ex:2.1.2", 10], ["thm:2.1.3", 11], ["proof:2.1.3", 11], ["exr:2.1.1", 11], ["exr:2.1.2", 11]]);
	assert.equal(parsed.items.find((i) => i.kind === "proof")!.of, "thm:2.1.3");
	assert.match(markdown, /Some opening prose about widgets\./);
	assert.match(markdown, /More prose between items\./);
	assert.match(markdown, /<!-- p\. 11 -->/);
	// Every source line survives.
	for (const l of text) assert.ok(markdown.includes(l.text), l.text);
});

test("addUses: in-text references to earlier item numbers become uses", () => {
	const { markdown } = wrapItems("2.1", lines(11, "2.1.3 Widget Bound Every widget is bounded.\nProof. Easy. Q.E.D.\nExercises for Section 2.1\n2. Use 2.1.3 to bound W."));
	const out = addUses(new Map([["2.1", markdown]])).get("2.1")!;
	assert.equal(parseSection("2.1", out).items.find((i) => i.id === "exr:2.1.2")!.uses.join(), "thm:2.1.3");
});

test("draftSection: cut from the section's heading to the next one; running heads dropped", () => {
	const page = (printed: number, body: string): SourcePage => ({ pdf: printed + 5, printed, markdown: `CHAPTER 2 WIDGETS ${printed}\n${body}` });
	const pages = [
		page(9, "tail of the previous section\n# 2.1 Widgets and Rules\nIntro text."),
		page(10, "2.1.1 Definition A widget is a set."),
		page(11, "Last words.\n# 2.2 Gadgets\nNot ours."),
		page(12, "filler"),
	];
	const draft = draftSection({ entry: { id: "2.1", title: "Widgets and Rules", pages: [9, 10] }, next: { id: "2.2", title: "Gadgets" }, pages: pages.slice(0, 3), running: runningLines(pages) });
	assert.deepEqual(draft.notes, []);
	assert.ok(draft.markdown.includes("Intro text.") && draft.markdown.includes("Last words."));
	assert.ok(!draft.markdown.includes("tail of the previous") && !draft.markdown.includes("Not ours.") && !draft.markdown.includes("CHAPTER 2 WIDGETS"));
	assert.equal(draft.counts.definition, 1);
});
