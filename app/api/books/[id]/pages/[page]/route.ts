import { bookPage } from "@/src/server";

/** One printed page of the book's PDF as a PNG (the page view). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; page: string }> }) {
	const { id, page } = await params;
	const n = Number(page);
	if (!Number.isInteger(n)) return Response.json({ error: "page must be a whole number" }, { status: 400 });
	const result = await bookPage(id, n);
	if ("error" in result) return Response.json({ error: result.error }, { status: result.status });
	return new Response(new Uint8Array(result.png), { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600" } });
}
