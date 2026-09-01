# subagents

Delegate tasks to specialized **subagents** that run in isolated `pi`
subprocesses, so their exploration (grep, read, bash, ...) never pollutes the
main agent's context window. Only the subagent's final answer is returned to
the parent.

> Why isolation matters: a normal `grep` + `read` spree by the main agent dumps
> everything into its context, pushing it toward compaction and degrading focus.
> A subagent does all that spelunking in its own context and hands back just the
> summary.

## Install

This repo's `make install` symlinks `extensions/subagents` into
`~/.pi/agent/extensions/subagents`. The bundled agents are **not** symlinked
automatically — copy or symlink the ones you want:

```sh
mkdir -p ~/.pi/agent/agents
for f in agents/*.md; do
  ln -sf "$(pwd)/$f" ~/.pi/agent/agents/$(basename "$f")
done
```

Then `/reload` in pi (or restart).

A built-in **`general`** agent is always available even with no agent files.

## Tool: `subagent`

Three modes — give exactly one:

| Mode | Params | Example |
|------|--------|---------|
| single | `{ agent, task }` | `subagent({ agent: "scout", task: "find all auth code" })` |
| parallel | `{ tasks: [{agent, task}, ...] }` | search three areas at once |
| chain | `{ chain: [{agent, task}, ...] }` | research → plan → implement |

In **chain** mode, `{previous}` in a step's task is replaced with the prior
agent's final output.

**Other params:**
- `cwd` (single) or per-task `cwd` — working directory for the subagent process.
- `agentScope: "user" | "project" | "both"` (default `"user"`). Set to `"both"`
  to also load project-local agents from `.pi/agents/` (prompts for confirmation
  first, since they are repo-controlled and can run bash).

## Defining agents

Markdown with YAML frontmatter, in `~/.pi/agent/agents/*.md` (user) or
`.pi/agents/*.md` (project, walking up from cwd):

```markdown
---
name: my-agent
description: What this agent does
tools: read, grep, find, ls, bash   # optional; omit for all defaults
model: claude-haiku-4-5             # optional
---

System prompt body goes here.
```

Project agents override user agents with the same name; both override `general`.

## Bundled agents

| Agent | Model | Purpose |
|-------|-------|---------|
| `scout` | Haiku | Fast codebase recon, returns compressed context |
| `researcher` | Sonnet | Deep cross-referenced synthesis |
| `reviewer` | Sonnet | Code review with severity-tagged issues |
| `general` | (default) | Full-capability general-purpose (builtin) |

## How isolation works

Each invocation spawns `pi --mode json -p --no-session`, feeds it the agent's
system prompt via `--append-system-prompt` and the task as the prompt, and
parses the streamed JSON events. The parent's context only ever sees the final
text the subagent produces. The parent's abort signal (Ctrl+C) is propagated to
kill the child.

## Notes / limits

- Parallel mode: max 8 tasks, 4 concurrent.
- Subagent messages are captured for the `details` payload but only the final
  text is returned to the parent model.
- Agents are re-discovered on every call, so you can edit them mid-session.
