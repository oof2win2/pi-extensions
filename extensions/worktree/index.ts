/**
 * Git Worktree Extension
 *
 * Move the current agent session into a git worktree and back.
 * No subprocesses — the same pi session, just redirected.
 *
 * Commands:
 *   /wt <name>              - Create worktree + move session into it
 *   /wt back [--merge]      - Return to main repo (optionally merge branch)
 *   /wt diff                - Show diff of worktree vs main
 *   /wt review              - Apply worktree changes into main repo for editor review
 *   /wt accept [message]    - Commit the reviewed changes, remove worktree
 *   /wt reject              - Revert reviewed changes, re-enter worktree to fix
 *   /wt list                - List all git worktrees
 */

import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

let worktreePath: string | null = null
let worktreeName: string | null = null
let mainRepoRoot: string | null = null
let mainBranch: string | null = null
let reviewWorktreeName: string | null = null
let reviewWorktreePath: string | null = null

function execGit(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolve) => {
		const proc = spawn("git", args, {
			cwd: cwd ?? mainRepoRoot ?? undefined,
			stdio: ["ignore", "pipe", "pipe"],
		})
		let stdout = ""
		let stderr = ""
		proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()))
		proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()))
		proc.on("close", (code) => resolve({ stdout, stderr, code: code ?? 0 }))
		proc.on("error", () => resolve({ stdout, stderr, code: 1 }))
	})
}

function resolvePath(inputPath: string, cwd: string): string {
	if (path.isAbsolute(inputPath)) return inputPath
	return path.resolve(worktreePath ?? cwd, inputPath)
}

