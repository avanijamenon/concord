# Concord privacy policy

> **Draft.** This describes what the Concord software stores, taken from the code. Before running a public
> server, the operator should fill in the bracketed parts and have it reviewed by someone qualified.

Operator: [name, contact address]. Last updated: [date].

## What never leaves your computer

Your conversations with your AI coding assistant, your prompts, and the contents of your files. The Concord
connector runs on your machine and sends only the items listed below.

## What the server stores

| Data | Where it comes from | Why |
| --- | --- | --- |
| Your GitHub username, and whether it was checked by GitHub sign-in | `concord project create`, `join`, `login` | Shows teammates who is doing what; matches merged pull requests to you |
| Project name, your role, when you joined | Project creation and invites | Running the team |
| Device names and when each was last used, with a hashed sign-in token per device | `concord login`, `join`, `create` | `concord devices` and revoking a lost device. Tokens themselves are never stored |
| Session ids, start and last-seen times, the private flag | Your assistant's sessions, through the connector | Grouping your work; expiring idle sessions; private sessions share nothing |
| Work cards: a short goal written by your assistant, file paths, folders, named APIs or schema fields, status | `concord_update_card`, and the paths of files you edit | Telling teammates' sessions about overlapping or conflicting work |
| A numeric embedding of each goal | Computed on the server from the goal text | Finding similar work |
| Alerts, and your feedback on them | Created by matching | Delivering warnings; improving matching |
| Merged pull requests: title, number, link, author's GitHub username, changed file paths | The Concord GitHub App, for repositories that opt in with `.concord.json` | Project memory ("already merged") |
| IP addresses | Every request | Rate limiting, in memory only; and the server's request log for [N] days |

The GitHub App reads repository contents only to find `.concord.json`; it does not read your code.

## Who can see it

Members of the same project see each other's work cards, alerts about their own work, and project memory.
Cards from private sessions, and cards you hide, are shown to nobody. `concord open` shows you everything
the server shares about you. The operator can access the database. Nothing is sold or used for advertising.

## Keeping and deleting

- A card stops being shown to teammates once its session has been idle for 3 days, and when it is marked
  merged or abandoned.
- `concord logout` and `concord devices revoke` delete sign-in tokens.
- `concord leave` deletes your account in a project: your sessions, work cards, devices and every alert
  about them. Merged work you authored stays in the project's memory, because teammates' warnings rely on it,
  but its author is replaced by "former member". When the last member leaves, the whole project is deleted.
- [Retention for everything else, for example: project data is deleted [N] days after the project is deleted
  or inactive; server logs are kept [N] days.]

## Processors

[Hosting provider, database provider, and where the servers are, for example: Fly.io (application), Neon
(database), region [X].] GitHub receives sign-in and API requests when the GitHub App is used.

## Contact

[Email address for privacy questions and deletion requests.]
