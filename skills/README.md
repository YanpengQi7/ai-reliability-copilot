# Claude Code skill: sre-investigator

A prompt for investigating an incident inside Claude Code, with whatever MCP tools you already have connected. It does not need this app or its server. Moved here from [YanpengQi7/sre-investigator](https://github.com/YanpengQi7/sre-investigator).

## Install

From the root of this repo:

```bash
mkdir -p ~/.claude/skills
cp -R skills/sre-investigator ~/.claude/skills/
```

Then run `/sre-investigator` in Claude Code. To use it in one project only, copy it to that project's `.claude/skills/` instead.

## "Read-only" means less here

In this skill, "read-only" is an instruction to the model, and only your Claude Code permissions and MCP credentials can stop a write; the copilot enforces it in code, where [the tool gate](../src/lib/agent/tools.ts) refuses every tool that is not on its read-only list.

It has not been evaluated. The results in this repo are for the copilot.
