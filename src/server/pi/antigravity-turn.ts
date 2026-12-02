import { createHash } from "node:crypto";
import type { AgentEvent, AgentMessage, AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { openAcpSession, toAcpThoughtLevel, type AcpPromptUsage, type AcpSessionHandle, type OpenAcpSessionOptions } from "../../agent/antigravity/acp-client.ts";
import { ANTIGRAVITY_MCP_SERVER_NAME, createAntigravityMcpHost, type AntigravityMcpHost, type ExecutedToolCall } from "../../agent/antigravity/mcp-host.ts";
import { messagesToAcpPrompt } from "../../agent/antigravity/prompt-format.ts";
import { applyAcpUsage } from "../../agent/antigravity/stream.ts";
import { isPluginProblemPoseAcknowledgment } from "../../agent/plugin-problem-tools.ts";
import { pluginQuestionLedgerFor } from "../../agent/plugin-question-tools.ts";
import { activeCompactionOf } from "../../core/compaction.ts";
import { toLlmMessages, type LhMessage } from "../../core/native-messages.ts";
import { ToolCallIdUniquifier } from "./call-ids.ts";
import type { PiTurnHandle, PiTurnSpec, PiTurnSubscriber, TurnWireEvent } from "./ui-stream.ts";

const IDLE_TTL_MS = 20 * 60_000;
const SSE_ENC = new TextEncoder();

interface PooledAcpSession {
	chatId: string;
	fingerprint: string;
	session: AcpSessionHandle;
	mcpHost: AntigravityMcpHost;
	/** Anchor in persisted history so Turn 2+ sends only the exact new delta (immune to id stamping & question-placeholder stripping). */
	firstMessageId: string | undefined;
	lastAssistantTimestamp: number | undefined;
	lastAssistantTextPrefix: string | undefined;
	inUse: boolean;
	idleTimer: ReturnType<typeof setTimeout> | undefined;
}

interface GlobalAcpPool {
	__lhAntigravityPool?: Map<string, PooledAcpSession>;
	__lhAntigravityCleanupBound?: boolean;
}

function pool(): Map<string, PooledAcpSession> {
	const g = globalThis as typeof globalThis & GlobalAcpPool;
	if (!g.__lhAntigravityPool) g.__lhAntigravityPool = new Map();
	if (!g.__lhAntigravityCleanupBound) {
		g.__lhAntigravityCleanupBound = true;
		const shutdown = () => { void closeAllAntigravitySessions(); };
		process.once("beforeExit", shutdown);
		process.once("SIGINT", shutdown);
		process.once("SIGTERM", shutdown);
	}
	return g.__lhAntigravityPool;
}

async function destroyPooled(entry: PooledAcpSession): Promise<void> {
	if (entry.idleTimer) clearTimeout(entry.idleTimer);
	entry.idleTimer = undefined;
	if (pool().get(entry.chatId) === entry) pool().delete(entry.chatId);
	await Promise.all([
		entry.session.close().catch(() => {}),
		entry.mcpHost.close().catch(() => {}),
	]);
}

export async function closeAntigravitySession(chatId: string): Promise<void> {
	const entry = pool().get(chatId);
	if (entry) await destroyPooled(entry);
}

export async function closeAllAntigravitySessions(): Promise<void> {
	const entries = [...pool().values()];
	pool().clear();
	await Promise.all(entries.map((entry) => destroyPooled(entry)));
}

function scheduleIdleEviction(entry: PooledAcpSession): void {
	if (entry.idleTimer) clearTimeout(entry.idleTimer);
	entry.idleTimer = setTimeout(() => {
		if (!entry.inUse) void destroyPooled(entry);
	}, IDLE_TTL_MS);
	entry.idleTimer.unref?.();
}

function fingerprintOf(input: {
	modelId: string;
	thoughtLevel: string;
	systemPrompt: string;
	toolNames: readonly string[];
	allowWorkspaceTools: boolean;
	compactionId: string | null;
}): string {
	return createHash("sha256")
		.update(JSON.stringify(input))
		.digest("hex");
}

function makeContextUsage(tokens: number): Usage {
	return {
		input: tokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: tokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * Stamp single-step context occupancy onto a persisted assistant message so
 * `measuredContextTokens` (StatsBar) and `projectedContextTokens` (compaction)
 * reflect the actual single-call context window rather than the multi-step sum
 * returned in ACP's `PromptResponse.usage`.
 */
function applyAssistantContextUsage(
	target: AssistantMessage,
	turnUsage: AcpPromptUsage | undefined,
	contextUsed: number | undefined,
	toolCallsInTurn: number,
): void {
	if (turnUsage) applyAcpUsage(target, turnUsage);
	const reportedTotal = target.usage.totalTokens || (target.usage.input + target.usage.output + target.usage.cacheRead + target.usage.cacheWrite);
	if (contextUsed !== undefined && contextUsed > 0) {
		if (toolCallsInTurn > 0 && (reportedTotal === 0 || contextUsed < reportedTotal)) {
			target.usage = makeContextUsage(contextUsed);
		} else if (!turnUsage) {
			target.usage = makeContextUsage(contextUsed);
		}
	}
}

function makeAssistantMessage(model: AssistantMessage["model"], api: AssistantMessage["api"], provider: AssistantMessage["provider"], cliContextWindow?: number): AssistantMessage & Pick<LhMessage, "cliContextWindow"> {
	return {
		role: "assistant",
		content: [],
		api,
		provider,
		model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...(cliContextWindow !== undefined ? { cliContextWindow } : {}),
	};
}

function encodeSse(event: TurnWireEvent): Uint8Array {
	return SSE_ENC.encode(`data: ${JSON.stringify(event)}\n\n`);
}
const SSE_DONE = SSE_ENC.encode("data: [DONE]\n\n");

export interface AntigravityTurnOptions {
	chatId: string;
	allowWorkspaceTools?: boolean;
	onUsage?: (usage: Usage) => void;
	/** Injectable test seam for unit tests. */
	openSession?: (opts: OpenAcpSessionOptions) => Promise<AcpSessionHandle>;
}

/**
 * Native ACP Turn Runner for LearnHarness:
 * `agy acp` owns the agentic loop; LearnHarness acts as the ACP client UI +
 * real loopback Streamable HTTP MCP server exposing the turn's AgentTools.
 * Emits the exact same `PiTurnHandle` / `TurnWireEvent` SSE protocol as `runPiTurn`.
 */
export function runAntigravityTurn(spec: PiTurnSpec, opts: AntigravityTurnOptions): PiTurnHandle {
	const { agent, onError, onFinish, onSettleError, onSettleFailure, usedToolCallIds, updateFlushMs = 100 } = spec;
	const uniquifier = usedToolCallIds ? new ToolCallIdUniquifier(usedToolCallIds) : undefined;
	const questions = pluginQuestionLedgerFor(agent);
	const abortController = new AbortController();

	let settled = false;
	let sawAbort = false;
	let reportedErrorText: string | undefined;

	const log: TurnWireEvent[] = [];
	const updateSlots = new Map<string, number>();
	const pending = new Map<string, TurnWireEvent>();
	const subscribers = new Set<PiTurnSubscriber>();

	const coalesceKey = (event: TurnWireEvent): string | null => {
		if (event.type === "message_update") return "message";
		if (event.type === "tool_execution_update") return `tool:${event.toolCallId}`;
		return null;
	};

	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	const flushPending = () => {
		if (flushTimer !== undefined) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		if (pending.size === 0) return;
		const batch = [...pending.values()];
		pending.clear();
		for (const sub of subscribers) for (const event of batch) sub.push(event);
	};
	const armFlush = () => {
		if (flushTimer !== undefined) return;
		flushTimer = setTimeout(() => {
			flushTimer = undefined;
			flushPending();
		}, updateFlushMs);
		flushTimer.unref?.();
	};
	const send = (event: TurnWireEvent) => {
		if (settled) return;
		const key = coalesceKey(event);
		if (key !== null) {
			const idx = updateSlots.get(key);
			if (idx !== undefined) log[idx] = event;
			else {
				updateSlots.set(key, log.length);
				log.push(event);
			}
			pending.set(key, event);
			armFlush();
			return;
		}
		if (event.type === "message_end") updateSlots.delete("message");
		if (event.type === "tool_execution_end") updateSlots.delete(`tool:${event.toolCallId}`);
		flushPending();
		log.push(event);
		for (const sub of subscribers) sub.push(event);
	};
	const closeAll = () => {
		if (settled) return;
		flushPending();
		settled = true;
		for (const sub of subscribers) sub.done();
		subscribers.clear();
	};

	const emitEvent = (event: AgentEvent) => {
		if (settled) return;
		questions?.observeEvent(event);
		const mapped = uniquifier ? uniquifier.event(event) : event;
		const uniqued = questions ? questions.wire(event, mapped) : mapped;
		if (uniqued) {
			const wire: TurnWireEvent = uniqued.type === "message_update"
				? { type: "message_update", message: uniqued.message }
				: uniqued;
			send(wire);
		}
	};

	const settleWith = (allMessages: AgentMessage[]) => {
		try {
			const filtered = allMessages.filter((m) => (m as { role?: string }).role !== "system");
			const mapped = (uniquifier?.remapSettled(filtered) as AgentMessage[]) ?? filtered;
			onFinish(questions?.settled(filtered, mapped) ?? mapped, sawAbort);
		} catch (err) {
			console.error("[antigravity-turn] settlement failed:", err);
			try { onSettleFailure?.(err, reportedErrorText); }
			catch (cleanupError) { console.error("[antigravity-turn] settlement cleanup failed:", cleanupError); }
			if (reportedErrorText === undefined) {
				reportedErrorText = onSettleError?.(err) ?? "An error occurred.";
				send({ type: "error", errorText: reportedErrorText });
			}
		}
	};

	let activeSession: AcpSessionHandle | undefined;

	void (async () => {
		let pooled: PooledAcpSession | undefined;
		let keepPooled = false;

		const baseMessages = [...agent.state.messages].filter((m) => (m as { role?: string }).role !== "system");
		const produced: AgentMessage[] = [];
		const model = agent.state.model;
		const thoughtLevel = toAcpThoughtLevel(agent.state.thinkingLevel === "off" ? undefined : agent.state.thinkingLevel);
		const tools = agent.state.tools as readonly AgentTool<any>[];
		const systemPrompt = agent.state.systemPrompt;
		const allowWorkspaceTools = opts.allowWorkspaceTools === true;
		const compactionId = activeCompactionOf(baseMessages as readonly LhMessage[])?.id ?? null;
		const fp = fingerprintOf({
			modelId: model.id,
			thoughtLevel,
			systemPrompt,
			toolNames: tools.map((t) => t.name),
			allowWorkspaceTools,
			compactionId,
		});

		let contextWindow: number | undefined;
		let contextUsed: number | undefined;
		let currentAssistant: (AssistantMessage & Pick<LhMessage, "cliContextWindow">) | null = null;
		let thinkingIdx: number | null = null;
		let textIdx: number | null = null;
		let currentTurnToolResults: ToolResultMessage[] = [];
		let terminatedByPose = false;
		let activeCalls = 0;
		let toolCallsInTurn = 0;
		const activeToolBlocks = new Map<string, { assistant: AssistantMessage; toolCall: ToolCall; args: unknown }>();

		const ensureAssistant = () => {
			if (currentAssistant) return currentAssistant;
			currentAssistant = makeAssistantMessage(model.id, model.api, model.provider, contextWindow);
			thinkingIdx = null;
			textIdx = null;
			emitEvent({ type: "message_start", message: currentAssistant });
			return currentAssistant;
		};

		const closeAssistantSegment = (stopReason: AssistantMessage["stopReason"], usage?: Usage, errorMessage?: string) => {
			if (!currentAssistant) return;
			currentAssistant.stopReason = stopReason;
			if (errorMessage !== undefined) currentAssistant.errorMessage = errorMessage;
			if (contextWindow !== undefined) currentAssistant.cliContextWindow = contextWindow;
			if (usage) {
				currentAssistant.usage = usage;
			} else if (stopReason === "toolUse" && contextUsed !== undefined && contextUsed > 0) {
				// Surface live single-step context occupancy during multi-step tool turns
				// so the StatsBar updates before the final prompt response settles.
				currentAssistant.usage = makeContextUsage(contextUsed);
			}
			const finished = currentAssistant;
			produced.push(finished);
			emitEvent({ type: "message_end", message: finished });
			currentAssistant = null;
			thinkingIdx = null;
			textIdx = null;
		};

		const flushToolResults = () => {
			if (currentTurnToolResults.length === 0) return;
			const results = currentTurnToolResults;
			currentTurnToolResults = [];
			for (const tr of results) {
				produced.push(tr);
				emitEvent({ type: "message_start", message: tr });
				emitEvent({ type: "message_end", message: tr });
			}
		};

		try {
			spec.beforeCycle?.();
			emitEvent({ type: "agent_start" });
			emitEvent({ type: "turn_start" });

			// Drain any queued steering messages (side-chat contextUpdates from
			// beforeCycle, pending job steers, or parked user steers from
			// registerLiveAgent) before validating context and building the prompt.
			const steered = agent.peekQueuedMessages().filter((m) => (m as { role?: string }).role !== "system");
			if (steered.length > 0) {
				agent.clearSteeringQueue();
				for (const m of steered) produced.push(m);
			}
			agent.state.messages = [...baseMessages, ...produced];
			// Run the agent's prepareRequest hook (side-context budget validation &
			// admission, matching pi-agent-core's loop before provider dispatch).
			if (agent.prepareRequest) {
				await agent.prepareRequest({
					context: {
						messages: [...agent.state.messages],
						tools: [...tools],
					},
					model,
					thinkingLevel: agent.state.thinkingLevel,
				});
			}
			// Emit admitted steered messages onto the live wire after validation passes.
			for (const m of steered) {
				emitEvent({ type: "message_start", message: m });
				emitEvent({ type: "message_end", message: m });
			}

			// Check if we can reuse a warm ACP session for this chat (preserving Antigravity's native KV cache).
			// Compaction changes `compactionId` in `fp`, automatically forcing a fresh compacted ACP session.
			const existing = pool().get(opts.chatId);
			let deltaStartIndex = -1;
			if (existing && !existing.inUse && existing.fingerprint === fp && existing.session.isAlive()) {
				const firstId = (baseMessages[0] as { id?: string } | undefined)?.id;
				if (existing.lastAssistantTimestamp !== undefined && firstId === existing.firstMessageId) {
					const anchorIdx = baseMessages.findLastIndex((m) =>
						m.role === "assistant" &&
						m.timestamp === existing.lastAssistantTimestamp &&
						m.content.filter((b) => b.type === "text").map((b) => b.text).join("").slice(0, 64) === existing.lastAssistantTextPrefix,
					);
					if (anchorIdx >= 0 && (anchorIdx < baseMessages.length - 1 || steered.length > 0)) {
						pooled = existing;
						pooled.inUse = true;
						if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
						deltaStartIndex = anchorIdx + 1;
					}
				}
			}
			if (!pooled) {
				if (existing && !existing.inUse) await destroyPooled(existing);
				const mcpHost = await createAntigravityMcpHost(tools, {}, abortController.signal);
				try {
					const session = await (opts.openSession ?? openAcpSession)({
						modelId: model.id,
						thoughtLevel,
						systemPrompt,
						mcpServers: tools.length > 0 ? [{
							type: "http",
							name: ANTIGRAVITY_MCP_SERVER_NAME,
							url: mcpHost.url,
							headers: [{ name: "Authorization", value: mcpHost.authorization }],
						}] : [],
						allowWorkspaceTools,
						signal: abortController.signal,
					});
					pooled = {
						chatId: opts.chatId,
						fingerprint: fp,
						session,
						mcpHost,
						firstMessageId: (baseMessages[0] as { id?: string } | undefined)?.id,
						lastAssistantTimestamp: undefined,
						lastAssistantTextPrefix: undefined,
						inUse: true,
						idleTimer: undefined,
					};
					pool().set(opts.chatId, pooled);
				} catch (err) {
					await mcpHost.close().catch(() => {});
					throw err;
				}
			}

			activeSession = pooled.session;

			// Wire live MCP callbacks for this turn.
			pooled.mcpHost.updateTurn(tools, {
				onToolStart(call: ExecutedToolCall) {
					// If we already finished a prior batch of tool results, close the prior assistant & flush before starting a new step.
					if (currentTurnToolResults.length > 0 && activeCalls === 0) {
						closeAssistantSegment("toolUse");
						flushToolResults();
					}
					activeCalls++;
					toolCallsInTurn++;
					const msg = ensureAssistant();
					const toolBlock: ToolCall = {
						type: "toolCall",
						id: call.id,
						name: call.name,
						arguments: call.arguments,
					};
					msg.content.push(toolBlock);
					activeToolBlocks.set(call.id, { assistant: msg, toolCall: toolBlock, args: call.arguments });
					textIdx = null;
					thinkingIdx = null;
					emitEvent({ type: "message_update", message: msg, assistantMessageEvent: { type: "toolcall_end", contentIndex: msg.content.length - 1, toolCall: toolBlock, partial: msg } });
					emitEvent({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
				},
				async beforeToolCall(call: ExecutedToolCall, validatedArgs: unknown) {
					// Never allow additional tool calls after a cleanly posed question/problem.
					if (terminatedByPose) {
						void activeSession?.cancel();
						return { block: true, reason: "A question was already posed to the learner. Stop now and wait for their reply." };
					}
					const active = activeToolBlocks.get(call.id);
					if (active) active.args = validatedArgs;
					if (active && agent.beforeToolCall) {
						return await agent.beforeToolCall({
							assistantMessage: active.assistant,
							toolCall: active.toolCall,
							args: validatedArgs,
							context: { messages: [...baseMessages, ...produced, active.assistant], tools: [...tools] },
						}, abortController.signal);
					}
					return undefined;
				},
				async onToolEnd(call: ExecutedToolCall, result: AgentToolResult<unknown>, isError: boolean) {
					const active = activeToolBlocks.get(call.id);
					activeToolBlocks.delete(call.id);
					if (active && agent.afterToolCall) {
						await agent.afterToolCall({
							assistantMessage: active.assistant,
							toolCall: active.toolCall,
							args: active.args,
							result,
							isError,
							context: { messages: [...baseMessages, ...produced, active.assistant], tools: [...tools] },
						}, abortController.signal).catch(() => {});
					}
					activeCalls = Math.max(0, activeCalls - 1);
					emitEvent({ type: "tool_execution_end", toolCallId: call.id, toolName: call.name, result, isError });
					const tr: ToolResultMessage = {
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: result.content,
						details: result.details as ToolResultMessage["details"],
						isError,
						timestamp: Date.now(),
					};
					currentTurnToolResults.push(tr);
					if (activeCalls === 0) {
						closeAssistantSegment("toolUse");
						flushToolResults();
					}
					return !isError && (
						questions?.isAcknowledgment(result) === true ||
						isPluginProblemPoseAcknowledgment(result)
					);
				},
				onTerminatePose() {
					terminatedByPose = true;
				},
			}, abortController.signal);

			// Prepare the prompt blocks (delta on warm continuation, full history on cold start).
			const promptSource = deltaStartIndex >= 0
				? [...baseMessages.slice(deltaStartIndex), ...steered]
				: [...baseMessages, ...steered];
			const llmMessages = toLlmMessages(promptSource);
			const promptBlocks = messagesToAcpPrompt(llmMessages);

			const result = await pooled.session.prompt(promptBlocks, {
				onContextWindow(size, used) {
					contextWindow = size;
					if (used > 0) contextUsed = used;
					if (currentAssistant) currentAssistant.cliContextWindow = size;
				},
				onThoughtChunk(delta) {
					if (!delta || terminatedByPose) return;
					const msg = ensureAssistant();
					textIdx = null;
					if (thinkingIdx === null) {
						thinkingIdx = msg.content.length;
						msg.content.push({ type: "thinking", thinking: "" });
					}
					const block = msg.content[thinkingIdx];
					if (block?.type === "thinking") {
						block.thinking += delta;
						emitEvent({ type: "message_update", message: msg, assistantMessageEvent: { type: "thinking_delta", contentIndex: thinkingIdx, delta, partial: msg } });
					}
				},
				onTextChunk(delta) {
					if (!delta || terminatedByPose) return;
					const msg = ensureAssistant();
					thinkingIdx = null;
					if (textIdx === null) {
						textIdx = msg.content.length;
						msg.content.push({ type: "text", text: "" });
					}
					const block = msg.content[textIdx];
					if (block?.type === "text") {
						block.text += delta;
						emitEvent({ type: "message_update", message: msg, assistantMessageEvent: { type: "text_delta", contentIndex: textIdx, delta, partial: msg } });
					}
				},
			}, abortController.signal);

			// Close any trailing tool results or assistant segment cleanly.
			if (currentTurnToolResults.length > 0) {
				closeAssistantSegment("toolUse");
				flushToolResults();
			}
			const stopReason: AssistantMessage["stopReason"] =
				sawAbort || abortController.signal.aborted
					? "aborted"
					: result.stopReason === "max_tokens"
						? "length"
						: result.stopReason === "refusal"
							? "error"
							: "stop";

			if (currentAssistant) {
				applyAssistantContextUsage(currentAssistant, result.usage, contextUsed, toolCallsInTurn);
				closeAssistantSegment(stopReason);
			} else if (produced.length === 0 || !produced.some((m) => m.role === "assistant")) {
				const emptyMsg = ensureAssistant();
				applyAssistantContextUsage(emptyMsg, result.usage, contextUsed, toolCallsInTurn);
				closeAssistantSegment(stopReason);
			} else {
				// Attach single-step context occupancy & CLI window to the final assistant message in `produced`.
				const lastAssistant = [...produced].reverse().find((m): m is AssistantMessage & Pick<LhMessage, "cliContextWindow"> => m.role === "assistant");
				if (lastAssistant) {
					if (contextWindow !== undefined) lastAssistant.cliContextWindow = contextWindow;
					applyAssistantContextUsage(lastAssistant, result.usage, contextUsed, toolCallsInTurn);
				}
			}

			// Report full cumulative turn usage once to the money/telemetry log (only on non-aborted completions with real tokens).
			if (!sawAbort && result.usage && opts.onUsage) {
				const holder = makeAssistantMessage(model.id, model.api, model.provider, contextWindow);
				applyAcpUsage(holder, result.usage);
				if (holder.usage.totalTokens > 0) opts.onUsage(holder.usage);
			}

			const finalMessages: AgentMessage[] = [...baseMessages, ...produced];
			agent.state.messages = finalMessages;

			const lastProducedAssistant = [...produced].reverse().find((m): m is AssistantMessage => m.role === "assistant");
			// Keep the ACP session warm if it completed cleanly (no abort, no error).
			if (!sawAbort && !abortController.signal.aborted && pooled.session.isAlive() && lastProducedAssistant) {
				keepPooled = true;
				pooled.firstMessageId = (baseMessages[0] as { id?: string } | undefined)?.id;
				pooled.lastAssistantTimestamp = lastProducedAssistant.timestamp;
				pooled.lastAssistantTextPrefix = lastProducedAssistant.content
					.filter((b) => b.type === "text")
					.map((b) => b.text)
					.join("")
					.slice(0, 64);
			}

			if (lastProducedAssistant) emitEvent({ type: "turn_end", message: lastProducedAssistant, toolResults: produced.filter((m): m is ToolResultMessage => m.role === "toolResult") });
			emitEvent({ type: "agent_end", messages: finalMessages });
			settleWith(finalMessages);
			closeAll();
		} catch (err) {
			if (currentTurnToolResults.length > 0) {
				closeAssistantSegment("toolUse");
				flushToolResults();
			}
			const isAbort = sawAbort || abortController.signal.aborted;
			const errorText = isAbort ? "Request was aborted" : (onError ? onError(err) : (err instanceof Error ? err.message : String(err)));
			if (currentAssistant) {
				closeAssistantSegment(isAbort ? "aborted" : "error", undefined, errorText);
			} else if (!isAbort) {
				ensureAssistant();
				closeAssistantSegment("error", undefined, errorText);
			}
			// Respect any transient messages stripped by `validateContext` inside `prepareRequest`.
			const baseForError = agent.state.messages.filter((m) => (m as { role?: string }).role !== "system");
			const existingSet = new Set(baseForError);
			const finalMessages: AgentMessage[] = [...baseForError, ...produced.filter((m) => !existingSet.has(m))];
			agent.state.messages = finalMessages;
			if (!isAbort) {
				reportedErrorText = errorText;
				send({ type: "error", errorText });
			}
			emitEvent({ type: "agent_end", messages: finalMessages });
			settleWith(finalMessages);
			closeAll();
		} finally {
			if (pooled) {
				pooled.inUse = false;
				pooled.mcpHost.updateTurn(tools, {}, undefined);
				if (keepPooled) {
					scheduleIdleEviction(pooled);
				} else {
					await destroyPooled(pooled);
				}
			}
		}
	})();

	return {
		subscribe(): ReadableStream<Uint8Array> {
			let sub: PiTurnSubscriber | undefined;
			return new ReadableStream<Uint8Array>({
				start(controller) {
					const enqueue = (bytes: Uint8Array) => {
						try { controller.enqueue(bytes); } catch { /* cancelled reader */ }
					};
					const close = () => {
						try { controller.close(); } catch { /* already closed */ }
					};
					// Replay settled state log first.
					for (const event of log) enqueue(encodeSse(event));
					if (settled) {
						enqueue(SSE_DONE);
						close();
						return;
					}
					sub = {
						push: (event) => enqueue(encodeSse(event)),
						done: () => {
							enqueue(SSE_DONE);
							close();
						},
					};
					subscribers.add(sub);
				},
				cancel() {
					if (sub) subscribers.delete(sub);
				},
			});
		},
		abort(): void {
			if (settled) return;
			sawAbort = true;
			abortController.abort();
			void activeSession?.cancel();
		},
	};
}
