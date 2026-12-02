export const ANTIGRAVITY_PROVIDER = "antigravity";

/** Installation/version only. Never an authentication, quota, or billing verdict. */
export interface AntigravityStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
}

/** App-wide opt-in for the local Antigravity CLI (`agy acp`). */
export interface AntigravitySettings {
	enabled?: boolean;
	/** Allow Antigravity's built-in file/shell/browser tools during lessons (default false: LearnHarness tools only). */
	allowWorkspaceTools?: boolean;
}

/** Verified against agy v1.5.14 (`agy acp --process-per-session` + HTTP MCP + systemPrompt.append). */
export const ANTIGRAVITY_MINIMUM_VERSION = "1.5.14";
