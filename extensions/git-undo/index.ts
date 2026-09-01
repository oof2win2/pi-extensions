/**
 * Git Undo/Redo Extension
 *
 * "Files follow the conversation tree." /undo rewinds the conversation AND
 * restores the working tree to match; /redo replays it.
 *
 *   /undo        - Rewind one exchange (your prompt + the agent's reply):
 *                  the conversation tree is navigated back to the user
 *                  message of that turn, the working tree is restored to the
 *                  pre-turn snapshot, and your prompt text is dropped back
 *                  into the editor so you can edit + resubmit.
 *   /redo        - Re-apply the exchange just undone: navigate forward to the
 *                  abandoned assistant turn and restore its post-turn files.
 *   /undolist    - Show snapshot / redo-stack counts.
 *   /undoclear   - Drop the current session's undo/redo tracking from memory.
 *
 * Design (the short version)
 * --------------------------
 * Snapshots are git *tree* objects captured by staging the whole working tree
 * into a TEMPORARY index (GIT_INDEX_FILE) and running `git write-tree`. The
 * user's real index is never touched by capture. Restore uses `read-tree` +
 * `checkout-index -a -f` + `git clean -fd` (which removes exactly the files
 * created since the snapshot, since the snapshot captured every non-ignored
 * file via `add -A`; ignored files like node_modules are never touched).
 *
 * Snapshots are keyed to session leaf ids (the end-of-turn assistant message),
 * captured at `agent_end`. Read-only turns (no write/edit/bash tool ran) skip
 * the git work and alias to the previous snapshot. Because the key is the leaf
 * at capture time, undo navigates to the user message U_n and restores
 * snapshot[U_n.parentId] — which is exactly that leaf.
 *
 * Conversation rewind uses `ctx.navigateTree`. Navigating to a user message
 * makes its text re-appear in the editor (pi's built-in behavior), which is
 * the whole point: undo lands you at an editable prompt.
 *
 * State is persisted to the session as `git-undo:snapshot` / `git-undo:redo`
 * custom entries and rebuilt on session_start, so it survives /reload,
 * /resume, and /fork.
 *
 * Important behaviors / limitations
 * - /undo and /redo are HARD-BLOCKED while the agent is streaming (commands
 *   otherwise run immediately, even mid-edit, which would corrupt the tree).
 * - Snapshots are NOT pinned with git refs, so `git gc` may prune them after
 *   ~2 weeks (gc.pruneExpire default). If a snapshot is missing, /undo //redo
 *   refuse rather than leaving files out of sync with the conversation. To
 *   extend the grace period: `git config gc.pruneExpire 1.month.ago`.
 * - Restore rewrites the real git index to match the restored tree.
 * - Submodule contents are not recursed (git add -A default).
 * - Only write/edit/bash turns are considered file-mutating for the
 *   read-only-skip optimization; custom tools that write files won't trigger a
 *   snapshot, so their turns would be mis-aliased (avoid relying on undo across
 *   such turns).
 * - /undo is refused while there are queued steering/follow-up messages: pi
 *   exposes no API to clear them, and letting them fire onto a rewound branch
 *   would be chaotic.
 */

import { spawn } from "node:child_process"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

// Sentinel key for the pre-first-turn (root) snapshot.
const ROOT_KEY = "__root__"

let toplevel: string | null = null
// leafId (or ROOT_KEY) -> git tree SHA
let snapshots = new Map<string, string>()
// Most recent captured tree SHA (used to alias read-only turns).
let lastTree: string | undefined
// Stack of abandoned assistant leaves that /redo can re-activate.
let redoTargets: string[] = []
// Set by tool_result for write/edit/bash; read by agent_end.
let filesChangedThisTurn = false

/** Run a git command. `env` is merged over process.env (for GIT_INDEX_FILE). */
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
 * Capture the full working tree (tracked + untracked, excluding gitignored) as
 * a tree object using a TEMPORARY index, so the real index is untouched.
 * Returns the tree SHA, or null on failure. Not pinned (see header).
 */
async function snapshotTree(): Promise<string | null> {
	if (!toplevel) return null
	const tmpIndex = `${toplevel}/.git/pi-undo-${process.pid}-${Date.now()}-${Math.random()
		.toString(36)
		.slice(2)}.idx`
	const env = { GIT_INDEX_FILE: tmpIndex }
	try {
		await execGit(["add", "-A"], { env })
		const { stdout, code } = await execGit(["write-tree"], { env })
		if (code !== 0) return null
		const tree = stdout.trim()
		return tree || null
	} finally {
		await fsRm(tmpIndex)
	}
}

/** Restore the working tree to exactly match `tree`. */
async function restoreTree(tree: string): Promise<void> {
	if (!toplevel) return
	await execGit(["read-tree", tree])
	await execGit(["checkout-index", "-a", "-f"])
	await execGit(["clean", "-fd"])
}

