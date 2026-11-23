# Concord README demo: storylines

The one thing: **your AI coding session hears about a teammate's overlapping work while you're still building, not at review time.**
Spine: Ben asks his agent for "CSV export on the reports page"; Ana is already building the same thing, then merges it.
Messages on screen are Concord's real wording from our live runs (names changed to Ana and Ben, as in the spec).

## B. "Found out at review" vs "found out at minute one" (recommended)
Device: life before and after. Form: one frame that rebuilds (rewind).
Viewers know the pain of discovering duplicate work in a PR review; the film shows it, rewinds, and replays the same morning with Concord.
- First 2 s: a PR review comment lands on Ben's finished PR: "Ana shipped this yesterday." A clock reads 4:12 pm.
- Beats: hook (the late review comment) → the hours of wasted work flick past → rewind to 9:03 am → Ben's prompt → Concord's Decision alert in his session, agent pauses and asks → Ben picks "extend Ana's version" → Ana's PR merges on GitHub → Ben's session: "Ana already merged similar work" → claim: "Chats stay private. Work is shared." → end card: Concord, `/plugin install concord`.
- Look: the real Claude Code terminal styling on a light warm desk background; GitHub's own PR UI drawn faithfully; one accent colour for Concord's lines.
- Sound: understated music bed; key clicks on typing, a soft chime when Concord's alert arrives, a rewind whoosh.

## A. "Two terminals, one clash"
Device: the feature as the hook. Form: split screen to one.
Ana's and Ben's sessions run side by side; the moment their work overlaps, a line draws between the two panes and each gets its message.
- First 2 s: two terminals, both typing at once; a connecting line snaps between them with "same work" on it.
- Beats: hook → Ana's card forms → Ben's prompt → the line snaps, both panes get their alert (Decision for Ben, Heads-up for Ana) → Ana's PR merges in a third pane → Ben's pane updates → collapse to Ben's pane, he extends Ana's work → claim → end card.
- Look: two terminal panes, flat light background, the connecting line in the accent colour.
- Sound: music with a steady pulse; clicks, a snap when the panes connect.

## C. "What leaves your session" (bold)
Device: the object is the explanation. Form: object-to-object chain.
Follows the one thing that leaves Ben's session, his work card: the chat stays behind, blurred, while a short neutral card travels to the shared board, meets Ana's card, and an alert travels back.
- First 2 s: Ben's chat dissolves; only a small card lifts out of it: "Add CSV export to the reports page".
- Beats: hook → the card leaves, the transcript visibly stays → the card lands on the project board next to Ana's → they lock together as "duplicate" → the alert rides back into Ben's session → Ana's PR merges; her card turns into "merged" memory → claim → end card.
- Look: the terminal, plus a clean project board; cards as the one material.
- Sound: soft music; paper-like card sounds, a click when cards lock.

Assumptions: 16:9 at 1920×1080, about 45–55 s; music and UI sounds from the free library, no voiceover, nothing paid. The MP4 is the full film; the README GIF is a ~15 s silent cut of the core moment (prompt → alert → merge), 960 px wide, to keep it small.
