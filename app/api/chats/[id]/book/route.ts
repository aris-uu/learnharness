import { chatBookLocation, getChat } from "@/src/server";

/** Where this sitting is in its course's book (the location pill), or null. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!getChat(id)) return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json({ location: chatBookLocation(id) });
}