function fsRm(p: string): Promise<void> {
	return import("node:fs/promises").then((m) => m.rm(p, { force: true }).catch(() => {}))
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content
			.filter((c: any) => c && c.type === "text")
			.map((c: any) => c.text)
			.join("")
	}
	return ""
}

function short(s: string): string {
	return s.slice(0, 8)
}

export default function (pi: ExtensionAPI) {
	const persistSnapshot = (leafId: string, tree: string) => {
		pi.appendEntry("git-undo:snapshot", { leafId, tree })
	}
	const persistRedo = () => {
		pi.appendEntry("git-undo:redo", { targets: [...redoTargets] })
	}

	// --- Rebuild state from session entries + capture a fresh root snapshot ---
	pi.on("session_start", async (_event, ctx) => {
		toplevel = null
		snapshots = new Map()
		redoTargets = []
		lastTree = undefined
		filesChangedThisTurn = false

		if (!(await detectRepo(ctx.cwd))) return

		let lastRedo: string[] | undefined
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue
			if (entry.customType === "git-undo:snapshot") {
				const d = entry.data as { leafId?: string; tree?: string } | undefined
				if (d?.leafId && d?.tree) snapshots.set(d.leafId, d.tree)
			} else if (entry.customType === "git-undo:redo") {
				const d = entry.data as { targets?: string[] } | undefined
				if (Array.isArray(d?.targets)) lastRedo = d.targets
			}
		}
		if (lastRedo) redoTargets = [...lastRedo]
		lastTree = [...snapshots.values()].pop()

		// Fresh baseline for "before the first turn" (undo target of turn 1).
		const rootTree = await snapshotTree()
		if (rootTree) {
			snapshots.set(ROOT_KEY, rootTree)
			lastTree = rootTree
		}
	})

	// --- New turn: reset the dirty flag and invalidate redo history ---
	pi.on("agent_start", async () => {
		filesChangedThisTurn = false
		if (redoTargets.length > 0) {
			redoTargets = []
			persistRedo()
		}
	})

	// --- Track whether this turn mutated files (for the read-only skip) ---
	pi.on("tool_result", async (event: any) => {
		const name: string = event.toolName
		if (name === "write" || name === "edit" || name === "bash") {
			filesChangedThisTurn = true
		}
	})

	// --- Capture a post-turn snapshot keyed to the turn's leaf ---
	pi.on("agent_end", async (_event, ctx) => {
		if (!toplevel) return
		const leafId = ctx.sessionManager.getLeafId()
		if (!leafId) return

		let tree: string | undefined
		if (filesChangedThisTurn) {
			tree = (await snapshotTree()) ?? undefined
			if (tree) lastTree = tree
		} else {
			// Read-only turn: alias to the previous snapshot (same files).
			tree = lastTree
			if (!tree) {
				// No baseline yet — capture now as a fallback.
				tree = (await snapshotTree()) ?? undefined
				if (tree) lastTree = tree
			}
		}
		if (tree) {
			snapshots.set(leafId, tree)
			persistSnapshot(leafId, tree)
		}
	})

	// --- Opt-in file restore when /fork-ing from a checkpoint ---
	pi.on("session_before_fork", async (event: any, ctx) => {
		if (!ctx.hasUI) return // non-interactive: silent no-op
		if (!toplevel && !(await detectRepo(ctx.cwd))) return

		// Resolve the snapshot key: try the entry, then its parent.
		const candidates: string[] = [event.entryId]
		const entry = ctx.sessionManager.getEntry(event.entryId)
		if (entry?.parentId) candidates.push(entry.parentId)
		candidates.push(ROOT_KEY)
		const key = candidates.find((c) => snapshots.has(c))
		if (!key) return // no snapshot -> no-op (Q7)
		const stored = snapshots.get(key)
		if (!stored) return

		// Only prompt if restoring would actually change files (Q7-C).
		const currentTree = await snapshotTree()
		if (!currentTree || currentTree === stored) return

		const ok = await ctx.ui.confirm(
			"Restore files?",
			"Fork from this checkpoint — restore the working tree to it?",
		)
		if (!ok) return
		await restoreTree(stored)
		ctx.ui.notify("Restored working tree to checkpoint", "info")
	})

	// ============================ commands ============================

	pi.registerCommand("undo", {
		description: "Rewind one exchange (conversation + files) and restore the prompt to the editor",
		handler: async (_args, ctx) => {
			if (!ctx.isIdle()) {
				ctx.ui.notify("Agent is still working — wait for it to finish before /undo", "warning")
				return
			}
			if (!toplevel && !(await detectRepo(ctx.cwd))) {
				ctx.ui.notify("Not in a git repository", "warning")
				return
			}
			if (ctx.hasPendingMessages()) {
				// pi exposes no clearQueue API to extensions; refuse rather than
				// let queued messages fire onto a rewound branch.
				ctx.ui.notify("You have queued messages — clear them before /undo", "warning")
				return
			}

			// Find the user message that started the last turn (U_n).
			const branch = ctx.sessionManager.getBranch()
			let userEntry: any
			for (let i = branch.length - 1; i >= 0; i--) {
				const e = branch[i] as any
				if (e.type === "message" && e.message?.role === "user") {
					userEntry = e
					break
				}
			}
			if (!userEntry) {
				ctx.ui.notify("Nothing to undo", "info")
				return
			}

			const restoreKey = userEntry.parentId ?? ROOT_KEY
			if (!snapshots.has(restoreKey)) {
				ctx.ui.notify(
					"Can't undo — file snapshot for this turn is missing (expired or predates git-undo). Use /tree for a conversation-only rewind.",
					"warning",
				)
				return
			}

			// Capture the current (post-turn) files as the redo target.
			const leafId = ctx.sessionManager.getLeafId()
			if (leafId) {
				const postTree = await snapshotTree()
				if (postTree) {
					snapshots.set(leafId, postTree)
					lastTree = postTree
				}
			}

			// Remember any in-progress editor draft so we can notify if we overwrite it.
			const draft = ctx.ui.getEditorText()

			// Rewind the conversation (navigate to U_n -> leaf becomes U_n.parentId).
			const res = await ctx.navigateTree(userEntry.id, { summarize: false })
			if (res?.cancelled) {
				ctx.ui.notify("Undo cancelled", "info")
				return
			}

			// Restore the working tree to the pre-turn snapshot.
			await restoreTree(snapshots.get(restoreKey)!)

			// Force the prompt back into the editor (pi only auto-fills it when empty).
			const promptText = extractText(userEntry.message?.content)
			ctx.ui.setEditorText(promptText)
			if (draft.trim() && draft !== promptText) {
				ctx.ui.notify("Replaced your editor draft with the undoed prompt", "info")
			}

			if (leafId) {
				redoTargets.push(leafId)
				persistRedo()
			}
			ctx.ui.notify(
				`Undid turn — prompt restored to editor (snapshot ${short(snapshots.get(restoreKey)!)})`,
				"info",
			)
		},
	})

	pi.registerCommand("redo", {
		description: "Re-apply the exchange just undone by /undo",
		handler: async (_args, ctx) => {
			if (!ctx.isIdle()) {
				ctx.ui.notify("Agent is still working — wait for it to finish before /redo", "warning")
				return
			}
			if (!toplevel && !(await detectRepo(ctx.cwd))) {
				ctx.ui.notify("Not in a git repository", "warning")
				return
			}
			if (ctx.hasPendingMessages()) {
				ctx.ui.notify("You have queued messages — clear them before /redo", "warning")
				return
			}
			if (redoTargets.length === 0) {
				ctx.ui.notify("Nothing to redo", "info")
				return
			}

			const target = redoTargets[redoTargets.length - 1]
			if (!snapshots.has(target)) {
				ctx.ui.notify(
					"Can't redo — file snapshot for this turn is missing (expired or predates git-undo).",
					"warning",
				)
				redoTargets.pop()
				persistRedo()
				return
			}

			// Re-activate the abandoned assistant branch.
			const res = await ctx.navigateTree(target, { summarize: false })
			if (res?.cancelled) {
				ctx.ui.notify("Redo cancelled", "info")
				return
			}

			// The prompt is "re-submitted" in the restored branch — clear the editor.
			ctx.ui.setEditorText("")
			await restoreTree(snapshots.get(target)!)

			redoTargets.pop()
			persistRedo()
			ctx.ui.notify(`Redid turn (snapshot ${short(snapshots.get(target)!)})`, "info")
		},
	})

	pi.registerCommand("undolist", {
		description: "Show git-undo snapshot / redo-stack counts",
		handler: async (_args, ctx) => {
			if (!toplevel && !(await detectRepo(ctx.cwd))) {
				ctx.ui.notify("Not in a git repository", "warning")
				return
			}
			ctx.ui.notify(
				`snapshots: ${snapshots.size} (incl. root)  redo stack: ${redoTargets.length}`,
				"info",
			)
		},
	})

	pi.registerCommand("undoclear", {
		description: "Drop the current session's undo/redo tracking from memory",
		handler: async (_args, ctx) => {
			const n = snapshots.size
			snapshots = new Map()
			redoTargets = []
			lastTree = undefined
			// Re-establish a root baseline so turn 1 stays undoable.
			if (toplevel || (await detectRepo(ctx.cwd))) {
				const rootTree = await snapshotTree()
				if (rootTree) {
					snapshots.set(ROOT_KEY, rootTree)
					lastTree = rootTree
				}
			}
			persistRedo()
			ctx.ui.notify(
				`Cleared ${n} snapshot(s) from tracking (git objects not force-pruned)`,
				"info",
			)
		},
	})
}
