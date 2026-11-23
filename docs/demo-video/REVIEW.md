# Review: Concord README demo (storyline B)

Built: "found out at review" vs "found out at minute one", 53 s, 1920x1080, 30 fps. Not built: A (two terminals, one clash) and
C (what leaves your session); both are in STORYLINES.md.

Creative calls
- Ana and Ben (the spec's personas) instead of real handles; every Concord line uses the real output format
  (`[Concord DECISION] …` returned to the agent's concord_update_card / concord_alerts tool calls) with real router wording.
- Shots 1–3 share one stage (the PR shrinks, the day scrolls, the clock rolls back) so the rewind reads as the same morning.
- One hero move in the proof shot: a push-in on the DECISION block while it's read.
- PR #38, "+14 −2" and the commit times are illustrative, not measured.

Voiceover (added on request): HeyGen TTS needs a paid plan, so the narration is Kokoro (af_heart) generated on device.
Music and effects come from the HeyGen catalog and Openverse; CC BY effects are credited in assets/sfx/CREDITS.md.
The film was retimed to the voice and tightened from 53 s to 43 s.

Measured: `hyperframes check` (no errors), QA frames, review sheets, and the draft render's audio: −15.3 LUFS integrated,
−1.1 dBTP, no clipping, silence only between phrases. The sound was measured, not heard.
Looked at only: motion between beats (no keyframe plots).

Weakest shot: 5 (the merge). The GitHub page has empty space below the merge box, and the cursor move is generic.
With more time: crop tighter on the merge box and let the Merged badge carry into Ben's terminal title bar.

Warnings kept on purpose
- negative_z_index on the three marker swipes: their parents create a stacking context (z-index: 0); frames show them correctly.
- line_unread on four terminal lines (each 0.3–1 s under the guideline): the narration states what they say, and the
  README video can be paused; lengthening would push past the music track's 42 s.
- Terminal text is ~5 px at 360 px phone width; the README plays on desktop, and the GIF cut is 960 px.
