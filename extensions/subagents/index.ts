/**
 * Subagents Extension
 *
 * Delegate tasks to specialized subagents that run in isolated `pi`
 * subprocesses, so their exploration (grep, read, bash, ...) never pollutes
 * the main agent's context window. Only the subagent's final answer is
 * returned to the parent.
 *
 *   subagent({ agent: "scout", task: "find all auth code" })
 *
 * Three modes:
 *   single   { agent, task }                     - one agent, one task
 *   parallel { tasks:  [{agent, task}, ...] }    - run concurrently
 *   chain    { chain:  [{agent, task}, ...] }    - sequential, {previous} in
 *                                                  later tasks is replaced with
 *                                                  the prior agent's output
 *
 * Agents are markdown files with YAML frontmatter:
 *
 *   ---
 *   name: scout
 *   description: Fast codebase recon
 *   tools: read, grep, find, ls, bash
 *   model: claude-haiku-4-5
 *   ---
 *   <system prompt body>
 *
 * Discovered from ~/.pi/agent/agents/ (user, always loaded) and .pi/agents/
 * walking up from cwd (project, only when agentScope is "project" or "both";
 * the tool prompts for confirmation before running them since they are
 * repo-controlled prompts that can run bash).
 *
 * A built-in default agent ("general") is always available so the tool works
 * out of the box without any agent files.
 *
 * Isolation is achieved by spawning `pi --mode json -p --no-session`, feeding
 * it the agent's system prompt via --append-system-prompt and the task as the
 * prompt, and parsing the streamed JSON events. The parent's context only ever
 * sees the final text the subagent produces. Ctrl+C (the parent abort signal)
 * is propagated to kill the child.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;

// ---- agent discovery -------------------------------------------------------

export type AgentScope = "user" | "project" | "both";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: "user" | "project" | "builtin";
	filePath: string;
}

/** Always-available fallback so the tool works with zero configuration. */
const BUILTIN_AGENTS: AgentConfig[] = [
	{
		name: "general",
		description: "General-purpose subagent with full default capabilities",
		systemPrompt:
			"You are a general-purpose subagent operating in an isolated context window. " +
			"Complete the assigned task autonomously using the available tools, then give a " +
			"concise final answer. Your output is the only thing the parent agent sees.",
		source: "builtin",
		filePath: "(builtin)",
	},
];

function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentConfig[] {
	const agents: AgentConfig[] = [];
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}
		const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);
		if (!frontmatter.name || !frontmatter.description) continue;
		const tools = frontmatter.tools
			?.split(",")
			.map((t) => t.trim())
			.filter(Boolean);
		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: tools && tools.length > 0 ? tools : undefined,
			model: frontmatter.model,
			systemPrompt: body,
			source,
			filePath,
		});
	}
	return agents;
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let current = cwd;
	while (true) {
		const candidate = path.join(current, ".pi", "agents");
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			/* not present */
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export interface DiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

export function discoverAgents(cwd: string, scope: AgentScope): DiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents =
		scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");

	// project overrides user overrides builtin, all keyed by name
	const byName = new Map<string, AgentConfig>();
	for (const a of BUILTIN_AGENTS) byName.set(a.name, a);
	for (const a of userAgents) byName.set(a.name, a);
	for (const a of projectAgents) byName.set(a.name, a);

	return { agents: Array.from(byName.values()), projectAgentsDir };
}

// ---- subprocess runner -----------------------------------------------------

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

interface SingleResult {
	agent: string;
	task: string;
	exitCode: number; // -1 while still running
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
}

function newResult(agent: string, task: string, step?: number): SingleResult {
	return {
		agent,
		task,
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		step,
	};
}

function finalText(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		for (const part of msg.content) {
			if (part.type === "text") return part.text;
		}
	}
	return "";
}

function isFailed(r: SingleResult): boolean {
	return r.exitCode !== 0 || r.stopReason === "error" || r.stopReason === "aborted";
}

function resultOutput(r: SingleResult): string {
	if (isFailed(r)) return r.errorMessage || r.stderr || finalText(r.messages) || "(no output)";
	return finalText(r.messages) || "(no output)";
}

