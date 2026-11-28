import { setBookChecked } from "@/src/server";

/** Mark items checked (or not) against the PDF: { itemIds: string[], checked: boolean }. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const body = (await req.json().catch(() => ({}))) as { itemIds?: unknown; checked?: unknown };
	const itemIds = Array.isArray(body.itemIds) ? body.itemIds.filter((x): x is string => typeof x === "string") : [];
	if (!itemIds.length || typeof body.checked !== "boolean") return Response.json({ error: "Pass itemIds and checked." }, { status: 400 });
	const result = setBookChecked(id, itemIds, body.checked);
	return "error" in result ? Response.json(result, { status: 400 }) : Response.json(result);
}
