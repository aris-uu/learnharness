import { bookLibrary } from "@/src/server";

/** One book for the library page: the validator's report and every section's items with their review state. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const view = bookLibrary(id);
	return view ? Response.json(view) : Response.json({ error: "Not found" }, { status: 404 });
}
