# SPEC: "Found out at review" vs "found out at minute one"

GOAL:    a developer reading the README feels the 4 pm "someone already built this" sting, then sees Concord catch it
         at 9:04 am inside Claude Code, and leaves knowing: my session hears about teammates' work while I build.
OUTPUT:  HyperFrames, 1920 x 1080, 30 fps. README GIF: 960 px wide, ~15 s cut of shots 4–5.
TIME:    43 s x 30 = 1290 frames, paced by the voiceover (Kokoro af_heart, local, 0.95x).
VOICE:   0.4 "Four o'clock. Ana already merged what Ben spent all day on." · 7.6 "Rewind. Same morning, with Concord."
         · 11.0 "Ben asks for a CSV export." · 13.5 "Concord tells his agent Ana's already on it, so it asks him first."
         · 23.3 "Ana's version merges." · 29.1 "Ben's agent hears instantly, and builds on her work."
         · 35.8 "Chats stay private. Work is shared."
SOUND:   HeyGen catalog bed from 4.0 s (after the opening line), its own ending landing on the end card; −30 LUFS bed,
         voice at −16 LUFS per line. Effects: whoosh 7.6 (rewind), typing 11.1, pop 13.34 (DECISION), click 23.5 (merge),
         pop 29.04 (merged alert). Scenes: review 0–10.5, session 10.5–22, merge 22–27, after 27–35.5, outro 35.5–43.

LOOK:    medium = real product UI on a desk.
         ground  #E9E6E1 flat warm grey, no gradient, no texture.
         ink     #1C1B1A for every title.
         accent  #F5A524 (Concord amber): only Concord's own output in the terminal (left bar + label), the one
                 highlighted word per title (as a marker swipe behind the word, ink stays #1C1B1A), the end-card mark.
         titles  Inter 900, 84 px (7.8% of H), tracking -0.02em, one line, left-aligned at x=160.
         body    Inter 400/700, 34 px.
         terminal: window 1520 x 860 at centre, radius 14, bg #1E1E1E, title bar 44 px #2A2A2A with three dots
                 (#FF5F57 #FEBC2E #28C840) and "ben — claude — ~/shop" in Inter 20 px #9A9A9A;
                 text JetBrains Mono 25 px / 38 px line, #E6E6E6; dim #8C8C8C; user prompt lines start "> " on a
                 #2E2E2E band; Claude bullets "⏺" #E6E6E6, tool bullets "⏺" #3FB950; tool results "⎿" indented 2 ch.
         GitHub: white #FFFFFF page card 1520 x 860, border #D0D7DE, text #1F2328 Inter, avatars as 40 px circles
                 with initials (ana #BF3989, ben #0969DA), "Merged" badge #8250DF, merge button #1F883D.
         depth:  windows cast one shadow 0 24px 60px rgba(28,27,26,0.18). No grain, no vignette.
OBJECTS: Ben's finished PR with a review comment; a commit list with times (Ben's lost day); a clock chip;
         Ben's Claude Code session; Ana's PR #38 with the merge button; the end-card mark "concord".
MOTION:  enter expo.out 0.5–0.7 s; move power2.inOut 0.6 s; exit power3.in 0.3 s; typing = clip-path reveal
         with steps(chars), 0.035 s a character; titles per word blur 6px→0, 0.07 s apart, then dead still.
         stagger lines 0.06 s. No springs on UI.

SHOTS:
  1  f0–165     (0–5.5 s)   HOOK. Ben's PR "#41 Reports: CSV export" fills the frame, already open; clock chip 4:12 pm.
                            Ana's review comment card rises into the thread at 1.0 s: "Heads up: I merged a spreadsheet
                            export for reports this morning (#38)." Sound: soft pop on the comment. Hands off: camera
                            pulls back (scale 1 → 0.62) as the PR shrinks left.
  2  f165–285   (5.5–9.5 s) TENSION. Beside the shrunk PR, Ben's commit list scrolls fast: 9:05 add csv serializer …
                            3:58 fix quoting in csv export (8 commits). Title: "Ben found out at review." (highlight
                            "review"). Hands off: the list stops, everything starts running backwards.
  3  f285–360   (9.5–12 s)  REWIND. Commits fly back up, clock chip rolls 4:12 pm → 9:03 am (slot roll), title swaps
                            per word to "Same morning. With Concord." (highlight "Concord"). Whoosh on the roll.
                            Hands off: the clock chip carries across into the terminal title bar.
  4  f360–810   (12–27 s)   PROOF. Ben's terminal. Ben types "add a CSV export to the reports page" (key ticks).
                            ⏺ concord - concord_update_card (MCP) → ⎿ [Concord DECISION] ana is already working on
                            something similar: "Let users download the reports table as a spreadsheet" (building).
                            Suggested: tell the person before writing more code and offer to extend the existing work
                            instead. (amber bar; pop). Claude: "Before I write anything: Ana is already building a
                            spreadsheet download for the reports table. Extend her work instead of a separate CSV
                            export?" Options 1/2; "1. Extend Ana's version" selects. Hold 2.5 s.
                            Hands off: whip left to GitHub.
  5  f810–990   (27–33 s)   PAYOFF A. Ana's PR "#38 Reports: download as spreadsheet", clock 10:40 am. Cursor clicks
                            "Squash and merge" (click), badge flips Open → Merged (purple). Hands off: the Merged badge
                            carries back into Ben's terminal.
  6  f990–1290  (33–43 s)   PAYOFF B. Ben's terminal, 10:41 am. Ben: "ana's PR is in, go ahead". ⏺ concord -
                            concord_alerts (MCP) → ⎿ [Concord DECISION] ana already merged similar work: "Reports:
                            download as spreadsheet (shop#38)". Claude: "Ana's export merged in #38. I'll add CSV as a
                            format option on top of it: one route, no second serializer." A diff chip "+14 −2" lands
                            next to the morning's "8 commits" ghost. Hold 2 s.
  7  f1290–1440 (43–48 s)   CLAIM. Ground only. "Chats stay private. Work is shared." per word, highlight "shared".
                            Sub line 34 px: "Only a short work card leaves each session." Hold.
  8  f1440–1590 (48–53 s)   END. Mark "concord" typed in (Inter 900 140 px, amber square before it), under it
                            "/plugin marketplace add avanijamenon/concord" in JetBrains Mono 30 px. Hold 3 s.

BANNED:  dark void ground; glow/particles; purple/blue gradients; glass cards; cream-paper-serif look; corner labels;
         three cards in a row; everything fading+sliding up; titles moving after landing; logo docked in a corner;
         click rings; bounce on UI; made-up product claims (no speed or % numbers).
QA:      f60 (comment readable), f240 (commit list + title), f330 (clock mid-roll), f600 (DECISION block fully
         readable), f780 (option 1 selected), f930 (Merged badge), f1180 (merged alert + reply), f1350 (claim),
         f1500 (end card).
