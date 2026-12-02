import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
	client,
	methods,
	ndJsonStream,
	PROTOCOL_VERSION,
	type ClientConnection,
	type ContentBlock,
	type McpServer,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionUpdate,
	type Stream,
} from "@agentclientprotocol/sdk";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import packageMetadata from "../../../package.json" with { type: "json" };
import { externalCliEnv } from "../../core/auth-env.ts";
import { getAntigravityBinary } from "./binary.ts";
import { AntigravityError } from "./constants.ts";
import { inspectAntigravityInstallation, readAntigravityVersion, type ReadAntigravityVersion } from "./installation.ts";
import { ANTIGRAVITY_MCP_PREFIX } from "./mcp-host.ts";

export class AntigravityLaunchError extends Error {}

const TUTOR_AGENT_NAME = "lh-tutor";

const TUTOR_AGENT_MD = [
	"---",
	`name: ${TUTOR_AGENT_NAME}`,
	"description: LearnHarness tutor session agent",
	"mainAgent: true",
	"subagent: false",
	"tools: []",
	"---",
	"You are running inside LearnHarness. Follow the LearnHarness instructions provided in the system prompt and use only the LearnHarness MCP tools when tools are provided.",
].join("\n");

export type AcpThoughtLevel = "low" | "medium" | "high" | "xhigh";

const THOUGHT_LEVELS: Record<ThinkingLevel, AcpThoughtLevel> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "xhigh",
};

export function toAcpThoughtLevel(level: ThinkingLevel | undefined): AcpThoughtLevel {
	return level ? THOUGHT_LEVELS[level] : "medium";
}

export interface AcpPromptUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}

export interface AcpPromptResult {
	stopReason: PromptResponse["stopReason"];
	usage?: AcpPromptUsage;
}

export interface AcpSessionUpdateHandlers {
	onTextChunk?(text: string): void;
	onThoughtChunk?(text: string): void;
	onContextWindow?(size: number, used: number): void;
	onRawUpdate?(update: SessionUpdate): void;
}

export interface AcpSessionHandle {
	readonly sessionId: string;
	readonly closed: Promise<void>;
	isAlive(): boolean;
	setModel(modelId: string, thoughtLevel?: AcpThoughtLevel): Promise<void>;
	prompt(blocks: ContentBlock[], handlers: AcpSessionUpdateHandlers, signal?: AbortSignal): Promise<AcpPromptResult>;
	cancel(): Promise<void>;
	close(): Promise<void>;
}

export interface OpenAcpSessionOptions {
	modelId: string;
	thoughtLevel?: AcpThoughtLevel;
	systemPrompt: string;
	mcpServers?: McpServer[];
	allowWorkspaceTools?: boolean;
	signal?: AbortSignal;
	/** Injectable test seams (never spawns real agy in unit tests). */
	findBinary?: () => string | null;
	readVersion?: ReadAntigravityVersion;
	spawnProcess?: typeof spawn;
	connectStream?: () => { stream: Stream; kill?: () => Promise<void> | void };
}

function isAuthError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const rec = error as { code?: unknown; message?: unknown };
	if (rec.code === -32000) return true;
	const msg = typeof rec.message === "string" ? rec.message.toLowerCase() : "";
	return msg.includes("authentication required") || msg.includes("not signed in") || msg.includes("unauthenticated");
}

function selectPermission(req: RequestPermissionRequest, allowWorkspaceTools: boolean): RequestPermissionResponse {
	const toolCall = req.toolCall as { name?: unknown; title?: unknown } | undefined;
	const rawName = typeof toolCall?.name === "string" ? toolCall.name : "";
	const rawTitle = typeof toolCall?.title === "string" ? toolCall.title : "";
	const isLearnHarnessMcp = rawName.startsWith(ANTIGRAVITY_MCP_PREFIX) || rawTitle.includes(ANTIGRAVITY_MCP_PREFIX);
	const allowed = isLearnHarnessMcp || allowWorkspaceTools;

	const chosen = allowed
		? req.options.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ?? req.options[0]
		: req.options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");

	if (!chosen) return { outcome: { outcome: "cancelled" } };
	return { outcome: { outcome: "selected", optionId: chosen.optionId } };
}

async function createIsolatedWorkspace(allowWorkspaceTools: boolean): Promise<string> {
	const cwd = await mkdtemp(join(tmpdir(), "lh-antigravity-"));
	if (!allowWorkspaceTools) {
		const agentDir = join(cwd, ".agents", "agents", TUTOR_AGENT_NAME);
		await mkdir(agentDir, { recursive: true });
		await writeFile(join(agentDir, "agent.md"), TUTOR_AGENT_MD, "utf-8");
	}
	return cwd;
}