function shortPath(p: string): string {
	const home = os.homedir()
	return p.startsWith(home) ? `~${p.slice(home.length)}` : p
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		const { stdout, code } = await execGit(["rev-parse", "--show-toplevel"], ctx.cwd)
		if (code !== 0) return
		mainRepoRoot = stdout.trim()
		mainBranch = (await execGit(["branch", "--show-current"], mainRepoRoot)).stdout.trim() || "main"

		const branch = ctx.sessionManager.getBranch()
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]
			if (entry.type !== "custom") continue

			if (entry.customType === "worktree-review" && !reviewWorktreeName) {
				const data = entry.data as { name: string | null; path: string | null } | undefined
				if (data?.name && data.path) {
					try {
						fs.accessSync(data.path)
						reviewWorktreeName = data.name
						reviewWorktreePath = data.path
					} catch {}
				}
			}

			if (entry.customType === "worktree-state" && !worktreeName) {
				const data = entry.data as { name: string | null; path: string | null } | undefined
				if (data?.name && data.path) {
					try {
						fs.accessSync(data.path)
						worktreeName = data.name
						worktreePath = data.path
					} catch {}
				}
			}
		}

		updateStatusBar(ctx)
	})

	pi.on("tool_call", async (event, _ctx) => {
		if (!worktreePath) return
		const cwd = _ctx.cwd

		if (event.toolName === "bash") {
			if (event.input.command && typeof event.input.command === "string") {
				event.input.command = `cd ${worktreePath}\n${event.input.command}`
			}
		} else if ("path" in event.input && typeof event.input.path === "string") {
			event.input.path = resolvePath(event.input.path, cwd)
		}
	})

	pi.on("before_agent_start", async (_event, _ctx) => {
		if (!worktreePath) return
		return {
			message: {
				customType: "worktree-context",
				content: `You are working in git worktree "${worktreeName}" at ${worktreePath} on branch wt/${worktreeName}. The main repo is at ${mainRepoRoot} on branch ${mainBranch}. All file operations and commands are automatically directed to the worktree.`,
				display: false,
			},
		}
	})

	pi.registerCommand("wt", {
		description: "Git worktree manager: /wt <name>, /wt review, /wt accept, /wt reject, /wt back [--merge], /wt diff, /wt list",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/)
			const sub = parts[0]

			// ── /wt review ────────────────────────────────────────────────
			if (sub === "review") {
				if (!worktreePath) {
					ctx.ui.notify("Not in a worktree", "warning")
					return
				}
				await ctx.waitForIdle()

				// Auto-commit any pending work so we have something to merge
				const { stdout: statusOut } = await execGit(["status", "--porcelain"], worktreePath)
				if (statusOut.trim()) {
					await execGit(["add", "-A"], worktreePath)
					await execGit(["commit", "-m", `worktree: ${worktreeName} (review checkpoint)`], worktreePath)
				}

				const wtBranch = `wt/${worktreeName}`
				const { code, stderr } = await execGit(
					["merge", "--squash", "--no-commit", wtBranch],
					mainRepoRoot!,
				)
				if (code !== 0) {
					ctx.ui.notify(`Failed to apply changes: ${stderr.trim()}`, "error")
					return
				}

				reviewWorktreeName = worktreeName
				reviewWorktreePath = worktreePath
				pi.appendEntry("worktree-review", { name: worktreeName, path: worktreePath })

				worktreePath = null
				worktreeName = null
				pi.appendEntry("worktree-state", { name: null, path: null })

				ctx.ui.notify(
					`Worktree changes applied to main repo (unstaged). Open your editor to review.\n` +
					`/wt accept [message] to commit, or /wt reject to revert and go back.`,
					"info",
				)
				updateStatusBar(ctx)
				return
			}

			// ── /wt accept [message] ──────────────────────────────────────
			if (sub === "accept") {
				if (!reviewWorktreeName) {
					ctx.ui.notify("Nothing to accept. Use /wt review first.", "warning")
					return
				}

				const msg = parts.slice(1).join(" ") || `Merge worktree ${reviewWorktreeName}`
				const { code, stderr } = await execGit(["commit", "-m", msg], mainRepoRoot!)
				if (code !== 0) {
					ctx.ui.notify(`Commit failed: ${stderr.trim()}`, "error")
					return
				}

				reviewWorktreeName = null
				reviewWorktreePath = null
				pi.appendEntry("worktree-review", { name: null, path: null })
				ctx.ui.notify("Changes committed to main.", "info")
				updateStatusBar(ctx)
				return
			}

			// ── /wt reject ────────────────────────────────────────────────
			if (sub === "reject") {
				if (!reviewWorktreeName) {
					ctx.ui.notify("Nothing to reject. Use /wt review first.", "warning")
					return
				}

				await execGit(["reset", "--hard", "HEAD"], mainRepoRoot!)

				worktreeName = reviewWorktreeName
				worktreePath = reviewWorktreePath
				pi.appendEntry("worktree-state", { name: worktreeName, path: worktreePath })

				reviewWorktreeName = null
				reviewWorktreePath = null
				pi.appendEntry("worktree-review", { name: null, path: null })

				ctx.ui.notify(
					`Changes reverted. Back in worktree "${worktreeName}". Tell the agent what to fix.`,
					"info",
				)
				updateStatusBar(ctx)
				return
			}

			// ── /wt back [--merge] ────────────────────────────────────────
			if (sub === "back") {
				if (!worktreePath) {
					ctx.ui.notify("Not in a worktree", "warning")
					return
				}

				const merge = parts.includes("--merge")
				const wtBranch = `wt/${worktreeName}`

				if (merge) {
					await ctx.waitForIdle()

					const { stdout: statusOut } = await execGit(["status", "--porcelain"], worktreePath)
					if (statusOut.trim()) {
						ctx.ui.notify(
							"Uncommitted changes in worktree. Tell the agent to commit first, then /wt back --merge again.",
							"warning",
						)
						return
					}

					const { code, stderr } = await execGit(["merge", wtBranch], mainRepoRoot!)
					if (code !== 0) {
						ctx.ui.notify(`Merge failed: ${stderr.trim()}`, "error")
						return
					}
				}

				pi.appendEntry("worktree-state", { name: null, path: null })
				ctx.ui.notify(
					merge
						? `Merged ${wtBranch} into ${mainBranch}. Back in main repo.`
						: `Back in main repo (${mainBranch}). Branch ${wtBranch} still exists.`,
					"info",
				)
				worktreePath = null
				worktreeName = null
				updateStatusBar(ctx)
				return
			}

			// ── /wt diff ──────────────────────────────────────────────────
			if (sub === "diff") {
				if (!worktreePath) {
					ctx.ui.notify("Not in a worktree", "warning")
					return
				}
				const { stdout: stat } = await execGit(["diff", mainBranch!, "--stat"], worktreePath)
				const { stdout: patch } = await execGit(["diff", mainBranch!], worktreePath)
				const truncated = patch.length > 15000 ? patch.slice(0, 15000) + "\n[...truncated]" : patch
				ctx.ui.notify(`Diff vs ${mainBranch}:\n${stat}\n${truncated}`, "info")
				return
			}

			// ── /wt list ──────────────────────────────────────────────────
			if (sub === "list") {
				if (!mainRepoRoot) {
					ctx.ui.notify("Not in a git repo", "error")
					return
				}
				const { stdout, code } = await execGit(["worktree", "list", "--porcelain"], mainRepoRoot)
				if (code !== 0) {
					ctx.ui.notify("Failed to list worktrees", "error")
					return
				}

				const worktrees: Array<{ wtPath: string; branch: string }> = []
				let cur: Partial<{ wtPath: string; branch: string }> = {}
				for (const line of stdout.split("\n")) {
					if (line.startsWith("worktree ")) {
						if (cur.wtPath) worktrees.push(cur as typeof worktrees[0])
						cur = { wtPath: line.slice(9) }
					} else if (line.startsWith("branch ")) {
						cur.branch = line.slice(7).replace("refs/heads/", "")
					}
				}
				if (cur.wtPath) worktrees.push(cur as typeof worktrees[0])

				const lines = worktrees.map((wt) => {
					const active = wt.wtPath === worktreePath ? " ← active" : ""
					return `  ${shortPath(wt.wtPath)}  [${wt.branch ?? "(detached)"}]${active}`
				})
				ctx.ui.notify(`Worktrees:\n${lines.join("\n")}`, "info")
				return
			}

			// ── /wt <name> ────────────────────────────────────────────────
			const name = sub
			if (!name || name.startsWith("-")) {
				ctx.ui.notify(
					"Usage: /wt <name> | /wt review | /wt accept | /wt reject | /wt back [--merge] | /wt diff | /wt list",
					"info",
				)
				return
			}

			if (worktreePath) {
				ctx.ui.notify(`Already in worktree "${worktreeName}". Use /wt back first.`, "warning")
				return
			}

			if (!mainRepoRoot) {
				ctx.ui.notify("Not in a git repo", "error")
				return
			}

			const branch = `wt/${name}`
			const wtPath = path.join(mainRepoRoot, ".git-worktrees", name)

			const { code: checkCode } = await execGit(["rev-parse", "--git-dir"], wtPath)
			if (checkCode !== 0) {
				const { code, stderr } = await execGit(["worktree", "add", wtPath, "-b", branch, "HEAD"])
				if (code !== 0) {
					ctx.ui.notify(`Failed: ${stderr.trim()}`, "error")
					return
				}
			}

			worktreeName = name
			worktreePath = wtPath
			pi.appendEntry("worktree-state", { name, path: wtPath })
			pi.setSessionName(`wt:${name}`)
			updateStatusBar(ctx)

			ctx.ui.notify(
				`Working in worktree "${name}" (${branch}) at ${shortPath(wtPath)}\nAll commands now run there. Use /wt back to return.`,
				"info",
			)
		},
	})

	function updateStatusBar(ctx: any) {
		if (reviewWorktreeName) {
			ctx.ui.setStatus("worktree", "reviewing changes")
		} else if (worktreeName) {
			ctx.ui.setStatus("worktree", `worktree: ${worktreeName}`)
		} else {
			ctx.ui.setStatus("worktree", undefined)
		}
	}
}
