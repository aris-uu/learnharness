import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Type } from "typebox";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { getSupportedThinkingLevels, normalizeContext } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ANTIGRAVITY_MINIMUM_VERSION, ANTIGRAVITY_PROVIDER, measuredContextTokens, newCompactionMarker, sanitizeUserSettings, type LhMessage } from "../src/core/index.ts";
import { contextLimitForModel } from "../components/stats-bar.tsx";
import { resolveAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { inspectAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import { ANTIGRAVITY_MODELS, createAntigravityProvider } from "../src/agent/antigravity/provider.ts";
import { messagesToAcpPrompt } from "../src/agent/antigravity/prompt-format.ts";
import { createAntigravityMcpHost } from "../src/agent/antigravity/mcp-host.ts";
import { createAntigravityStream } from "../src/agent/antigravity/stream.ts";
import type { AcpSessionHandle, OpenAcpSessionOptions } from "../src/agent/antigravity/acp-client.ts";
import { closeAllAntigravitySessions, runAntigravityTurn } from "../src/server/pi/antigravity-turn.ts";
import { parseAntigravitySettingsBody } from "../src/server/settings-body.ts";
import { antigravityInstallationResponse } from "../src/server/antigravity.ts";

describe("Antigravity binary and installation inspection", () => {
	it("resolves agy.exe on Windows from LOCALAPPDATA\\agy\\bin and agy on POSIX", () => {
		const win = resolveAntigravityBinary({
			env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
			platform: "win32",
			homeDir: "C:\\Users\\test",
			cwd: "C:\\work",
			isExecutable: (p) => p === "C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe",
		});
		assert.equal(win, "C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe");

		const posix = resolveAntigravityBinary({
			env: { PATH: "/usr/bin:/opt/custom" },
			platform: "linux",
			homeDir: "/home/test",
			cwd: "/work",
			isExecutable: (p) => p === "/opt/custom/agy",
		});
		assert.equal(posix, "/opt/custom/agy");
	});

	it("classifies version status accurately", async () => {
		assert.deepEqual(
			await inspectAntigravityInstallation(() => null),
			{ state: "not-found", version: null, minimumVersion: ANTIGRAVITY_MINIMUM_VERSION },
		);
		assert.deepEqual(
			await inspectAntigravityInstallation(() => "/bin/agy", async () => "1.5.14\n"),
			{ state: "meets-minimum", version: "1.5.14", minimumVersion: ANTIGRAVITY_MINIMUM_VERSION },
		);
		assert.deepEqual(
			await inspectAntigravityInstallation(() => "/bin/agy", async () => "1.4.0\n"),
			{ state: "update-required", version: "1.4.0", minimumVersion: ANTIGRAVITY_MINIMUM_VERSION },
		);
		assert.deepEqual(
			await inspectAntigravityInstallation(() => "/bin/agy", async () => "garbage"),
			{ state: "version-unchecked", version: null, minimumVersion: ANTIGRAVITY_MINIMUM_VERSION },
		);
	});
});

describe("Antigravity provider catalog and settings", () => {
	it("exposes Gemini 4 and Claude 5.5 models with text+image input and zero cost placeholders", () => {
		const provider = createAntigravityProvider(createAntigravityStream());
		assert.equal(provider.id, ANTIGRAVITY_PROVIDER);
		const models = provider.getModels();
		assert.equal(models.length, ANTIGRAVITY_MODELS.length);
		assert.ok(models.some((m) => m.id === "gemini-4-neon"));
		assert.ok(models.some((m) => m.id === "gemini-4-carbon"));
		for (const m of models) {
			assert.deepEqual(m.input, ["text", "image"]);
			assert.equal(m.cost.input, 0);
			assert.equal(m.cost.output, 0);
			assert.ok(getSupportedThinkingLevels(m).includes("high"));
		}
	});

	it("sanitizes and validates antigravity settings and guards status endpoint", async () => {
		const sanitized = sanitizeUserSettings({ version: 1, antigravity: { enabled: true, allowWorkspaceTools: false } });
		assert.deepEqual(sanitized?.antigravity, { enabled: true, allowWorkspaceTools: false });

		assert.deepEqual(parseAntigravitySettingsBody({ enabled: true, allowWorkspaceTools: true }), {
			ok: true,
			settings: { enabled: true, allowWorkspaceTools: true },
		});
		assert.equal(parseAntigravitySettingsBody({ enabled: "yes" }).ok, false);
		assert.equal(parseAntigravitySettingsBody({ allowWorkspaceTools: 1 }).ok, false);

		const badOrigin = await antigravityInstallationResponse(new Request("http://localhost:3000/api/antigravity"));
		assert.equal(badOrigin.status, 403);

		const okRes = await antigravityInstallationResponse(
			new Request("http://localhost:3000/api/antigravity", {
				headers: { "x-learnharness-antigravity": "1", origin: "http://localhost:3000" },
			}),
			async () => ({ state: "meets-minimum", version: "1.5.14", minimumVersion: ANTIGRAVITY_MINIMUM_VERSION }),
			() => true,
		);
		assert.equal(okRes.status, 200);
		assert.deepEqual(await okRes.json(), { state: "meets-minimum", version: "1.5.14", minimumVersion: ANTIGRAVITY_MINIMUM_VERSION });
	});
});

describe("Antigravity prompt formatting and loopback MCP host", () => {
	it("formats single user prompts cleanly and preserves images in multi-turn replays", () => {
		const single = messagesToAcpPrompt([{ role: "user", content: "Hello", timestamp: 1 }]);
		assert.deepEqual(single, [{ type: "text", text: "Hello" }]);

		const multi = messagesToAcpPrompt([
			{
				role: "user",
				content: [{ type: "text", text: "Look at this:" }, { type: "image", mimeType: "image/png", data: "AAAA" }],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "t1",
				toolName: "quiz",
				content: [{ type: "text", text: "Answer: 42" }],
				isError: false,
				timestamp: 2,
			},
		]);
		assert.equal(multi.length, 3);
		assert.equal(multi[0]!.type, "text");
		assert.equal(multi[1]!.type, "image");
		assert.equal(multi[2]!.type, "text");
		assert.match((multi[2] as { text: string }).text, /\[tool result quiz\]/);
	});

	it("serves real LearnHarness tools over authenticated Streamable HTTP MCP and enforces terminate stops", async () => {
		const pingTool: AgentTool<any> = {
			name: "lh_echo",
			label: "lh_echo",
			description: "Echo input.",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_id, input: { text: string }) => ({
				content: [{ type: "text", text: `ECHO:${input.text}` }],
				details: { echoed: input.text },
			}),
		};
		const poseTool: AgentTool<any> = {
			name: "quiz",
			label: "quiz",
			description: "Pose a question.",
			parameters: Type.Object({ prompt: Type.String() }),
			execute: async () => ({
				content: [{ type: "text", text: "Question posed" }],
				details: null,
				terminate: true,
			}),
		};

		let posed = false;
		const host = await createAntigravityMcpHost([pingTool, poseTool], {
			onTerminatePose() { posed = true; },
		});
		try {
			// Unauthenticated and unknown paths are rejected cleanly.
			const unauth = await fetch(host.url, { method: "POST" });
			assert.equal(unauth.status, 401);
			const notFound = await fetch(host.url.replace("/mcp", "/.well-known/oauth-protected-resource"));
			assert.equal(notFound.status, 404);

			const client = new Client({ name: "test", version: "1.0.0" });
			const transport = new StreamableHTTPClientTransport(new URL(host.url), {
				requestInit: { headers: { Authorization: host.authorization } },
			});
			await client.connect(transport);
			try {
				const listed = await client.listTools();
				assert.deepEqual(listed.tools.map((t) => t.name), ["lh_echo", "quiz"]);

				const echoed = await client.callTool({ name: "lh_echo", arguments: { text: "hi" } });
				assert.equal(echoed.isError, false);
				assert.equal((echoed.content as Array<{ text: string }>)[0]!.text, "ECHO:hi");

				const invalid = await client.callTool({ name: "lh_echo", arguments: {} });
				assert.equal(invalid.isError, true);

				const quizRes = await client.callTool({ name: "quiz", arguments: { prompt: "What is 2+2?" } });
				assert.equal(quizRes.isError, false);
				assert.equal(posed, true);
				assert.match((quizRes.content as Array<{ text: string }>)[0]!.text, /End your turn immediately/);
			} finally {
				await client.close();
			}
		} finally {
			await host.close();
		}
	});
});

describe("Antigravity one-shot stream and native ACP turn runner", () => {
	it("streams thinking, text, usage, and context window in streamAntigravity", async () => {
		let closed = false;
		const fakeSession = (): AcpSessionHandle => ({
			sessionId: "s1",
			closed: Promise.resolve(),
			isAlive: () => !closed,
			setModel: async () => {},
			prompt: async (_blocks, handlers) => {
				handlers.onContextWindow?.(1_048_576, 1200);
				handlers.onThoughtChunk?.("thinking... ");
				handlers.onTextChunk?.("Hello ");
				handlers.onTextChunk?.("world!");
				return {
					stopReason: "end_turn",
					usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 10, thoughtTokens: 5, totalTokens: 125 },
				};
			},
			cancel: async () => {},
			close: async () => { closed = true; },
		});

		const streamFn = createAntigravityStream(async () => fakeSession());
		const model = ANTIGRAVITY_MODELS[0]!;
		const stream = streamFn(model, normalizeContext({
			systemPrompt: "Be concise.",
			messages: [{ role: "user", content: "Say hi", timestamp: 1 }],
			tools: [],
		}), { reasoning: "high" });

		const events: string[] = [];
		let finalMsg: any;
		for await (const ev of stream) {
			events.push(ev.type);
			if (ev.type === "done") finalMsg = ev.message;
		}
		assert.ok(events.includes("thinking_delta"));
		assert.ok(events.includes("text_delta"));
		assert.equal(closed, true);
		assert.equal(finalMsg.stopReason, "stop");
		assert.equal(finalMsg.cliContextWindow, 1_048_576);
		assert.equal(finalMsg.usage.input, 100);
		assert.equal(finalMsg.usage.output, 20, "thoughtTokens are already included in outputTokens and must not be double-counted");
		assert.equal(finalMsg.usage.reasoning, 5);
		assert.equal(finalMsg.content.find((b: any) => b.type === "text")?.text, "Hello world!");
	});

	it("reports single-step contextUsed on multi-step turns while preserving full turn usage on onUsage, and invalidates warm pool on compaction", async () => {
		const promptsReceived: string[] = [];
		let opens = 0;

		const openSession = async (opts: OpenAcpSessionOptions): Promise<AcpSessionHandle> => {
			opens++;
			const mcp = opts.mcpServers?.[0];
			let alive = true;
			return {
				sessionId: `sess_${opens}`,
				closed: Promise.resolve(),
				isAlive: () => alive,
				setModel: async () => {},
				prompt: async (blocks, handlers) => {
					const text = blocks.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");
					promptsReceived.push(text);
					// Realistic multi-step ACP turn: single-step context is 50k, while cumulative sum across 3 steps is 160k.
					handlers.onContextWindow?.(1_048_576, 50_000);
					if (opens === 1 && promptsReceived.length === 1 && mcp && "type" in mcp && mcp.type === "http") {
						const authHeader = mcp.headers.find((h) => h.name === "Authorization")?.value ?? "";
						const c = new Client({ name: "fake-agy", version: "1.0.0" });
						const tr = new StreamableHTTPClientTransport(new URL(mcp.url), {
							requestInit: { headers: { Authorization: authHeader } },
						});
						await c.connect(tr);
						await c.callTool({ name: "add_one", arguments: { n: 41 } });
						await c.close();
						handlers.onContextWindow?.(1_048_576, 51_500);
						handlers.onTextChunk?.("Result is 42.");
					} else {
						handlers.onTextChunk?.("Warm reply.");
					}
					return {
						stopReason: "end_turn",
						usage: { inputTokens: 8_000, outputTokens: 2_000, cachedReadTokens: 150_000, thoughtTokens: 900, totalTokens: 160_000 },
					};
				},
				cancel: async () => {},
				close: async () => { alive = false; },
			};
		};

		const addOneTool: AgentTool<any> = {
			name: "add_one",
			label: "add_one",
			description: "Adds one.",
			parameters: Type.Object({ n: Type.Number() }),
			execute: async (_id, input: { n: number }) => ({
				content: [{ type: "text", text: String(input.n + 1) }],
				details: { value: input.n + 1 },
			}),
		};

		const model = ANTIGRAVITY_MODELS[0]!;
		const makeAgent = (messages: any[], prepareRequest?: any) => new Agent({
			initialState: { systemPrompt: "Test tutor.", model, thinkingLevel: "low", tools: [addOneTool], messages },
			streamFn: createAntigravityStream(),
			...(prepareRequest ? { prepareRequest } : {}),
		});

		try {
			// StatsBar falls back to catalog window for Antigravity before cliContextWindow arrives, and prefers cliWindow when present.
			const limits = new Map([["antigravity:gemini-4-neon", 1_048_576]]);
			assert.equal(contextLimitForModel("antigravity:gemini-4-neon", limits, null), 1_048_576);
			assert.equal(contextLimitForModel("antigravity:gemini-4-neon", limits, { model: "antigravity:gemini-4-neon", tokens: 500_000 }), 500_000);

			// Turn 1: multi-step tool call + steered side-chat contextUpdate
			const reportedUsages: any[] = [];
			let prepareCount = 0;
			const turn1Messages = await new Promise<any[]>((resolve) => {
				const agent = makeAgent(
					[{ id: "u1", role: "user", content: "Add one to 41", timestamp: 100 }],
					() => { prepareCount++; },
				);
				runAntigravityTurn({
					agent,
					beforeCycle: () => {
						agent.steer({ id: "side_1", role: "custom", customType: "side-question", content: "[side note]", display: true, details: {}, timestamp: 101 } as any);
					},
					onFinish: (msgs) => resolve(msgs),
				}, {
					chatId: "chat-warm-1",
					openSession,
					onUsage: (u) => reportedUsages.push(u),
				});
			});
			assert.equal(opens, 1);
			assert.equal(prepareCount, 1, "prepareRequest must run before dispatch");
			assert.ok(turn1Messages.some((m) => m.id === "side_1"), "steered side-chat entry must be persisted");
			assert.match(promptsReceived[0]!, /\[side note\]/, "steered side-chat entry must reach ACP prompt");
			assert.equal(reportedUsages.length, 1);
			assert.equal(reportedUsages[0].totalTokens, 160_000, "money/telemetry channel keeps cumulative turn usage");
			assert.equal(reportedUsages[0].output, 2_000, "thoughtTokens not double-counted in output");
			assert.equal(measuredContextTokens(turn1Messages as LhMessage[]), 51_500, "persisted assistant usage uses single-step contextUsed, not 160k multi-step sum");

			// Turn 2: warm continuation — reuses the SAME ACP session and sends ONLY the delta
			const turn2Messages = await new Promise<any[]>((resolve) => {
				const agent = makeAgent([...turn1Messages, { id: "u2", role: "user", content: "Follow-up question", timestamp: 200 }]);
				runAntigravityTurn({ agent, onFinish: (msgs) => resolve(msgs) }, { chatId: "chat-warm-1", openSession });
			});
			assert.equal(opens, 1, "Turn 2 must reuse warm ACP session");
			assert.equal(promptsReceived.length, 2);
			assert.equal(promptsReceived[1], "Follow-up question", "Warm continuation must send only the new delta");
			assert.ok(turn2Messages.at(-1).content.some((b: any) => b.type === "text" && b.text === "Warm reply."));

			// Turn 3: compaction marker lands — must invalidate the warm ACP session and start a fresh compacted session!
			const marker = newCompactionMarker("## Summary\nPrior turns summarized.", {
				firstKeptMessageId: "u2",
				tokensBefore: 160_000,
				model: "antigravity:gemini-4-neon",
				at: new Date().toISOString(),
			});
			await new Promise<any[]>((resolve) => {
				const agent = makeAgent([...turn2Messages, marker, { id: "u3", role: "user", content: "After compaction", timestamp: 300 }]);
				runAntigravityTurn({ agent, onFinish: (msgs) => resolve(msgs) }, { chatId: "chat-warm-1", openSession });
			});
			assert.equal(opens, 2, "Compaction must invalidate warm ACP session and open a fresh one");
			assert.match(promptsReceived[2]!, /Prior turns summarized\./, "Fresh compacted session receives compaction summary");
			assert.doesNotMatch(promptsReceived[2]!, /Add one to 41/, "Pre-cut history must not be re-sent after compaction");
		} finally {
			await closeAllAntigravitySessions();
		}
	});
});
