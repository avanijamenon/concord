# Concord

A shared project base that warns AI coding sessions, while they work, when their work duplicates or
clashes with a teammate's. See `Concord — Product Spec & Design Doc.pdf` for the product spec.

## What's here (v0: thin end-to-end slice)

| Package | What it does |
| --- | --- |
| `packages/shared` | Types shared by connector and server (work cards, alerts, check results) |
| `packages/server` | Fastify API, Postgres + pgvector work graph, matcher (retrieve → judge → route), alert delivery |
| `packages/connector` | Claude Code connector: `concord-hook` (SessionStart, UserPromptSubmit, Pre/PostToolUse, Stop) and `concord-mcp` (MCP tools) |
| `examples/demo-app` | Tiny shop backend wired to Concord, for replaying the spec's scenarios |
| `scripts/e2e.ts` | Replays scenarios 1–5 plus privacy checks through the real hook binary and MCP server |

## Running it

```bash
brew services start postgresql@17   # Postgres 17 + pgvector, installed via Homebrew
npm install
npm run db:setup                    # apply schema
npm run seed                        # demo project + members ana, ben, cara, dev → .concord-local/tokens.json
npm run server                      # http://127.0.0.1:4317 (first start downloads the ~25 MB embedding model)
npm test                            # judge/router unit tests
npm run e2e                         # scenario replay (wipes demo-project data)
```

To try it in a real Claude Code session, run `claude` inside `examples/demo-app` with one member's token
from `.concord-local/tokens.json` in `CONCORD_TOKEN`. Use a different member's token in a second terminal
to play a teammate.

## Deviations from the spec in v0 (no model keys yet)

- **Work cards are written by the session's own agent** through `concord_update_card`, prompted by the
  SessionStart/UserPromptSubmit hooks. There is no separate local summarizer yet. The transcript still never leaves.
- **The judge is rule-based** (`RulesJudge` in `packages/server/src/judge.ts`), behind a `Judge` interface for a
  later `ClaudeJudge`. Shared contracts are checked first: remove/replace → *contradicts*, rename/modify →
  *depends on*. Then goal-embedding similarity plus area overlap → *duplicate*, then file/area overlap → *same area*.
- **Contract changes carry a kind** (`add | modify | rename | remove | replace`, optional `to`), so the rules can
  tell a quiet rename (Info) from a breaking replacement (Conflict).
- **Embeddings are local** (all-MiniLM-L6-v2 via transformers.js) and computed server-side from card goals only.
- **The MCP tools take a `session_id`** because an MCP server can't see the Claude Code session id. The SessionStart
  briefing gives the agent its id.
- **Project memory** comes from `POST /v1/memory` and from cards that reach `merged`. There is no GitHub app yet.
- **Project root** is set by a `.concord.json` marker (else the git root), so paths and areas are comparable across machines.
- Matching runs synchronously on card updates (the rules judge is fast). The doc's async judge queue is for later.

Not built yet: web app (project view, "shared about me" panel), GitHub integration, Codex/Cursor, symbol-level
code facts, feedback-tuned thresholds, snooze/mute.
