# Symlink every extension and skill in this repo into ~/.pi/agent/ so pi
# auto-discovers them.
#
#   extensions/<dir>/index.ts   ->  ~/.pi/agent/extensions/<dir>
#   skills/<dir>/SKILL.md       ->  ~/.pi/agent/skills/<dir>
#   skills/<file>.md            ->  ~/.pi/agent/skills/<file>.md
#
# Targets:
#   make install     symlink everything; re-points symlinks already owned by
#                    this repo (e.g. after a move), skips foreign paths
#   make uninstall   remove every symlink this repo owns (current or stale)
#   make reinstall   remove, then re-create the symlinks
#   make list        show linked / stale / pending / conflicting
#
# `link`/`unlink`/`relink` are aliases.
#
# "Owned by this repo" = a symlink whose target lives under REPO_DIR. This
# makes install/uninstall self-healing: moving extensions around inside the
# repo re-points stale links instead of orphans them.

REPO_DIR  := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
AGENT_DIR := $(HOME)/.pi/agent

# --- discovery ---
# Extensions: directories under extensions/ that contain index.ts
EXT_NAMES := $(patsubst $(REPO_DIR)/extensions/%/index.ts,%,$(wildcard $(REPO_DIR)/extensions/*/index.ts))

# Skills as directories: containing SKILL.md
SKILL_DIR_NAMES := $(patsubst $(REPO_DIR)/skills/%/SKILL.md,%,$(wildcard $(REPO_DIR)/skills/*/SKILL.md))

# Skills as single files: skills/*.md at the root (README.md and other docs
# excluded so they are not mistaken for skills)
SKILL_FILE_NAMES := $(filter-out README.md,$(patsubst $(REPO_DIR)/skills/%.md,%,$(wildcard $(REPO_DIR)/skills/*.md)))

# Each item shares the same tail path on both sides; only the base differs
# (REPO_DIR as the real source, AGENT_DIR as the symlink target):
#   extensions/<name>  ->  ~/.pi/agent/extensions/<name>
#   skills/<name>      ->  ~/.pi/agent/skills/<name>
#   skills/<name>.md   ->  ~/.pi/agent/skills/<name>.md
ALL_TAILS := \
	$(addprefix extensions/,$(EXT_NAMES)) \
	$(addprefix skills/,$(SKILL_DIR_NAMES)) \
	$(addprefix skills/,$(addsuffix .md,$(SKILL_FILE_NAMES)))

.PHONY: install link uninstall unlink reinstall relink list

install link:
	@mkdir -p $(AGENT_DIR)/extensions $(AGENT_DIR)/skills
	@echo "linking $(REPO_DIR) -> $(AGENT_DIR)"
	@for tail in $(ALL_TAILS); do \
	  src="$(REPO_DIR)/$$tail"; dst="$(AGENT_DIR)/$$tail"; \
	  cur=""; owned=0; \
	  if [ -L "$$dst" ]; then \
	    cur=`readlink "$$dst"`; \
	    case "$$cur" in "$(REPO_DIR)/"*) owned=1;; esac; \
	  fi; \
	  if [ -L "$$dst" ] && [ "$$cur" = "$$src" ]; then \
	    echo "  ok       $$tail"; \
	  elif [ "$$owned" = "1" ]; then \
	    rm "$$dst"; ln -s "$$src" "$$dst"; echo "  relinked $$tail (was $$cur)"; \
	  elif [ -L "$$dst" ]; then \
	    echo "  skip     $$tail (foreign -> $$cur)"; \
	  elif [ -e "$$dst" ]; then \
	    echo "  skip     $$tail (real path exists, not touching)"; \
	  else \
	    ln -s "$$src" "$$dst"; echo "  linked   $$tail"; \
	  fi; \
	done

uninstall unlink:
	@for tail in $(ALL_TAILS); do \
	  dst="$(AGENT_DIR)/$$tail"; \
	  if [ -L "$$dst" ]; then \
	    cur=`readlink "$$dst"`; \
	    case "$$cur" in "$(REPO_DIR)/"*) rm "$$dst"; echo "  removed  $$tail";; \
	      *) echo "  skip     $$tail (foreign -> $$cur)";; esac; \
	  fi; \
	done

reinstall relink: uninstall install

list:
	@echo "repo:   $(REPO_DIR)"
	@echo "target: $(AGENT_DIR)"
	@for tail in $(ALL_TAILS); do \
	  dst="$(AGENT_DIR)/$$tail"; src="$(REPO_DIR)/$$tail"; \
	  if [ -L "$$dst" ]; then \
	    cur=`readlink "$$dst"`; \
	    if [ "$$cur" = "$$src" ]; then \
	      printf "  [linked]   %s\n" "$$tail"; \
	    else \
	      case "$$cur" in "$(REPO_DIR)/"*) printf "  [stale]    %s\n" "$$tail";; \
	        *) printf "  [conflict] %s\n" "$$tail";; esac; \
	    fi; \
	  elif [ -e "$$dst" ]; then \
	    printf "  [conflict] %s\n" "$$tail"; \
	  else \
	    printf "  [ ]        %s\n" "$$tail"; \
	  fi; \
	done
