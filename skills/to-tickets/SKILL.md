---
name: to-tickets
description: Break a plan, spec, or the current conversation into standalone, reference-shaped implementation tickets with explicit dependencies, acceptance criteria, and tracker relationships.
disable-model-invocation: true
---

# To Tickets

Break a plan, spec, or conversation into **tracer-bullet tickets**: each ticket owns one narrow, complete, independently verifiable outcome and declares the tickets that block it.

The issue tracker and triage label vocabulary should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

## Reference-driven ticket style

When the user names an exemplar issue (for example, `ASA-791`) or asks for tickets similar to existing work, use the tracker as the source of truth for the shape and conventions:

1. Fetch the exemplar's complete body, comments, metadata, labels, project/milestone, attachments, and native relations.
2. Read its direct blockers, issues it blocks, and `relatedTo` issues. For a large graph, read enough adjacent issues in the same project/milestone to establish the common pattern, then stop.
3. Extract stable conventions: title voice and granularity, section order, terminology, depth of requirements, acceptance-criterion style, testing expectations, delivery notes, links/attachments, project/milestone, priority, and readiness label.
4. Apply those conventions to the new work without copying exemplar-specific facts, stale statuses, assignees, IDs, or unrelated scope. Resolve every new ticket's actual project, milestone, priority, label, and references from the current tracker/repository.

The common implementation-ready shape in the ASA-791 family is:

- an imperative, outcome-oriented title;
- `## Goal` — one concrete user-visible or system outcome and why it matters;
- `## Context` — current behavior, relevant architectural seam, and the user need, understandable without chat history;
- `## Dependencies` — exact blocker issues and the interface or artifact each supplies, or `None`;
- `## Implementation requirements` — required behavior, data flow, state/validation/permissions, and relevant idempotency, concurrency, migration, compatibility, or failure rules;
- `## Acceptance criteria` — observable success and relevant failure/recovery behavior as checkboxes;
- `## Testing` — the highest practical test seam and concrete scenarios;
- `## Out of scope` — adjacent work this ticket must not absorb;
- `## References` — canonical product/architecture/operations/repository sources;
- `## Delivery notes` — readiness, milestone, and established verification/checkpoint conventions.

Use the same shape for local ticket files where practical. A `## Parent` section is optional and belongs only when a real parent issue exists; do not manufacture parent issues for grouping.

When the tracker supports native issue/document references, use the same native reference style as the exemplar (for example, Linear issue embeds) instead of guessing opaque IDs. Attach canonical repository or design references when they are materially relevant and the tracker supports attachments.

## Process

### 1. Gather context

Work from whatever is already in the conversation. If the user passes a spec path, issue number/URL, or exemplar as an argument, fetch and read its full body and comments. For an existing issue, also inspect its metadata and native relations before deciding whether it is a parent, blocker, or style reference. Do not modify the source issue.

If a reference issue is unavailable, say so and continue only if the requested format can be established from other supplied material; do not invent tracker conventions.

### 2. Explore the codebase and tracker

If you have not already explored the codebase, inspect the relevant current behavior, domain glossary, ADRs, architecture records, tests, and build/check commands. Name stable modules or seams in ticket context when useful, but avoid brittle file paths.

For a real tracker, inspect the target team, statuses, labels, project/milestones, issue templates, and existing same-name issues before drafting or publishing. Reuse current vocabulary and conventions. Search before creating so retries do not create duplicates.

Look for a small prefactor or shared contract that makes the vertical slices independently implementable. Make that a blocker only when it is a genuine deliverable; do not create generic foundation, testing, or coordination tickets.

### 3. Draft vertical slices

Break the work into tracer bullets.

<vertical-slice-rules>

- Each slice cuts a narrow but COMPLETE path through every relevant layer (schema, API, UI, worker, and tests), not a horizontal layer-only task.
- A completed slice is demoable or verifiable on its own and has one primary outcome.
- Each slice is small enough for one implementer in roughly half a day to three engineering days and one fresh context window.
- Tests intrinsic to a slice stay with that slice; do not create a generic follow-up testing ticket.
- Shared schemas, contracts, protocols, or migrations precede their consumers and are explicit blockers.
- Distinct readiness types, independent owners, deployable outcomes, or unrelated acceptance criteria should be split.

</vertical-slice-rules>

Wide refactors are the exception. For one mechanical change with a broad blast radius, use expand–contract: add the new form, migrate callers in independently green batches, then remove the old form after every caller has moved. Make each batch and the final contract step a ticket, with real blocking edges. If batches cannot stay green alone, use an integration-and-verify ticket as the explicit convergence point.

For each ticket, write the full reference-shaped body, not just a short summary. Acceptance criteria must be externally verifiable and include relevant authorization/validation, persistence/idempotency/concurrency, migration/compatibility, and failure/recovery behavior. Testing must name concrete scenarios and the highest useful seam. Keep implementation details decision-rich but avoid stale paths and code snippets unless a prototype establishes a contract more precisely than prose.

Give each ticket its **blocking edges**: only tickets that genuinely gate its start. Preserve a dependency order that allows the frontier to be worked in parallel. Include both the prose `Dependencies` section and native tracker relationships when the tracker supports them.

### 4. Quiz the user

Present the proposed breakdown as a numbered list. For each ticket, show:

- **Title**
- **Blocked by**
- **What it delivers**

