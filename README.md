# Concord

A shared project base that warns AI coding sessions, while they work, when their work duplicates or
clashes with a teammate's. See `Concord — Product Spec & Design Doc.pdf` for the product spec.

## Demo

![Ben's Claude Code session hears that Ana is already building the same feature, then that she merged it](docs/media/concord-demo.gif)

The full 43-second version with narration is [docs/media/concord-demo.mp4](docs/media/concord-demo.mp4). Its source (a
[HyperFrames](https://hyperframes.heygen.com) project) is in `docs/demo-video`. Names, PR numbers and times are illustrative;
Concord's messages are its real output.

<sub>Sound effects: "Keyboard Typing Sounds" by crz1990 (<a href="https://freesound.org/people/crz1990/sounds/135872">Freesound</a>)
and "Bubble Pop - High Pitched Short" by elmasmalo1 (<a href="https://freesound.org/people/elmasmalo1/sounds/377020">Freesound</a>),
both licensed <a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a>. Narration generated with Kokoro.</sub>

## What's here (v0: thin end-to-end slice)

| Package | What it does |
| --- | --- |
| `packages/shared` | Types shared by connector and server (work cards, alerts, check results) |
| `packages/server` | Fastify API, Postgres + pgvector work graph, matcher (retrieve → judge → route), alert delivery |
| `packages/cli` | The `concord` CLI: account commands, `init`, `setup claude-code`, and the Claude Code connector (`concord hook`, `concord mcp`). Bundled into one file by `npm run build` |
| `plugins/concord` | Claude Code plugin: the same bundle, wired as hooks + MCP server (the repo root is its marketplace) |
| `examples/demo-app` | Tiny shop backend wired to Concord, for replaying the spec's scenarios |
| `scripts/e2e.ts` | Replays scenarios 1–5 plus privacy checks through the real hook binary and MCP server |
| `scripts/github-e2e.ts` | Tests the GitHub App integration (linking, webhooks, reverts) against a fake GitHub |
| `scripts/github-register.ts` | Registers a Concord GitHub App through GitHub's manifest flow |

## Using Concord on a team

A team needs a Concord server everyone can reach: [docs/deploy.md](docs/deploy.md) sets one up on Fly.io with a
Neon database. Each person needs Node 20+ and the `concord` CLI (until it's published to npm, run `npm run build` here and use
`node packages/cli/dist/concord.mjs`, or `npm link -w @concord/cli`).

```bash
# whoever sets it up, inside the repository
concord project create acme-web  # sign in with GitHub; writes .concord.json — commit it
concord invite                                                     # prints a one-time code per teammate

# each teammate
concord join <invite-code>       # sign in with GitHub
concord setup claude-code        # or: /plugin marketplace add avanijamenon/concord, then /plugin install concord@concord
concord status                   # check what Concord sees from this directory

# the same person on another computer
concord login                    # sign in with GitHub; covers every project your username is a member of
concord devices                  # see your signed-in devices; `concord devices revoke <name>` for a lost one

# anyone, any time
concord open                     # web page: everything Concord shares about you; hide, edit or make private
```

- **Per-user install, per-repo opt-in.** The hooks and MCP server are installed once per user, by
  `concord setup claude-code` or the plugin. They do nothing in a repository without a `.concord.json`.
- **Credentials** live in `~/.concord/credentials.json` (mode 600), keyed by server and project. Each device has
  its own token, and the server only stores SHA-256 hashes of tokens and invite codes. `concord logout` revokes this
  device's token on the server as well as deleting it locally. `CONCORD_TOKEN` and `CONCORD_URL` override the
  saved credentials (CI, tests).
- **Signing in on another device** uses GitHub's device flow, run by the server, so the server itself confirms which
  GitHub user approved the code. It needs the server's GitHub App with "Enable Device Flow" turned on.
- **Handles are GitHub usernames**, so that merges from the GitHub integration line up with work cards. On a
  server with a GitHub App, creating a project, joining and `concord login` all sign in with GitHub (device flow),
  and the server takes the username from GitHub itself, so nobody can join as someone else. A refused sign-in
  doesn't use up the invite. Servers without a GitHub App (local development, self-hosting) accept
  `--github <username>` instead and list those members as unverified.
- **GitHub:** an admin runs `concord github connect` and installs the Concord GitHub App. After that, merged pull
  requests (and GitHub's "Revert" PRs) from repos whose default branch has a `.concord.json` naming the project
  become project memory. A merge closes the author's active card when the PR covers at least half of its files,
  and teammates whose active work looks like the merge are told straight away. `concord github status` shows
  what's connected.
- **What's shared about you:** `concord open` opens a page (one-time link, then a 12-hour browser session) listing
  your work cards and whether teammates see them, every message teammates' sessions got about your work or merges,
  and the merges credited to you. From there you can hide a card, rewrite it, or make its session private; each
  withdraws or re-judges the alerts it caused.
- **Leaving:** `concord leave` deletes your account in a project: sessions, work cards, devices and every alert
  about them. Merged work you authored stays in project memory, shown as "former member". The last admin leaving
  hands admin to the longest-standing member; the last member leaving deletes the project. See [PRIVACY.md](PRIVACY.md)
  for everything the server stores.
- **Rate limits:** 600 requests a minute per token (`CONCORD_RATE_LIMIT`), and 10 a minute per address for the
  unauthenticated create, join and sign-in routes (`CONCORD_OPEN_RATE_LIMIT`). Behind a proxy, set
  `CONCORD_TRUST_PROXY=true` so limits see the client's address.
- **Fail open:** if the server is unreachable or you're signed out, sessions carry on. A signed-out session
  gets a single note saying why Concord is inactive.

## Developing Concord

```bash
brew services start postgresql@17   # Postgres 17 + pgvector, installed via Homebrew
npm install
npm run db:setup                    # apply schema
npm run seed                        # demo project + members ana, ben, cara, dev → .concord-local/tokens.json
npm run server                      # http://127.0.0.1:4317 (first start downloads the ~25 MB embedding model)
npm test                            # judge/router unit tests
npm run eval                        # matching quality on labelled pairs; add -- --feedback for real-alert feedback
npm run e2e                         # scenario replay (wipes demo-project data)
npm run e2e:github                  # GitHub App integration against a fake GitHub (own server on :4318)
npm run build                       # bundle the CLI → packages/cli/dist and plugins/concord/dist
```

`examples/demo-app` has project-level hook and MCP config pointing at the local bundle. Run `claude` there with
`CONCORD_TOKEN` set to one member's token from `.concord-local/tokens.json`. Use a different member's token in a
second terminal to play a teammate. To test the plugin path instead, use `claude --plugin-dir plugins/concord`.

### Trying the GitHub App for real

GitHub has to reach the webhook, so in development forward it through a channel such as [smee.io](https://smee.io):

```bash
npx smee-client --url https://smee.io/<channel> --target http://127.0.0.1:4317/github/webhook
npm run github:register -- --webhook-url https://smee.io/<channel>   # creates the app on your GitHub account
npm run server                                                       # restart: picks up .concord-local/github-app.json
concord github connect                                               # as a project admin, inside the repo
```

Then, in the app's settings on GitHub, turn on **Enable Device Flow** so `concord login` works. The install
callback is a browser redirect, so `http://127.0.0.1:4317` works for it. In production, set
`GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET`,
`GITHUB_PRIVATE_KEY` and `CONCORD_PUBLIC_URL` instead of using the file.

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
  briefing gives the agent its id, along with the exact tool names. Those differ between `setup` (`mcp__concord__…`)
  and the plugin (`mcp__plugin_concord_concord__…`), and this Claude Code version defers MCP tools until they are
  named.
- **Project memory** comes from the GitHub App (merged PRs into the default branch, and reverts), from cards that
  reach `merged`, and from `POST /v1/memory`. Direct pushes to the default branch without a PR aren't recorded yet.
  The app asks for `contents: read` only to read `.concord.json`.
- **Project root** is the directory holding `.concord.json`, so paths and areas are comparable across machines.
- Matching runs synchronously on card updates (the rules judge is fast). The doc's async judge queue is for later.
- **Idle sessions expire.** Most sessions end without marking their card merged or abandoned, so a card stops
  counting (no file claims, alerts or briefing entries) once its session has been idle for 3 days
  (`CONCORD_STALE_DAYS`). It counts again, and is re-matched, as soon as that session is used.

### Measuring matching

`npm run eval` runs the judge, with the real embedding model, over the labelled pairs in
`packages/server/eval/cases.json` and prints a confusion matrix, precision and recall per relationship, and the two
numbers that matter most: **alert precision** (how many alerts were real) and **alert recall** (how many real
overlaps were caught). CI fails below 90% on either. `--feedback` adds what people answered on delivered alerts
(useful / not relevant / known), per relationship and tier. The labels started as the maintainers' judgement; each
alert someone marks "not relevant", and each overlap that was missed, should become a case here before thresholds
are tuned or a model judge is compared against the rules.

Not built yet: web project view (the "shared about me" panel exists: `concord open`), GitLab, Codex/Cursor, symbol-level
code facts, feedback-tuned thresholds, snooze/mute.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
