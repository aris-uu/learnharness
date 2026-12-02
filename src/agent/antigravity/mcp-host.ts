import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { validateToolArguments, type ImageContent, type JsonObject, type TextContent, type Tool } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
	type CallToolResult,
	type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";

export const ANTIGRAVITY_MCP_SERVER_NAME = "learnharness";
export const ANTIGRAVITY_MCP_PREFIX = `mcp_${ANTIGRAVITY_MCP_SERVER_NAME}_`;

const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;

const TERMINATE_STOP_NOTE = "\n\nThe learner must answer before you continue. End your turn immediately with no further text or tool calls.";

export type ExecutedToolCall = {
	id: string;
	name: string;
	arguments: JsonObject;
};

export interface McpHostCallbacks {
	/** Called after registering the validated tool call and before executing it. Return `{ block: true, reason }` to refuse. */
	beforeToolCall?(call: ExecutedToolCall, validatedArgs: unknown): Promise<{ block?: boolean; reason?: string } | undefined> | { block?: boolean; reason?: string } | undefined;
	onToolStart?(call: ExecutedToolCall): void;
	/** Called after tool execution finishes. Return `true` to also treat the result as a pose that terminates the turn. */
	onToolEnd?(call: ExecutedToolCall, result: AgentToolResult<unknown>, isError: boolean): Promise<boolean | void> | boolean | void;
	/** Called when a tool succeeds with `terminate: true` (or `onToolEnd` returned `true`). */
	onTerminatePose?(call: ExecutedToolCall, result: AgentToolResult<unknown>): void;
}

export interface AntigravityMcpHost {
	url: string;
	authorization: string;
	/** Replace active tools and callbacks when reusing a live ACP session across turns. */
	updateTurn(tools: readonly AgentTool<any>[], callbacks: McpHostCallbacks, signal?: AbortSignal): void;
	close(): Promise<void>;
}

function toMcpTool(tool: AgentTool<any>): McpTool {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters as McpTool["inputSchema"],
	};
}

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };
		case "image":
			return { type: "image", data: block.data, mimeType: block.mimeType };
	}
}

function toMcpResult(result: AgentToolResult<unknown>, isError: boolean, appendStopNote: boolean): CallToolResult {
	const content = result.content.map(toMcpContent);
	if (appendStopNote) {
		const last = content.at(-1);
		if (last && last.type === "text") content[content.length - 1] = { type: "text", text: last.text + TERMINATE_STOP_NOTE };
		else content.push({ type: "text", text: TERMINATE_STOP_NOTE.trim() });
	}
	return { content, isError };
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
	if (header === undefined) return false;
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function listen(server: http.Server): Promise<AddressInfo> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, LOOPBACK_HOST, () => resolve(server.address() as AddressInfo));
	});
}

function closeHttpServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
	if (!a) return b;
	if (!b) return a;
	return AbortSignal.any([a, b]);
}

/**
 * Real loopback Streamable HTTP MCP server exposing LearnHarness's AgentTools
 * directly to `agy acp`. Antigravity owns the agentic loop; every tool call
 * executes in-process here and returns real results immediately.
 */
export async function createAntigravityMcpHost(
	initialTools: readonly AgentTool<any>[],
	initialCallbacks: McpHostCallbacks = {},
	initialSignal?: AbortSignal,
): Promise<AntigravityMcpHost> {
	const authorization = `Bearer ${randomBytes(TOKEN_BYTES).toString("hex")}`;
	const expectedAuth = Buffer.from(authorization);

	let activeTools: readonly AgentTool<any>[] = initialTools;
	let activeCallbacks: McpHostCallbacks = initialCallbacks;
	let activeSignal: AbortSignal | undefined = initialSignal;
	let callSeq = 0;

	const server = new Server({ name: ANTIGRAVITY_MCP_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });

	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: activeTools.map(toMcpTool),
	}));

	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const name = request.params.name;
		const tool = activeTools.find((t) => t.name === name);
		if (!tool) {
			throw new McpError(ErrorCode.InvalidParams, `Unknown LearnHarness tool "${name}"`);
		}

		const rawArgs = (request.params.arguments ?? {}) as JsonObject;
		let preparedArgs: unknown = rawArgs;
		try {
			if (typeof tool.prepareArguments === "function") {
				preparedArgs = tool.prepareArguments(rawArgs);
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return { content: [{ type: "text", text: `Invalid tool arguments for "${name}": ${message}` }], isError: true };
		}

		const callId = `acp_${Date.now().toString(36)}_${++callSeq}`;
		const call: ExecutedToolCall = {
			id: callId,
			name,
			arguments: (preparedArgs && typeof preparedArgs === "object" && !Array.isArray(preparedArgs)
				? preparedArgs
				: rawArgs) as JsonObject,
		};

		// Structural TypeBox validation (matching pi-agent-core before execute).
		let validated: unknown;
		try {
			validated = validateToolArguments(tool as unknown as Tool, {
				type: "toolCall",
				id: call.id,
				name: call.name,
				arguments: call.arguments,
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const result: AgentToolResult<unknown> = {
				content: [{ type: "text", text: message }],
				isError: true,
				details: { tool: name, error: message },
			};
			activeCallbacks.onToolStart?.(call);
			activeCallbacks.onToolEnd?.(call, result, true);
			return toMcpResult(result, true, false);
		}

		if (validated && typeof validated === "object" && !Array.isArray(validated)) {
			call.arguments = validated as JsonObject;
		}

		activeCallbacks.onToolStart?.(call);

		const before = await activeCallbacks.beforeToolCall?.(call, validated);
		if (before?.block) {
			const reason = before.reason ?? `Tool "${name}" was blocked.`;
			const result: AgentToolResult<unknown> = {
				content: [{ type: "text", text: reason }],
				isError: true,
				details: { tool: name, blocked: true, reason },
			};
			await activeCallbacks.onToolEnd?.(call, result, true);
			return toMcpResult(result, true, false);
		}

		const signal = combineSignals(activeSignal, extra.signal);
		try {
			const result = await tool.execute(call.id, validated, signal);
			const isError = result.isError === true;
			const hookTerminated = (await activeCallbacks.onToolEnd?.(call, result, isError)) === true;
			const isTerminate = !isError && (result.terminate === true || hookTerminated);
			if (isTerminate) activeCallbacks.onTerminatePose?.(call, result);
			return toMcpResult(result, isError, isTerminate);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const result: AgentToolResult<unknown> = {
				content: [{ type: "text", text: message }],
				isError: true,
				details: { tool: name, error: message },
			};
			await activeCallbacks.onToolEnd?.(call, result, true);
			return toMcpResult(result, true, false);
		}
	});

	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
	await server.connect(transport);

	const httpServer = http.createServer((req, res) => {
		const pathname = (req.url ?? "").split("?")[0];
		if (pathname !== "/mcp") {
			res.writeHead(404).end();
			return;
		}
		if (!isAuthorized(req.headers.authorization, expectedAuth)) {
			res.writeHead(401).end();
			return;
		}
		transport.handleRequest(req, res).catch((error: unknown) => {
			console.error("[antigravity-mcp] request failed:", error);
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});

	let port: number;
	try {
		({ port } = await listen(httpServer));
	} catch (error) {
		await server.close();
		throw error;
	}

	return {
		url: `http://${LOOPBACK_HOST}:${port}/mcp`,
		authorization,
		updateTurn(tools, callbacks, signal) {
			activeTools = tools;
			activeCallbacks = callbacks;
			activeSignal = signal;
		},
		async close() {
			await server.close().catch(() => {});
			await closeHttpServer(httpServer).catch(() => {});
		},
	};
}
