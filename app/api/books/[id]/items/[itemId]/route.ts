import { bookItem } from "@/src/server";

/** One item of a book, verbatim: what a book block in chat renders. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; itemId: string }> }) {
	const { id, itemId } = await params;
	const item = bookItem(id, decodeURIComponent(itemId));
	return item ? Response.json(item) : Response.json({ error: "Not found" }, { status: 404 });
}
