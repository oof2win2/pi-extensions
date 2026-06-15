/**
 * Git Undo/Redo Extension
 *
 * Snapshot the working tree before each agent turn, then let the user
 * roll the filesystem back and forward with /undo and /redo.
 *
 *   /undo        - Revert the file changes made during the last agent turn
 *   /redo        - Re-apply the changes just undone by /undo
 *   /undolist    - Show the undo and redo checkpoint stacks
 *   /undoclear   - Wipe both stacks and remove pinned git refs
 *
 * How it works
 * ------------
 * Before every agent turn (`before_agent_start`) the whole working tree is
 * staged into a *temporary* git index (GIT_INDEX_FILE) and written as a tree
 * object with `git write-tree`. The user's real index is never touched. Each
 * tree is pinned with `git update-ref refs/pi-undo/<sha>` so `git gc` cannot
 * prune it mid-session.
 *
 * /undo snapshots the *current* live state (post-turn) onto the redo stack,
 * pops the last pre-turn checkpoint off the undo stack, and restores the
 * working tree to that exact tree via `git read-tree` + `checkout-index` +
 * `git clean -fd`. /redo is the mirror operation.
 *
 * Checkpoint stacks are persisted to the session as `git-undo:state` custom
 * entries and rebuilt on session_start, so they survive /reload, /resume, and
 * /fork. Because the trees live in the object DB pinned by refs, they survive
 * across sessions too.
 *
 * Caveats
 * - `git clean -fd` removes *untracked* files created since the checkpoint
 *   (it respects .gitignore, so node_modules etc. are safe). This is what makes
 *   undo actually remove files the agent created, but it also removes any
 *   other genuinely untracked file. Run `/undoclear` to drop history cleanly.
 * - restoreTree rewrites the real index to match the restored tree.
 * - Only works inside a git repository.
 */

import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

let toplevel: string | null = null
// Trees the user can undo TO, oldest first; last element = state right before
// the most recent agent turn.
let past: string[] = []
// Trees the user can redo TO, most recent first.
let future: string[] = []

/**
 * Run a git command. `env` is merged on top of process.env so callers can set
 * GIT_INDEX_FILE without disturbing the user's real index.
 */
function execGit(
	args: string[],
	opts?: { cwd?: string; env?: Record<string, string> },
): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolve) => {
		const proc = spawn("git", args, {
			cwd: opts?.cwd ?? toplevel ?? undefined,
			stdio: ["ignore", "pipe", "pipe"],
			env: opts?.env ? { ...process.env, ...opts.env } : process.env,
		})
		let stdout = ""
		let stderr = ""
		proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()))
		proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()))
		proc.on("close", (code) => resolve({ stdout, stderr, code: code ?? 0 }))
		proc.on("error", () => resolve({ stdout, stderr, code: 1 }))
	})
}

async function detectRepo(cwd: string): Promise<boolean> {
	const { stdout, code } = await execGit(["rev-parse", "--show-toplevel"], { cwd })
	if (code !== 0) {
		toplevel = null
		return false
	}
	toplevel = stdout.trim()
	return true
}

/**
 * Capture the full working tree (tracked + untracked, ignoring gitignored
 * files) as a tree object without touching the real index. Returns the tree
 * SHA, or null if git is unavailable.
 */
async function snapshotTree(): Promise<string | null> {
	if (!toplevel) return null
	const tmpIndex = path.join(
		os.tmpdir(),
		`pi-undo-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.idx`,
	)
	const env = { GIT_INDEX_FILE: tmpIndex }
	try {
		// Start from an empty temp index; add -A stages every file relative to it.
		await execGit(["add", "-A"], { env })
		const { stdout, code } = await execGit(["write-tree"], { env })
		if (code !== 0) return null
		const tree = stdout.trim()
		if (!tree) return null
		// Pin the tree so gc can't prune it before /undo or /redo uses it.
		await execGit(["update-ref", `refs/pi-undo/${tree}`, tree])
		return tree
	} finally {
		await fs.promises.rm(tmpIndex, { force: true })
	}
}

/**
 * Restore the working tree to exactly match `tree`: tracked files are forced
 * to the snapshot content, and untracked files/dirs created afterwards are
 * removed (respecting .gitignore).
 */
async function restoreTree(tree: string): Promise<void> {
	if (!toplevel) return
	await execGit(["read-tree", tree])
	await execGit(["checkout-index", "-a", "-f"])
	await execGit(["clean", "-fd"])
}

