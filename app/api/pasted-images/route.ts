import { MAX_PASTED_IMAGE_BYTES, pastedImageExtension, savePastedImage } from "@/src/server";

async function readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array | null> {
	if (!req.body) {
		const buf = new Uint8Array(await req.arrayBuffer());
		return buf.length > maxBytes ? null : buf;
	}
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** Stores a clipboard image so it can join a message as an ordinary file path. */
export async function POST(req: Request) {
	const declared = Number(req.headers.get("content-length") ?? 0);
	if (Number.isFinite(declared) && declared > MAX_PASTED_IMAGE_BYTES) return Response.json({ error: "Image is too large" }, { status: 413 });
	const bytes = await readBoundedBytes(req, MAX_PASTED_IMAGE_BYTES);
	if (!bytes) return Response.json({ error: "Image is too large" }, { status: 413 });
	const extension = pastedImageExtension(bytes);
	if (!extension) return Response.json({ error: "Only PNG, JPEG, WebP or GIF images can be pasted" }, { status: 415 });
	return Response.json({ path: savePastedImage(bytes, extension) });
}