/** Resolve the `pi` binary: prefer re-executing this exact script, else `pi`. */
function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const isBunVirtual = script?.startsWith("/$bunfs/root/");
	if (script && !isBunVirtual && fs.existsSync(script)) {
		return { command: process.execPath, args: [script, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	const isGeneric = /^(node|bun)(\.exe)?$/.test(execName);
	return isGeneric ? { command: "pi", args } : { command: process.execPath, args };
}

async function runOne(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onProgress: ((r: SingleResult) => void) | undefined,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);
	const result = newResult(agentName, task, step);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ");
		result.exitCode = 1;
		result.stderr = `Unknown agent: "${agentName}". Available: ${available}.`;
		return result;
	}

	const args = ["--mode", "json", "-p", "--no-session"];
	if (agent.model) args.push("--model", agent.model);
	if (agent.tools?.length) args.push("--tools", agent.tools.join(","));

	let tmpDir: string | null = null;
	try {
		if (agent.systemPrompt.trim()) {
			tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
			const promptFile = path.join(tmpDir, "system.md");
			await fs.promises.writeFile(promptFile, agent.systemPrompt, { mode: 0o600 });
			args.push("--append-system-prompt", promptFile);
		}
		args.push(`Task: ${task}`);

		let aborted = false;
		const exitCode = await new Promise<number>((resolve) => {
			const inv = getPiInvocation(args);
			const proc = spawn(inv.command, inv.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let buffer = "";

			const handleLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				if ((event.type === "message_end" || event.type === "tool_result_end") && event.message) {
					const msg = event.message as Message;
					result.messages.push(msg);
					if (msg.role === "assistant") {
						result.usage.turns++;
						const u = msg.usage;
						if (u) {
							result.usage.input += u.input || 0;
							result.usage.output += u.output || 0;
							result.usage.cacheRead += u.cacheRead || 0;
							result.usage.cacheWrite += u.cacheWrite || 0;
							result.usage.cost += u.cost?.total || 0;
						}
						if (!result.model && msg.model) result.model = msg.model;
						if (msg.stopReason) result.stopReason = msg.stopReason;
						if (msg.errorMessage) result.errorMessage = msg.errorMessage;
					}
					onProgress?.(result);
				}
			};

			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) handleLine(line);
			});
			proc.stderr.on("data", (data) => (result.stderr += data.toString()));
			proc.on("close", (code) => {
				if (buffer.trim()) handleLine(buffer);
				resolve(code ?? 0);
			});
			proc.on("error", () => resolve(1));

			if (signal) {
				const kill = () => {
					aborted = true;
					proc.kill("SIGTERM");
					setTimeout(() => {
						if (!proc.killed) proc.kill("SIGKILL");
					}, 5000);
				};
				if (signal.aborted) kill();
				else signal.addEventListener("abort", kill, { once: true });
			}
		});

		result.exitCode = exitCode;
		if (aborted) throw new Error("Subagent was aborted");
		return result;
	} finally {
		if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

/** Run items with a bounded concurrency limit, preserving order. */
async function mapWithConcurrency<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	const out: TOut[] = new Array(items.length);
	let next = 0;
	const limit = Math.max(1, Math.min(concurrency, items.length || 1));
	const workers = Array.from({ length: limit }, async () => {
		while (true) {
			const i = next++;
			if (i >= items.length) return;
			out[i] = await fn(items[i], i);
		}
	});
	await Promise.all(workers);
	return out;
}

// ---- details payload (returned to the model) ------------------------------

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	results: SingleResult[];
}

// ---- tool schema -----------------------------------------------------------

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task; {previous} is replaced with the prior agent's output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent process" })),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Agent name (single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Parallel tasks" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Sequential tasks with {previous} placeholder" })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent process (single mode)" })),
});

