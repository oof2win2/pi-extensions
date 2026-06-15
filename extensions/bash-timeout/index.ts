/**
 * Bash Timeout Extension
 *
 * Caps how long a single bash command is allowed to run. If the model does
 * not specify a timeout, it defaults to the configured maximum; if it
 * specifies a longer one, it is clamped down to the maximum. "Nothing should
 * take that long."
 *
 *   Install: copy or symlink this directory into ~/.pi/agent/extensions/
 *            or .pi/extensions/, or add to settings.json:
 *            { "extensions": ["path/to/bash-timeout"] }
 *
 * Configuration
 * -------------
 * The cap (in seconds) is resolved with this precedence:
 *   1. .pi/bash-timeout.json           (project-local, overrides everything)
 *   2. ~/.pi/agent/bash-timeout.json   (global)
 *   3. $PI_BASH_DEFAULT_TIMEOUT        (environment variable)
 *   4. 60                              (built-in default)
 *
 * Either config file is just:
 *   { "timeout": 120 }
 *
 * Set the env var to change it without editing any files:
 *   PI_BASH_DEFAULT_TIMEOUT=120 pi
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { type ExtensionAPI, getAgentDir, isToolCallEventType } from "@earendil-works/pi-coding-agent";

const DEFAULT_TIMEOUT_SECONDS = 60;

interface TimeoutConfig {
	timeout?: number;
}

/** Read `{ "timeout": N }` from a JSON file, or undefined if missing/invalid. */
function readConfigFile(filePath: string): number | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as TimeoutConfig;
		return resolveSeconds(parsed.timeout);
	} catch {
		return undefined;
	}
}

/** Coerce a value to a positive whole number of seconds, else undefined. */
function resolveSeconds(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return Math.floor(value);
}

/**
 * Resolve the effective timeout cap for the given cwd.
 * Precedence: project config > global config > env var > built-in default.
 */
function resolveTimeout(cwd: string): number {
	const project = readConfigFile(join(cwd, ".pi", "bash-timeout.json"));
	if (project !== undefined) return project;

	const global = readConfigFile(join(getAgentDir(), "bash-timeout.json"));
	if (global !== undefined) return global;

	const fromEnv = resolveSeconds(process.env.PI_BASH_DEFAULT_TIMEOUT);
	if (fromEnv !== undefined) return fromEnv;

	return DEFAULT_TIMEOUT_SECONDS;
}

export default function bashTimeoutExtension(pi: ExtensionAPI) {
	// Resolve once per session start so config changes are picked up on /reload.
	let maxSeconds = DEFAULT_TIMEOUT_SECONDS;

	pi.on("session_start", async (_event, ctx) => {
		maxSeconds = resolveTimeout(ctx.cwd);
	});

	pi.on("tool_call", async (event) => {
		if (!isToolCallEventType("bash", event)) return;

		const current = event.input.timeout;
		// Unset -> use the cap. Too high -> clamp down to the cap. Never raise it.
		if (current === undefined || current > maxSeconds) {
			event.input.timeout = maxSeconds;
		}
	});
}