function shortHash(sha: string): string {
	return sha.slice(0, 8)
}

export default function (pi: ExtensionAPI) {
	const persist = () => {
		pi.appendEntry("git-undo:state", { past: [...past], future: [...future], toplevel })
	}

	pi.on("session_start", async (_event, ctx) => {
		// Reset, then re-detect repo, then replay the last persisted state.
		toplevel = null
		past = []
		future = []
		await detectRepo(ctx.cwd)

		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue
			if (entry.customType !== "git-undo:state") continue
			const data = entry.data as { past?: string[]; future?: string[] } | undefined
			if (data?.past) past = [...data.past]
			if (data?.future) future = [...data.future]
		}
	})

	// Snapshot the pre-turn state before the agent makes any file changes.
	pi.on("before_agent_start", async (_event, ctx) => {
		if (!(await detectRepo(ctx.cwd))) return
		const tree = await snapshotTree()
		if (!tree) return
		// Dedupe: don't push identical trees (e.g. a turn that changed nothing).
		if (past.length === 0 || past[past.length - 1] !== tree) {
			past.push(tree)
		}
		// Any new agent activity invalidates redo history.
		future = []
		persist()
	})

	pi.registerCommand("undo", {
		description: "Undo the last agent turn's file changes via git",
		handler: async (_args, ctx) => {
			if (!(await detectRepo(ctx.cwd))) {
				ctx.ui.notify("Not in a git repository", "warning")
				return
			}
			if (past.length === 0) {
				ctx.ui.notify("Nothing to undo", "info")
				return
			}

			const top = past[past.length - 1]
			const current = await snapshotTree()
			if (current && current === top) {
				ctx.ui.notify("Nothing to undo (no changes since last checkpoint)", "info")
				return
			}

			// Save the live (post-turn) state for redo, then restore pre-turn state.
			if (current) future.push(current)
			past.pop()
			await restoreTree(top)
			persist()
			ctx.ui.notify(
				`Undid changes — restored ${shortHash(top)} (${past.length} checkpoint(s) left, ${future.length} redo)`,
				"info",
			)
		},
	})

	pi.registerCommand("redo", {
		description: "Redo changes that were undone by /undo",
		handler: async (_args, ctx) => {
			if (!(await detectRepo(ctx.cwd))) {
				ctx.ui.notify("Not in a git repository", "warning")
				return
			}
			if (future.length === 0) {
				ctx.ui.notify("Nothing to redo", "info")
				return
			}

			const target = future[future.length - 1]
			const current = await snapshotTree()
			// Re-add the current (pre-redo) state so /undo can come back here.
			if (current) past.push(current)
			future.pop()
			await restoreTree(target)
			persist()
			ctx.ui.notify(`Redid changes — restored ${shortHash(target)} (${future.length} redo left)`, "info")
		},
	})

	pi.registerCommand("undolist", {
		description: "Show the git undo/redo checkpoint stacks",
		handler: async (_args, ctx) => {
			if (!(await detectRepo(ctx.cwd))) {
				ctx.ui.notify("Not in a git repository", "warning")
				return
			}
			const lines: string[] = []
			lines.push(`undo stack (${past.length}):`)
			if (past.length === 0) {
				lines.push("  (empty)")
			} else {
				for (let i = past.length - 1; i >= 0; i--) {
					lines.push(`  ${shortHash(past[i])}${i === past.length - 1 ? "  <- latest" : ""}`)
				}
			}
			lines.push(`redo stack (${future.length}):`)
			if (future.length === 0) {
				lines.push("  (empty)")
			} else {
				for (let i = future.length - 1; i >= 0; i--) {
					lines.push(`  ${shortHash(future[i])}${i === future.length - 1 ? "  <- next redo" : ""}`)
				}
			}
			// notify handles multi-line strings in TUI mode.
			if (ctx.hasUI) {
				ctx.ui.notify(lines.join("\n"), "info")
			}
		},
	})

	pi.registerCommand("undoclear", {
		description: "Clear all undo/redo checkpoints and remove pinned git refs",
		handler: async (_args, ctx) => {
			const all = [...past, ...future]
			past = []
			future = []
			persist()
			// Best-effort cleanup of the refs we pinned.
			for (const tree of all) {
				await execGit(["update-ref", "-d", `refs/pi-undo/${tree}`])
			}
			ctx.ui.notify(`Cleared ${all.length} checkpoint(s)`, "info")
		},
	})
}
