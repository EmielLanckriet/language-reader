# Current state

Updated 2026-12-10. What the app is and does now, what waits for a phone check, and what is open.
Keep it short: one line per change, replaced rather than appended. The detailed record up to
2026-10-31 is in [history/current-state-2026-10-31.md](history/current-state-2026-10-31.md);
after that, `git log` and the ADRs.

## The app

A personal Chinese reading and listening app for an Android phone. TypeScript/SvelteKit builds a
static, offline-capable PWA on GitHub Pages (deploys on push to `main`). SQLite in a worker keeps
the learning history in browser OPFS; media and models live on the device. No hosted backend.
Termux's reader service downloads videos, keeps backup copies and runs the better translation
pass: a real dependency even though hosting is static.
**On the phone, a native Android app** (ADR-0047, `npm run android`, installed by adb): the same
build in a Tauri shell, its database in a file of its own instead of browser storage, which Chrome
wiped on 2026-11-04 (#54). The PWA keeps deploying for other devices.

## What it does

- **Texts and videos.** Paste a text or import a video from Termux (subtitle track chosen at
  import, or transcribed in the app by SenseVoice in 10 s then 30 s windows, resumable). Each has a
  page with predicted comprehension; videos continue where they stopped.
- **Reading.** Dictionary segmentation at once, a contextual model improving it in the background;
  pinyin and CC-CEDICT meanings on tap, with an optional reason for the tap; a join/split holds
  in the document it was made in only (ADR-0049, #57: 23 s → 0.6–2 s on the phone). Quick English per line, replaced by the Termux translation as it arrives. A human English track
  is re-cut over the Chinese lines once per track (`translation/recut.ts`, in the dictionary
  worker, kept as `recut-english.json`): its words stay, each line's share moves to fit its
  meanings (非诚勿扰: 69% → 92% of words on their line, worst 25 lines off → 2). Replaces the
  whole-sentence merging, which made editing harder.
  A long press on a video's line opens it for editing by hand (ADR-0050): the Chinese joined, split
  at a cursor, or shown earlier/later (that line or all); the English is the line's share of one
  run of words, moved by tapping a word: above to start there, below to end there, its own to
  start or end there (2026-11-10). The text never changes; edits go in `layout.json`, and the English
  becomes its own choice, "Edited by you".
  Playback pads a line, not its shown times (2026-12-06): a replay (↻, ◀, headphones, ▶ in the
  editor, a card's sentence) starts 0.3 s before the line and a stop at its end waits 0.2 s into
  the gap (`LEAD_IN_S`/`LEAD_OUT_S` in `media/subtitles.ts`). The subtitles' starts sit on the
  voice; a seek clipped the first sound, which the reader had been fixing by hand. The editor's
  timing opens on Start (start only, end kept), beside End and Line.
  Playback speed cycles upward 0.5 → 0.6 → … → 0.9 → 1× (2026-12-10). Below 1× the voice is
  slowed by Signalsmith Stretch instead of the browser (`media/slowdown.ts`). It rated best in a
  blind test on 都挺好, and the browser's own rated worst (`scripts/measure/stretch/`). A hidden copy
  of the sound runs ahead of the muted video, and each play or seek holds the picture ~0.9 s so that
  voice and lips start together (14–41 ms apart on the phone). Confirmed by the reader on the phone.
  A video whose file is gone (only its sound, or nothing) offers "Download the video again" on its
  page: Termux downloads it and it goes into the same document; its sound alone plays meanwhile.
- **Memory.** Every encounter feeds reading and listening memory (FSRS, personally fitted under
  More → Cards → Learning data; cards scheduled at a fitted share of the reading stability). Anki
  is a read-only seed.
- **Word status** (spec 019): retired, active or ignored, stored apart from memory. A word becomes
  active at 14 days' reading stability or its first Cards review; only the reader retires or
  ignores.
- **Cards**: active words when due, plus budget picks from tapped retired words. **Hardcore**:
  watch, drill new or due words, watch again, per part of a video.
- **Sessions.** Leaving or finishing after 10 s asks one optional question: Studied it (every
  unknown word looked up) / Just watched or read it / Shadowed it / Skip. Past sessions are under
  More → Sessions and can be withdrawn.
- **Progress**: the week, a streak in study days, every word with its memory, the Taal status.
- **Find videos**, **stories with your due words**, and **spoken stories** (MeloTTS in Termux).
- **Taal challenge** (spec 020, ADR-0045): with a code from Taal, one session per local hour:
  reading and watching as Input, Study when "Studied it", Output when "Shadowed it"; 10 s of Study
  per drill grade; each Cards review as 1.2 cards (10 s at Taal).
  Watching counts playback plus paused time while you are at it: from a pause and from every tap or
  key, up to 3 minutes (`IDLE_MS`, 2026-11-23; before, paused time counted nothing).
  A session goes to Taal as soon as its question is answered or the sheet closed (2026-11-24);
  otherwise sends wait for 20 quiet seconds, which a session's own writes kept putting off.
- **Safety**: automatic copies to Termux (none exported while Termux is unreachable: every close
  of the app exported the whole library for nothing, #56), as increments after a weekly full copy (ADR-0048), and
  restore; a deleted document with history is hidden, not erased. A copy carries a video's
  downloaded subtitle tracks, English choice and line edits too (2026-11-07; before, a restore lost them, joined lines included). Report a problem or idea goes
  to GitHub issues.
- The video stage has no black band or strip over the top (2026-11-24): upright, the video sits
  at the very top under ← and ⛶ with the session progress under it; an empty status box no
  longer draws across the video. Confirmed by the reader on the phone.

## Checked on the phone, 2026-12-04

In the native test copy loaded with that morning's database (daily app updated the same day):
Clean up cards (#59: 3.2 s to open on 1044 rare active words, 33 ignore, 30 retire, 981 to judge;
Apply 0.9 s, Undo restores), hardcore's "In at least N lines" (#49: Boonies 206 → 7 words at 3),
Copy line after a real long press with no system selection (#64), "Just listened to it" writing
the listened mark and the Progress video line (#63), the stage buttons, the line editor with its
Line/End timing, and the re-cut English with tap-a-word editing. Card speech played (speaker route
in logcat). The word list (#47) shows its first rows of 4529 words in 3.2 s.

Later the same day, in the test copy again: the card factor (ADR-0037 `fit-3`). Learning data took
set d3bfd664 (`fit3/fit-3-set.json` in the 2026-12-04 analysis folder; "predicted better") and
memory recomputed in under a minute: Cards went from 40 to 606 due (658 active words due). A graded
card stored `frontMs`/`backMs` (ADR-0042); the word sheet in a reading session had no reason chips
(ADR-0043). The daily app has the build; the set waits for the reader to import it.

Series (`media/series.ts`), in the daily app: episodes whose titles read as one series
(`《都挺好》第04集`, `小舍得 EP13`, `都挺好 15`) fold into one library card at the newest, showing the
next episode (the last started under 90%, else the one after) and a fold-out of all in order; an
episode's page has "Next episode". Derived from titles only; nothing stored. 都挺好 1–20 imported
(documents 66–82 for 4–20; 7 library cards became 4).

Later still, in the test copy with 都挺好 1's media folder copied from the daily app: cards show
the edited English (#62: English on 10 of 10 drill cards), and a shadowing take runs
on 2.0 s after the line's end pauses the video (#61: three takes, 2.02–2.04 s; not with
headphones). Line 94 of that episode's edited English ends in a stray "[" (data, not code).

Progress, the library and start-up (#1, 454eca5): the study overview sums the week where it is
stored and keeps only the 50 latest sessions (the full list is under More). Test copy, 7 runs,
medians: Library tab 1.44 → 0.43 s, Progress shown 1.86 → 0.48 s, reload 2.75 → 1.60 s, cold start
4.77 → 3.78 s. Still slower than in October's browser app: Cards 0.84 s (0.35), opening a video
1.37 s (0.65–1.05); Progress settles at ~2.3 s behind the 1.2 MB word list.

Cards and opening a video (#1, 7a54feb, c1d1791; ADR-0051): the words met per document are kept in
`met_word` (migration 007) instead of found from the whole history on each Cards visit, and a
video's text files are read at once, beside the storage calls. Test copy, 7 runs, medians: Cards
shown 0.84 → 0.46 s (0.41–0.48), video shown 1.37 → 0.95 s (0.86–1.03); library 0.41 s, Progress
shown 0.45 s, reload 1.66 s, cold start 3.94 s (unchanged). Daily app installed 2026-12-04: the
migration filled the same 12,606 pairs (4,604 words). Next, per ADR-0051: the Texts tab's word
counts (~3.2 s of calls), then the study week.

## Deployed, waiting for a phone check

- Longer pauses at line ends (#68, 2026-12-10): ⋯ → "+s Longer pauses" puts a button by the speed
  that cycles off/+0.3/+0.6/+1 s (hidden = off). The end of each line slows (at most 2.5×), back to
  speed before the next line (`media/linepauses.ts`, through the slow-down, also at 1×). Not better
  than the even slow-down in three offline listening tests; built for the reader to try. Phone:
  lip sync within ~40 ms once settled (~0.1 s for a second after a resume at 1×); a steady tone
  wobbles up to 2–3 semitones as each line end returns to speed (pitch correction timing).
- Recording for shadowing (2026-11-16, [spec](shadowing-recording-spec.md)): ⋯ → ● Recording for
  shadowing puts ● on the stage, which records you over the line (replayed, stopping at its end);
  ■ stops, "▶ me" plays it back, a new line discards it; play after a take replays the line. Nothing
  stored. Made for headphones: the microphone runs without echo cancellation, so on the speaker
  the video is in the take. Call mode (echo cancellation) was tried and rejected: a muffled, quiet
  voice and +0.3 s before the line starts. Checked on the phone over CDP; not with headphones.
- Download the video again (2026-11-08): installed, but offered only where the video's
  `meta.json` survived (it holds the address), so none of the videos lost on 2026-11-08 offer it.

- Termux downloads at 360p and keeps the video only inside its bundle (storage: the phone was 96% full).
- Sessions under More; Finish asks like leaving.
- An empty sound or video file counts as none (#45).
- A drill card no longer waits on every drill ever made (#41).
- The streak in study days (#38).
- Player buttons, listening feedback and the day end setting.
- Anki words exported with stability 0 can be graded.

## Open

- **Phone storage wiped again (#58, 2026-11-08)**: media now live in the app's own files
  (`library/media`): on 2026-12-04 the daily app held 7 videos there (Boonies 53, 非诚勿扰 54, 55,
  都挺好 1–4), its browser storage only the speech model (134 MB, not persisted). Documents 27–31 and
  38–52 lost video and `meta.json` together: they show as texts and cannot be downloaded again from
  the app. Next: take their address from a Termux copy, or let the reader paste it.

- **Native app**: videos still copied into app storage (one copy, read from Termux's, is next);
  not cross-origin isolated. 22 videos lost in the 2026-11-04 wipe: Termux no longer
  had their bundles. Full screen works again (#55): `FullscreenChromeClient.kt` wraps wry's
  generated client, which cancelled it; after a Tauri upgrade, check wry overrides nothing new.
  Documents 41, 42, 44, 49, 50 failed to re-segment after the restore: a restored document has no
  words, and the check after a batch wanted the whole document covered. Fixed (2026-11-07),
  waiting for the phone app update.

- **Phone freeze (2026-09-29)**: inference is bounded and serialized (ADR-0032); thermal safety is
  not confirmed. Do not run heavy benchmarks on the phone.
- **Speed**: transcription runs as single-threaded WebAssembly in Chrome. Sapling runs the same
  SenseVoice natively in an Android app; measuring native against browser on the phone, and a
  native wrapper (ADR-0007's preserved option), are the candidates.
- Resumed transcription can differ slightly: mid-file AAC decoding changes the samples
  ([investigation](audio-resume-investigation.md)).
- Long-video Chrome memory growth is not measured.
- The cause of the original browser storage wipe is unconfirmed.
- Segmentation corrections: the real-phone join-and-sweep check is pending.
- Sense selection, heteronym readings, listening cards and evidence weights: see
  [backlog](backlog.md). Weights are hypotheses, not validated outcomes.
- Browser scenarios `listened` and `encounters` failed on 2026-10-31 on an improvised fixture clip;
  not investigated.
- Not adopted after comparison: other offline translators
  ([comparison](offline-translation-comparison.md)), an LLM sense picker
  ([comparison](sense-picker-comparison.md)).

## How to work

Read [working rules](working-rules.md). The [constitution](../.specify/memory/constitution.md)
holds the product constraints. Specs and older memories are context, not current status. Automated
phone interactions go to the isolated test reader
([browser verification](../scripts/verify-in-browser/README.md)), never the daily one.
