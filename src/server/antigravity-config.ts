import { getAntigravityBinary } from "../agent/antigravity/binary.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, not a process-wide cache. */
export function antigravityEnabled(): boolean {
	return settingsStore.readSettings()?.antigravity?.enabled === true;
}

/** Whether Antigravity's built-in file/shell/browser tools are enabled during lessons (default false). */
export function antigravityAllowWorkspaceTools(): boolean {
	return settingsStore.readSettings()?.antigravity?.allowWorkspaceTools === true;
}

/** Installation/opt-in availability only, never authenticated readiness. */
export function antigravityAvailable(): boolean {
	return antigravityEnabled() && getAntigravityBinary() !== null;
}
