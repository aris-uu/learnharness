import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";

type ReplayPart = string | ImageContent;

function toAcpImage(image: ImageContent): ContentBlock {
	return { type: "image", mimeType: image.mimeType, data: image.data };
}

function getLabelledParts(label: string, content: string | (TextContent | ImageContent)[]): ReplayPart[] {
	if (typeof content === "string") return [`${label}\n${content}`];
	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const images = content.filter((block): block is ImageContent => block.type === "image");
	return [text ? `${label}\n${text}` : label, ...images];
}

function getReplayParts(message: Message): ReplayPart[] {
	switch (message.role) {
		case "system":
			return [];
		case "user":
			return getLabelledParts("[user]", message.content);
		case "assistant":
			return message.content.flatMap((block): ReplayPart[] => {
				if (block.type === "text" && block.text) return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});
		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return getLabelledParts(label, message.content);
		}
	}
}

function partsToContentBlocks(parts: readonly ReplayPart[]): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	let pendingText: string[] = [];

	const flushText = () => {
		if (pendingText.length > 0) blocks.push({ type: "text", text: pendingText.join("\n\n") });
		pendingText = [];
	};

	for (const part of parts) {
		if (typeof part === "string") {
			pendingText.push(part);
		} else {
			flushText();
			blocks.push(toAcpImage(part));
		}
	}

	flushText();
	return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
}

function toUnlabelledBlocks(content: string | (TextContent | ImageContent)[]): ContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	const blocks: ContentBlock[] = content.map((block) =>
		block.type === "text" ? { type: "text", text: block.text } : toAcpImage(block),
	);
	return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
}

/**
 * Format a LearnHarness LLM conversation slice into ACP `session/prompt` content
 * blocks (preserving both text and inline images).
 * - A single user message passes directly without `[user]` labels.
 * - Multi-message replays or tool-result deltas (e.g. a learner's answer to a
 *   posed question) carry crisp role/tool labels so Antigravity sees exact history.
 */
export function messagesToAcpPrompt(messages: readonly Message[]): ContentBlock[] {
	const conversation = messages.filter((message) => message.role !== "system");
	if (conversation.length === 1 && conversation[0]?.role === "user") {
		return toUnlabelledBlocks(conversation[0].content);
	}
	return partsToContentBlocks(conversation.flatMap(getReplayParts));
}