Ask whether the granularity, blocking edges, and merge/split decisions are correct. Iterate until the user approves the breakdown. Do not publish unapproved tickets through the configured tracker.

### 5. Publish the approved tickets

Publish blockers first and maintain a creation ledger from intended ticket key to returned tracker identifier. Verify each created ticket before using its identifier for downstream relationships. If a create fails, retry only that ticket after correcting the cause; do not duplicate successful creates.

- **Local files** → write one file per ticket under `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01` in dependency order. Start each file with `# <NN>: <Ticket title>`. Each file must contain the full reference-shaped body and list blocker numbers/titles in `## Dependencies` and `**Blocked by**`; never combine tickets into one file.
- **A real issue tracker (GitHub, Linear, …)** → create one issue per ticket in dependency order. Set the team/project/milestone, priority, and readiness label according to the calibrated tracker conventions. Use native blocking/related/sub-issue relationships where supported, and retain exact dependency references in the description. Apply `ready-for-agent` only to implementation-ready tickets; use the workspace's human-work or decision label when appropriate.

Work the frontier: a ticket is eligible to start only when every blocker is complete. Do not close, rewrite, relabel, or otherwise modify a parent, exemplar, or source issue.

## Reference-shaped ticket template

Use this body for each ticket, adapting or omitting only sections that are genuinely irrelevant. Keep links and issue references exact and native to the tracker where possible.

<issue-template>

## Parent

Include only when this ticket is a genuine child of an existing parent issue.

## Goal

One concrete outcome and why it matters.

## Context

Current behavior, relevant architectural seam, and user need. Include the exact issue/document references that make the context understandable.

## Dependencies

Exact blocker issues and what each supplies, or `None`.

## Implementation requirements

- Required behavior and data flow.
- Inputs, outputs, state transitions, validation, and permissions.
- Public API, schema, event, manifest, or type changes when relevant.
- Idempotency, concurrency, migration, compatibility, and failure behavior when relevant.

## Acceptance criteria

- [ ] Observable successful behavior.
- [ ] Relevant failure and recovery behavior.
- [ ] Authorization and validation behavior when relevant.
- [ ] Persistence, idempotency, concurrency, migration, or compatibility behavior when relevant.

## Testing

Concrete scenarios at the highest practical seam: API/integration, browser end-to-end, contract/conformance, migration, performance, or manual qualitative validation.

## Out of scope

Adjacent behavior this ticket must not absorb.

## References

Canonical product, architecture, operations, repository, or prototype references.

## Delivery notes

Readiness, milestone, and established checkpoint/verification commands or conventions.

</issue-template>

## Examples

### Reference-calibrated issue

Use the exemplar and its neighbors to determine the facts; the following shows the expected shape and level of specificity. It is illustrative, not a reason to copy ASA-specific scope into unrelated work.

```markdown
## Goal

An interrupted campaign scheduler resumes from durable state without starting duplicate ticket activations or starving a runnable campaign.

## Context

The existing fair scheduler selects eligible claimed tickets, but a worker restart can lose its service cursor or leave an activation ambiguous. ASA-791 supplies the scheduling and slot-accounting behavior; this ticket adds restart convergence at the same durable boundary.

## Dependencies

- ASA-791 — supplies fair global scheduling, slot accounting, and eligible-ticket dispatch.

## Implementation requirements

- Persist and recover the scheduler cursor and in-flight activation identity.
- Reconcile ambiguous activations against authoritative sandbox and ticket state before dispatching more work.
- Make duplicate wakes and restart retries converge on one logical activation.
- Preserve claims while releasing capacity for work that is blocked or awaiting attention.

## Acceptance criteria

- [ ] A restart resumes fair scheduling from durable state without duplicating an activation.
- [ ] Duplicate wake delivery and replayed completion settle to one logical outcome.
- [ ] An ambiguous external state fails closed with an actionable attention reason.
- [ ] Recovery tests pass with two scheduler processes and a lost post-success acknowledgement.

## Testing

Exercise PostgreSQL/worker recovery seams for restart before dispatch, after sandbox success, after local acknowledgement, duplicate wakes, cursor recovery, and reappearing blockers.

## Out of scope

Review, CI, merge, and completion-saga recovery, which belong to the separate review/merge recovery slice.

## References

ASA-791, the campaign operations/recovery design, and the repository recovery-drill guidance.

## Delivery notes

- Ready for coding agent.
- Milestone: Indefinite operation and recovery.
- Keep implementation and focused recovery tests in the same checkpoint; run focused checks and the repository-wide check.
```

### Dependency graph to native tracker fields

If the calibrated issue graph is:

```text
ASA-782 ─┐
ASA-788 ─┼─> ASA-791 ─> ASA-809
ASA-790 ─┘
```

Then the ASA-791-shaped ticket should name ASA-782, ASA-788, and ASA-790 in `## Dependencies`, use those exact issues in the tracker's `blockedBy` field, and expose ASA-809 as a `blocks` edge only when that dependent ticket is part of the approved publication. Do not replace these edges with ordering language such as “do this after the scheduler ticket.”

For local files, retain the same headings and add:

```markdown
**Blocked by:** <ticket numbers/titles, or "None (can start immediately)">

**Status:** ready-for-agent
```

Do not include specific file paths or code snippets merely to prescribe an implementation. If a prototype supplies a decision-rich state machine, reducer, schema, or type shape, inline only that compact artifact and say it came from a prototype.
