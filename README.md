# pi-extensions

Personal [pi](https://github.com/earendil-works/pi-coding-agent) extensions and skills.

## Layout

```
extensions/   extension packages, each a directory with index.ts
skills/       skill packages, each a directory with SKILL.md (or a single *.md file)
```

## Install

Symlink everything into `~/.pi/agent/`:

```sh
make install     # symlink all extensions + skills (skips anything already there)
make uninstall   # remove only the symlinks this repo owns
make reinstall   # remove + re-create symlinks (re-points them)
make list        # show linked / pending / conflicting
```

`make link` / `make unlink` / `make relink` are aliases.

Symlinks use absolute paths, so `make` works from any directory. `install`
never clobbers a real path or a symlink it does not own; `uninstall` only
removes symlinks whose target points back into this repo.

## Adding an extension

Create `extensions/<name>/index.ts` exporting a default factory:

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  // ...
}
```

## Adding a skill

Either a directory with `SKILL.md` (`skills/<name>/SKILL.md`) or a single
file (`skills/<name>.md`). Frontmatter requires `name` and `description`:

```markdown
---
name: my-skill
description: What this skill does and when to use it. Be specific.
---

# My Skill

Instructions and references here. Use relative paths for any bundled assets.
```

Then `make install` (or `/reload` if pi is already running).
