# Hosting a Concord server (Fly.io + Neon)

One Fly machine runs the server; Neon provides Postgres with pgvector. Expect roughly $6 a month for a 1 GB Fly
machine kept running; Neon's free plan is enough to start. You need accounts on both, and `flyctl` installed
(`brew install flyctl`).

## 1. Database (Neon)

1. Create a Neon project in the region closest to your Fly region (`fly.toml` uses `iad`, so AWS us-east-1).
2. Copy the connection string from the dashboard. It looks like
   `postgresql://user:password@ep-xxx.us-east-1.aws.neon.tech/neondb?sslmode=require`.

pgvector and pgcrypto are available on Neon; the schema enables both on first deploy.

## 2. Server (Fly.io)

```bash
fly auth login
# Pick a unique app name and put it in fly.toml (`app = "..."`), then:
fly launch --copy-config --no-deploy
fly secrets set DATABASE_URL='postgresql://…?sslmode=require' CONCORD_PUBLIC_URL=https://<app>.fly.dev
fly deploy
curl https://<app>.fly.dev/health
```

Every deploy runs `src/db/setup.ts` first (the schema is idempotent), then starts the new version. The image
includes the embedding model, so the server doesn't download it at start-up.

Keep a single machine: rate limits are counted in memory.

## 3. GitHub App for the hosted server

Register a separate app whose webhook points at the hosted server, then load its credentials as Fly secrets:

```bash
npm run github:register -- --webhook-url https://<app>.fly.dev/github/webhook \
  --server https://<app>.fly.dev --name "Concord" --public --out .concord-local/github-app.prod.json
npx tsx scripts/fly-github-secrets.ts .concord-local/github-app.prod.json
```

`--public` lets other GitHub accounts and organizations install it. Then, in the app's settings on GitHub, turn on
**Enable Device Flow** (needed for `concord login`, `join` and `project create`). Fly restarts the machine with
the new secrets.

## 4. Using it

The first person points the CLI at the server once. After that, the repository's `.concord.json` records it:

```bash
concord project create acme-web --server https://<app>.fly.dev
```

To make the hosted server the default for everyone, set `DEFAULT_SERVER` in `packages/cli/src/config.ts`, then
run `npm run build` and commit the plugin bundle.

## Environment reference

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string (secret) |
| `CONCORD_PUBLIC_URL` | The server's public `https://` address: GitHub callbacks and secure cookies |
| `HOST`, `PORT` | Listen address (`0.0.0.0`, `8080` in the image) |
| `CONCORD_TRUST_PROXY` | `true` behind Fly's proxy, so rate limits see client addresses |
| `CONCORD_RATE_LIMIT`, `CONCORD_OPEN_RATE_LIMIT` | Requests a minute per token (600) and per address on open routes (10) |
| `CONCORD_STALE_DAYS` | Days of inactivity before a session's card stops counting (3) |
| `CONCORD_MEMORY_DAYS` | How far back merged work is matched (30) |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_PRIVATE_KEY` | GitHub App (secrets; set by `fly-github-secrets.ts`) |
| `LOG_LEVEL` | `info` by default |

Before inviting people outside your team, fill in and publish [PRIVACY.md](../PRIVACY.md).
