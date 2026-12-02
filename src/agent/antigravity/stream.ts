import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import type { LhMessage } from "../../core/native-messages.ts";
import { openAcpSession, toAcpThoughtLevel, type AcpPromptUsage, type OpenAcpSessionOptions } from "./acp-client.ts";
import { messagesToAcpPrompt } from "./prompt-format.ts";

function createOutput(model: Model<Api>): AssistantMessage & Pick<LhMessage, "cliContextWindow"> {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function mapStopReason(reason: string): "stop" | "length" | "aborted" | "error" {
	switch (reason) {
		case "end_turn": return "stop";
		case "max_tokens": return "length";
		case "cancelled": return "aborted";
		case "refusal": return "error";
		default: return "stop";
	}
}

export function applyAcpUsage(output: AssistantMessage, usage: AcpPromptUsage | undefined): void {
	if (!usage) return;
	const input = usage.inputTokens ?? 0;
	// Antigravity ACP's `outputTokens` already includes `thoughtTokens`
	// (verified against `totalTokens = input + output + cacheRead + cacheWrite`).
	const outputTokens = usage.outputTokens ?? 0;
	const cacheRead = usage.cachedReadTokens ?? 0;
	const cacheWrite = usage.cachedWriteTokens ?? 0;
	output.usage = {
		input,
		output: outputTokens,
		cacheRead,
		cacheWrite,
		totalTokens: usage.totalTokens ?? (input + outputTokens + cacheRead + cacheWrite),
		...(usage.thoughtTokens !== undefined ? { reasoning: usage.thoughtTokens } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * One-shot `StreamFunction` backed by an ephemeral `agy acp` session (no tools).
 * Serves side-chat, compaction, course digests, extraction, and plugin inference.
 * Full interactive teaching/review/practice turns run through `runAntigravityTurn`
 * in `src/server/pi/antigravity-turn.ts` where `agy acp` owns the multi-step tool loop.
 */
export function createAntigravityStream(
	opener: (opts: OpenAcpSessionOptions) => ReturnType<typeof openAcpSession> = openAcpSession,
): StreamFunction<Api, SimpleStreamOptions> {
	return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
		const stream = createAssistantMessageEventStream();
		const output = createOutput(model);
		const signal = options?.signal;

		void (async () => {
			let session: Awaited<ReturnType<typeof openAcpSession>> | undefined;
			let started = false;
			let thinkingIdx: number | null = null;
			let textIdx: number | null = null;

			const ensureStarted = () => {
				if (started) return;
				started = true;
				stream.push({ type: "start", partial: output });
			};
			const closeThinking = () => {
				if (thinkingIdx === null) return;
				const block = output.content[thinkingIdx];
				if (block?.type === "thinking") {
					stream.push({ type: "thinking_end", contentIndex: thinkingIdx, content: block.thinking, partial: output });
				}
				thinkingIdx = null;
			};
			const closeText = () => {
				if (textIdx === null) return;
				const block = output.content[textIdx];
				if (block?.type === "text") {
					stream.push({ type: "text_end", contentIndex: textIdx, content: block.text, partial: output });
				}
				textIdx = null;
			};

			try {
				if (signal?.aborted) {
					output.stopReason = "aborted";
					output.errorMessage = "Request was aborted";
					stream.push({ type: "error", reason: "aborted", error: output });
					stream.end();
					return;
				}

				const systemPrompt = getCurrentSystemPrompt(context.messages);
				const promptBlocks = messagesToAcpPrompt(context.messages);

				session = await opener({
					modelId: model.id,
					thoughtLevel: toAcpThoughtLevel(options?.reasoning),
					systemPrompt,
					mcpServers: [],
					allowWorkspaceTools: false,
					signal,
				});

				const result = await session.prompt(promptBlocks, {
					onContextWindow(size) {
						output.cliContextWindow = size;
					},
					onThoughtChunk(delta) {
						if (!delta) return;
						ensureStarted();
						closeText();
						if (thinkingIdx === null) {
							thinkingIdx = output.content.length;
							output.content.push({ type: "thinking", thinking: "" });
							stream.push({ type: "thinking_start", contentIndex: thinkingIdx, partial: output });
						}
						const block = output.content[thinkingIdx];
						if (block?.type === "thinking") {
							block.thinking += delta;
							stream.push({ type: "thinking_delta", contentIndex: thinkingIdx, delta, partial: output });
						}
					},
					onTextChunk(delta) {
						if (!delta) return;
						ensureStarted();
						closeThinking();
						if (textIdx === null) {
							textIdx = output.content.length;
							output.content.push({ type: "text", text: "" });
							stream.push({ type: "text_start", contentIndex: textIdx, partial: output });
						}
						const block = output.content[textIdx];
						if (block?.type === "text") {
							block.text += delta;
							stream.push({ type: "text_delta", contentIndex: textIdx, delta, partial: output });
						}
					},
				}, signal);

				ensureStarted();
				closeThinking();
				closeText();
				applyAcpUsage(output, result.usage);

				const stopReason = signal?.aborted ? "aborted" : mapStopReason(result.stopReason);
				output.stopReason = stopReason;
				if (stopReason === "aborted" || stopReason === "error") {
					output.errorMessage = stopReason === "aborted" ? "Request was aborted" : "The model refused to complete the request";
					stream.push({ type: "error", reason: stopReason, error: output });
				} else {
					stream.push({ type: "done", reason: stopReason, message: output });
				}
				stream.end();
			} catch (err) {
				closeThinking();
				closeText();
				const aborted = signal?.aborted === true;
				output.stopReason = aborted ? "aborted" : "error";
				output.errorMessage = aborted ? "Request was aborted" : (err instanceof Error ? err.message : String(err));
				stream.push({ type: "error", reason: output.stopReason, error: output });
				stream.end();
			} finally {
				if (session) await session.close().catch(() => {});
			}
		})();

		return stream;
	};
}

export const streamAntigravity = createAntigravityStream();