// ---- extension entry point -------------------------------------------------

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		promptSnippet: "Delegate a task to an isolated subagent (scout, researcher, ...)",
		promptGuidelines: [
			"Use subagent to delegate search/research/exploration so it does not fill up context. " +
				'Set agentScope: "both" only if project-local agents are needed.',
		],
		description: [
			"Delegate tasks to specialized subagents running in isolated context windows.",
			"Modes: single {agent, task}, parallel {tasks:[...]}, chain {chain:[...]} with {previous}.",
			"Agents live in ~/.pi/agent/agents/*.md (user) and .pi/agents/*.md (project).",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const scope: AgentScope = (params as any).agentScope ?? "user";
			const discovery = discoverAgents(ctx.cwd, scope);
			const agents = discovery.agents;
			const mk = (mode: "single" | "parallel" | "chain") => (results: SingleResult[]): SubagentDetails => ({
				mode,
				agentScope: scope,
				results,
			});

			const emit = (results: SingleResult[], mode: "single" | "parallel" | "chain") => {
				if (!onUpdate) return;
				onUpdate({ content: [{ type: "text", text: summarize(results, mode) }], details: mk(mode)(results) });
			};

			// Count exactly how many modes were requested.
			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			if (Number(hasChain) + Number(hasTasks) + Number(hasSingle) !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Provide exactly one mode (agent+task, tasks[], or chain[]).\nAvailable agents: ${available}`,
						},
					],
					details: mk("single")([]),
				};
			}

			// Security: confirm before running project-local agents.
			if (scope !== "user" && ctx.hasUI) {
				const requested = new Set<string>();
				if (params.chain) params.chain.forEach((s) => requested.add(s.agent));
				if (params.tasks) params.tasks.forEach((t) => requested.add(t.agent));
				if (params.agent) requested.add(params.agent);
				const projectOnes = Array.from(requested)
					.map((n) => agents.find((a) => a.name === n))
					.filter((a): a is AgentConfig => a?.source === "project");
				if (projectOnes.length > 0) {
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${projectOnes.map((a) => a.name).join(", ")}\n` +
							`Source: ${discovery.projectAgentsDir ?? "(unknown)"}\n\n` +
							"Project agents are repo-controlled prompts that can run bash. Only continue for trusted repos.",
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: mk(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
				}
			}

			// --- chain mode ---
			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previous = "";
				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const task = step.task.replace(/\{previous\}/g, previous);
					const r = await runOne(
						ctx.cwd,
						agents,
						step.agent,
						task,
						step.cwd,
						i + 1,
						signal,
						(cur) => emit([...results, cur], "chain"),
					);
					results.push(r);
					emit(results, "chain");
					if (isFailed(r)) {
						return {
							content: [
								{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${resultOutput(r)}` },
							],
							details: mk("chain")(results),
							isError: true,
						};
					}
					previous = finalText(r.messages);
				}
				return {
					content: [
						{ type: "text", text: finalText(results[results.length - 1].messages) || "(no output)" },
					],
					details: mk("chain")(results),
				};
			}

			// --- parallel mode ---
			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS) {
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: mk("parallel")([]),
					};
				}
				const all: SingleResult[] = params.tasks.map((t) => newResult(t.agent, t.task));
				emit(all, "parallel");
				const results = await mapWithConcurrency(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const r = await runOne(
						ctx.cwd,
						agents,
						t.agent,
						t.task,
						t.cwd,
						undefined,
						signal,
						(cur) => {
							all[index] = cur;
							emit(all, "parallel");
						},
					);
					all[index] = r;
					emit(all, "parallel");
					return r;
				});
				const ok = results.filter((r) => !isFailed(r)).length;
				const text = `Parallel: ${ok}/${results.length} succeeded\n\n${results
					.map(
						(r) =>
							`### [${r.agent}] ${isFailed(r) ? "failed" : "completed"}\n\n${resultOutput(r)}`,
					)
					.join("\n\n---\n\n")}`;
				return { content: [{ type: "text", text }], details: mk("parallel")(results) };
			}

			// --- single mode ---
			if (params.agent && params.task) {
				const r = await runOne(
					ctx.cwd,
					agents,
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					(cur) => emit([cur], "single"),
				);
				if (isFailed(r)) {
					return {
						content: [{ type: "text", text: `Agent ${r.stopReason || "failed"}: ${resultOutput(r)}` }],
						details: mk("single")([r]),
						isError: true,
					};
				}
				return { content: [{ type: "text", text: finalText(r.messages) || "(no output)" }], details: mk("single")([r]) };
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return { content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }], details: mk("single")([]) };
		},
	});
}

// ---- display helpers -------------------------------------------------------

function summarize(results: SingleResult[], mode: "single" | "parallel" | "chain"): string {
	if (mode === "single") {
		const r = results[0];
		if (!r) return "(running...)";
		return finalText(r.messages) || (r.exitCode === -1 ? "(running...)" : "(no output)");
	}
	const running = results.filter((r) => r.exitCode === -1).length;
	const done = results.length - running;
	return `${mode}: ${done}/${results.length} done${running ? `, ${running} running` : ""}...`;
}