function extractPromptUsage(response: PromptResponse): AcpPromptUsage | undefined {
	const raw = (response as PromptResponse & { usage?: unknown }).usage;
	if (!raw || typeof raw !== "object") return undefined;
	const u = raw as Record<string, unknown>;
	const num = (k: string) => (typeof u[k] === "number" && Number.isFinite(u[k]) ? u[k] as number : undefined);
	const usage: AcpPromptUsage = {
		...(num("inputTokens") !== undefined ? { inputTokens: num("inputTokens") } : {}),
		...(num("outputTokens") !== undefined ? { outputTokens: num("outputTokens") } : {}),
		...(num("cachedReadTokens") !== undefined ? { cachedReadTokens: num("cachedReadTokens") } : {}),
		...(num("cachedWriteTokens") !== undefined ? { cachedWriteTokens: num("cachedWriteTokens") } : {}),
		...(num("thoughtTokens") !== undefined ? { thoughtTokens: num("thoughtTokens") } : {}),
		...(num("totalTokens") !== undefined ? { totalTokens: num("totalTokens") } : {}),
	};
	return Object.keys(usage).length > 0 ? usage : undefined;
}

export async function openAcpSession(options: OpenAcpSessionOptions): Promise<AcpSessionHandle> {
	if (options.signal?.aborted) throw new AntigravityLaunchError("Request was aborted");

	const allowWorkspaceTools = options.allowWorkspaceTools === true;
	const mcpServers = options.mcpServers ?? [];
	let cwd: string | undefined;
	let child: ChildProcessWithoutNullStreams | undefined;
	let customKill: (() => Promise<void> | void) | undefined;
	let stderr = "";
	let childExited: Promise<void> = Promise.resolve();
	let stream: Stream;

	if (options.connectStream) {
		const connected = options.connectStream();
		stream = connected.stream;
		customKill = connected.kill;
		cwd = tmpdir();
	} else {
		const findBinary = options.findBinary ?? getAntigravityBinary;
		const binary = findBinary();
		if (!binary) throw new AntigravityLaunchError(AntigravityError.CliNotFound);

		const status = await inspectAntigravityInstallation(() => binary, options.readVersion ?? readAntigravityVersion);
		if (status.state === "update-required") {
			throw new AntigravityLaunchError(`Antigravity CLI ${status.version} requires an update. LearnHarness requires at least ${status.minimumVersion}; run \`agy update\` outside LearnHarness.`);
		}
		if (status.state !== "meets-minimum") {
			throw new AntigravityLaunchError("Antigravity CLI's version could not be checked. Check `agy --version` outside LearnHarness and try again.");
		}
		if (options.signal?.aborted) throw new AntigravityLaunchError("Request was aborted");

		cwd = await createIsolatedWorkspace(allowWorkspaceTools);
		const args = [
			"acp",
			"--include-default-customizations=false",
			...(mcpServers.length > 0 ? ["--process-per-session"] : []),
			...(!allowWorkspaceTools ? ["--agent", TUTOR_AGENT_NAME] : []),
		];

		const spawnFn = options.spawnProcess ?? spawn;
		child = spawnFn(binary, args, {
			cwd,
			env: externalCliEnv(),
			stdio: "pipe",
			windowsHide: true,
		});
		child.stderr.setEncoding("utf-8");
		child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-32_768); });
		child.stdin.on("error", () => { /* handled by connection close */ });
		childExited = new Promise<void>((resolve) => {
			child!.once("close", () => resolve());
			child!.once("error", () => resolve());
		});

		const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
		const readable = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
		stream = ndJsonStream(writable, readable);
	}

	let activeHandlers: AcpSessionUpdateHandlers | null = null;
	let alive = true;
	let closing = false;

	const acpClient = client()
		.onRequest(methods.client.session.requestPermission, (ctx) => selectPermission(ctx.params, allowWorkspaceTools))
		.onNotification(methods.client.session.update, (ctx) => {
			if (!activeHandlers) return;
			const update = ctx.params.update;
			activeHandlers.onRawUpdate?.(update);
			if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
				activeHandlers.onTextChunk?.(update.content.text);
			} else if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
				activeHandlers.onThoughtChunk?.(update.content.text);
			} else if ((update as { sessionUpdate?: string }).sessionUpdate === "usage_update") {
				const u = update as { size?: unknown; used?: unknown };
				if (typeof u.size === "number" && Number.isSafeInteger(u.size) && u.size > 0) {
					activeHandlers.onContextWindow?.(u.size, typeof u.used === "number" ? u.used : 0);
				}
			}
		});

	const conn: ClientConnection = acpClient.connect(stream);
	conn.closed.then(() => { alive = false; }).catch(() => { alive = false; });

	const cleanupWorkspace = async () => {
		if (!cwd || options.connectStream) return;
		const dirToDelete = cwd;
		cwd = undefined;
		// On Windows the child process holds a directory lock until it exits.
		await Promise.race([childExited, new Promise<void>((resolve) => setTimeout(resolve, 1_500))]);
		await rm(dirToDelete, { recursive: true, force: true }).catch(() => {});
	};

	const closeResources = async (sessionId?: string) => {
		if (closing) return;
		closing = true;
		alive = false;
		if (sessionId && !conn.signal.aborted) {
			await Promise.race([
				conn.agent.request(methods.agent.session.close, { sessionId }).catch(() => {}),
				new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
			]);
		}
		conn.close();
		if (child && !child.killed) {
			try { child.kill(); } catch { /* ignore */ }
			const killTimer = setTimeout(() => {
				try { child?.kill("SIGKILL"); } catch { /* ignore */ }
			}, 1_000);
			killTimer.unref();
			await Promise.race([childExited, new Promise<void>((resolve) => setTimeout(resolve, 1_500))]);
			clearTimeout(killTimer);
		}
		if (customKill) await Promise.resolve(customKill()).catch(() => {});
		if (stderr.trim()) console.error("[antigravity-acp] stderr:", stderr.trim());
		await cleanupWorkspace();
	};

	let sessionId: string;
	const onInitAbort = () => { void closeResources(); };
	options.signal?.addEventListener("abort", onInitAbort, { once: true });
	try {
		await conn.agent.request(methods.agent.initialize, {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
			clientInfo: {
				name: "learnharness",
				title: "LearnHarness",
				version: packageMetadata.version,
			},
		});

		const newSession = await conn.agent.request(methods.agent.session.new, {
			cwd: cwd!,
			mcpServers,
			...(options.systemPrompt.trim()
				? { _meta: { antigravity: { systemPrompt: { append: options.systemPrompt } } } }
				: {}),
		});
		sessionId = newSession.sessionId;

		const applyConfig = async (modelId: string, thoughtLevel?: AcpThoughtLevel) => {
			try {
				await conn.agent.request(methods.agent.session.setConfigOption, {
					sessionId,
					configId: "model",
					value: modelId,
				});
			} catch (err) {
				// Older or custom models may fail if not offered; surface clear error.
				throw new Error(`Antigravity rejected model "${modelId}": ${err instanceof Error ? err.message : String(err)}`);
			}
			if (thoughtLevel) {
				try {
					await conn.agent.request(methods.agent.session.setConfigOption, {
						sessionId,
						configId: "thought_level",
						value: thoughtLevel,
					});
				} catch {
					// Some models (e.g. orchestrators or fixed-effort variants) may not expose every thought_level.
				}
			}
		};

		await applyConfig(options.modelId, options.thoughtLevel);
		options.signal?.removeEventListener("abort", onInitAbort);

		return {
			sessionId,
			closed: conn.closed,
			isAlive: () => alive && !closing && !conn.signal.aborted,
			async setModel(modelId, thoughtLevel) {
				await applyConfig(modelId, thoughtLevel);
			},
			async prompt(blocks, handlers, signal) {
				if (!alive || closing) throw new Error("Antigravity ACP session is closed");
				activeHandlers = handlers;
				const onAbort = () => {
					void conn.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				if (signal?.aborted) onAbort();
				try {
					const response = await conn.agent.request(methods.agent.session.prompt, {
						sessionId,
						prompt: blocks,
					});
					return {
						stopReason: response.stopReason,
						usage: extractPromptUsage(response),
					};
				} catch (err) {
					if (isAuthError(err)) throw new Error(AntigravityError.NotSignedIn);
					throw err;
				} finally {
					signal?.removeEventListener("abort", onAbort);
					activeHandlers = null;
				}
			},
			async cancel() {
				if (!alive || closing) return;
				await conn.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
			},
			async close() {
				await closeResources(sessionId);
			},
		};
	} catch (err) {
		options.signal?.removeEventListener("abort", onInitAbort);
		await closeResources();
		if (isAuthError(err)) throw new AntigravityLaunchError(AntigravityError.NotSignedIn);
		throw err;
	}
}
