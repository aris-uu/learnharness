import { listBooks } from "@/src/server";

/** Installed book packs (docs/book-courses-plan.md §7, the library). */
export async function GET() {
	return Response.json({ books: listBooks() });
}
