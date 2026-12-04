# Current state

Updated 2026-12-04. What the app is and does now, what waits for a phone check, and what is open.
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
  A video whose file is gone (only its sound, or nothing) offers "Download the video again" on its
  page: Termux downloads it and it goes into the same document; its sound alone plays meanwhile.
- **Memory.** Every encounter feeds reading and listening memory (FSRS, personally fitted under
  More → Cards → Learning data). Anki is a read-only seed.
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

## Deployed, waiting for a phone check

- #59 (2026-12-04): More → Cards → Clean up cards, the 2026-11-12 hand cleanup made repeatable.
  Active words outside the top 4000: not in CC-CEDICT or a number → Ignore, reading stability
  ≤ 14 days → Retire, both ticked; the rest folded away to tick by hand; Apply writes all in one
  transaction, Undo makes them active again. On the 2026-11-08 copy: 1131 rare active words, 79
  ignore, 44 retire, 1008 left to judge, among them dictionary words that are junk here (和数, 了当,
  光头强): CC-CEDICT has them. Checked in Chrome (`cleanup`), not on the phone.
- #49 (2026-12-04): hardcore's word filter counts separate lines, as the library's "recur" does
  ("In at least 3 lines" = what it calls recurring). The reported zero was right: the session
  before had drilled those words. Restored copies leave stale word ids in old hardcore plans: #65.
- #64 (2026-12-03): the line editor has Copy line (the line's Chinese), to ask about a sentence
  elsewhere; Android's own long-press selection was what the reader used, and it collided with the
  long press that opens the editor. The editor no longer takes system selection or its menu. The
  freeze itself was not reproduced (25 long presses and 10 mixed rounds in the native test copy on a
  610-line video: no long tasks, no frame stalls, heap flat); the app had then run for four days.

- #63 (2026-11-27): a video's question offers "Just listened to it" beside "Just watched it"; both
  also write the session's engagement mark (watched/listened), and Progress shows the week's video
  time as watched · listened · other (that Progress line only from 2026-12-03, da26340). Past "Just watched it" sessions were marked: 2026-11-26's
  evening as watched, the rest as listened. Not marked: studied, shadowed, unanswered.

- #62 (2026-11-26): a card shows its line as the player does: joined, cut and timed by hand, with
  that line's English, "Edited by you" included (4 of 7 videos had cards with no human English;
  都挺好 1: 0 → 592 of 607 lines). The quick translator's status shows where it fills in.

- #61 and card speech (2026-11-20): a shadowing take runs on 2 s after the line ends (it cut off
  the last words); the line editor's timing moves the Line or only its End, an end later than the
  next line's start pushing that start; cards speak a word through Android's own text-to-speech
  (`WordSpeech.kt`), as the native app's WebView has no speechSynthesis (silent since 2026-11-05).
- Recording for shadowing (2026-11-16, [spec](shadowing-recording-spec.md)): ⋯ → ● Recording for
  shadowing puts ● on the stage, which records you over the line (replayed, stopping at its end);
  ■ stops, "▶ me" plays it back, a new line discards it; play after a take replays the line. Nothing
  stored. Made for headphones: the microphone runs without echo cancellation, so on the speaker
  the video is in the take. Call mode (echo cancellation) was tried and rejected: a muffled, quiet
  voice and +0.3 s before the line starts. Checked on the phone over CDP; not with headphones.
- The video stage's buttons beside the line (2026-11-15): ◀ ↻ ▶ ❚❚ left, EN and speed right, ☰
  and the English setting behind ⋯, English hidden until EN; checked in Chrome (`stage`), not on
  the phone. Rearranging them yourself is #60.
- Re-cut human English and the tap-a-word English editor (2026-11-10): checked in Chrome
  (`tracks`, `lineeditor`), not on the phone;
  the 非诚勿扰 hand edits (none worked out) are to be removed then.
- Download the video again (2026-11-08): checked in Chrome (`videoagain`), not installed on the
  phone yet; ships with #58.

- Editing lines by hand (ADR-0050): checked in Chrome at 390 px (`lineeditor`), not on the phone.
- Termux downloads at 360p and keeps the video only inside its bundle (storage: the phone was 96% full).
- Sessions under More; Finish asks like leaving.
- The word list on Progress (#47); how long it takes with thousands of words is not measured.
- An empty sound or video file counts as none (#45).
- A drill card no longer waits on every drill ever made (#41).
- The streak in study days (#38).
- Player buttons, listening feedback and the day end setting.
- Anki words exported with stability 0 can be graded.

## Open

- **Phone storage wiped again (#58, 2026-11-08)**: the native app's OPFS and caches went to 0
  (96% full phone; `persist()` refused): every video folder, the Anki recordings, the models. The
  database survived. Proposal in #58: media in the app's own files. Until then videos show as texts
  and cards have no sound; a stopgap in `reader.copyChain` keeps copies from dropping their media.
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
