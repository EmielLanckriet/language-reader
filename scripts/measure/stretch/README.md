# Slow-down bake-off (2026-12-10)

Which way of slowing 都挺好 down keeps speech clean and tones intact: Chromium's own `playbackRate`
(WSOLA, what the app does now), Rubber Band R3/R2, Signalsmith Stretch, ffmpeg atempo, pauses
inserted at phrase ends at 1×, and a 0.9× R3 stretch plus pauses. Literature: `research.md`.

Data lives in `~/.cache/reader-bakeoff/stretch/` (episode 2 audio, clips, renders, ratings).

1. `pick_clips.py ep2-48k.wav ep2.vad.json ep2.ctc.json`: ranks 20 s windows. Chosen: quiet 17:40,
   music 3:30, fast 5:10.
2. `render.py ep2-48k.wav ep2.ctc.json OUT`: clips cut at phrase boundaries (transcript gaps ≥ 0.5 s),
   every method at 0.6–0.9. Pauses are spread over phrase ends in proportion to phrase length, so the
   total length matches the stretched versions.
3. `record_chromium.py OUT`: Chromium's stretcher, recorded from headless Chrome through Web Audio.
   The 1.0× capture is bit-identical to the clip, so the recording path adds nothing.
4. `analyze_pitch.py OUT`: F0 contour damage, written to `pitch.json`.
5. `listen.py OUT`: blind side-by-side rating page, written to `ratings.jsonl`.

## Pitch (step 4), pooled over the three clips
Every stretcher keeps F0 within 3–10 cents median (a tone moves several semitones = hundreds of
cents), with no clear trend from 0.9 to 0.6. Differences:
- WSOLA-type (chromium, atempo) add 0.3–1 pitch breaks (>1 semitone jumps) per voiced second.
- R3 and Signalsmith add none.
- R2 loses about 4% of voicing.

Conclusion: artifacts heard at 0.75 are timbral (echo/phasiness/doubling), not wrong pitch. Only the
listening test can rank them.

## Listening (step 5), one listener, first 6 of 9 screens (the last 3 were left at 50)
Mean sound score (100 = as clean as the original) and times picked "watch with":
- signalsmith 93 (picked 3, including both 0.6 screens)
- rb-r3 90 (picked 2)
- pauses 88 (picked 1)
- r3-0.9+pauses 81 (picked 0)
- chromium 78 (picked 0)

Chromium was lowest or tied lowest on every screen. Its gap grows with slowing and with music: 50 vs 80 for signalsmith on music at 0.6. At 0.9 all methods are near-transparent.

Pauses: the notes say they are "abrupt", "choppy" and "too often at places that are not real pauses". The listener suggested shorter pauses, or slowing only the silent parts.

## In the app (2026-12-10): `src/lib/media/slowdown.ts`, checked by `avsync.py`

`avsync.py DIR [phone PORT [gaps]]` times flashes against beeps (sound minus picture), on the laptop
or inside the phone app. `gaps` plays the real episode through seeks and a pause, and counts silence
while the picture moves.

Measured on the phone, in the order found:
- **First attempt:** Signalsmith directly on the video (pitch shift after resampling). The voice
  was ~0.15–0.2 s late, and the reader saw it.
- **Sound through Web Audio comes 0.3 s after the picture.** The video therefore never feeds Web
  Audio: at 1× it plays its own sound.
- **A hidden lead copy runs ahead.**
  - Re-seeking it on each drift check left sentences silent (3.4 of 5 s; the reader heard it).
  - Toggling the video's own sound while it plays makes the picture skip 0.23 s (silenced) or freeze
    0.2 s (unsilenced). Android times a playing video by its sound, and `volume = 0` acts like
    `muted`.
- **Final:**
  - The video stays muted below 1×.
  - On each play or seek the picture is held at 1/16 speed until the lead's sound arrives
    (~0.9 s on the phone: start ~0.3 s + stretcher 0.12 s + output path ~0.3 s).
  - The muted video's speed is then nudged to follow the lead, so the lead's pitch never moves.
  - The play delay is learned from each start's drift and kept in localStorage.
  - Result: 14–41 ms sound minus picture, no silence (50 ms in 15 s of `gaps`).

## Time at line ends (#68, 2026-12-10)

Method and results in `research.md`, "Time at boundaries instead of slowing" and "Listening tests".
- `boundaries.py subs.vtt vad.json punct-model-dir [sample]`: line ends punctuated by xlm-roberta,
  every VAD silence placed (line end by class, inside a line, no subtitle), and the slow-down they give.
- `varmap.cpp`: Signalsmith Stretch with a varying rate from a time map (build line in the file).
- `render_boundary.py stretch-dir subs vad [boundary|hard]` and `render_final.py stretch-dir episode-48k.wav
  subs vad name=MM:SS ...`: the three tests' renders and `screens.json`; `listen.py` serves them, a
  screen with `first` heard once alone and rated for following, then compared.
- `avsync.py ... pauses`: lip sync with 0.6 s line pauses; `avsync.py ... tone`: the pitch of a steady
  tone through them for several pitch-correction delays (`Slowdown.shiftDelayS`).
