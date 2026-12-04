# Verifying in a browser

```sh
BASE_PATH=/language-reader npm run build
npm run verify:browser -- probe
```

Some of what this application promises cannot be checked by a unit test, because the promise is
about a browser: a service worker taking control, reading with the network gone, a second tab
refusing a change it cannot keep, a 98 MB model downloading and switching the analyzer. Those are
what lives here.

It is in the repository rather than a scratch directory because **arranging** a browser check has
repeatedly cost more than writing one, and three separate times the arrangement produced a failure
that read exactly like an application bug. Every guard in `run.mjs` is one of those. Left outside
the repository, the setup drifted from how the real host behaves and a broken download shipped.

## Running

`npm run verify:browser -- <scenario>` does the whole thing: checks the build, picks free ports,
serves the output, starts one throwaway Chrome, runs the scenario, and cleans up. Exit status is
the scenario's. Add `--keep` to leave the browser profile behind for inspection.

| scenario | what it establishes |
| --- | --- |
| `documentpage` | Issue #31: an import lands on the document's page (title, the library's figures, Play, the Chinese switch, Delete); Play opens the player; the library entry opens the page, not the player; switching Chinese on the page reopens the new document's page; Delete there removes the entry. 390px screenshot in `/tmp/reader-document-page.png`. Needs make-fixtures.sh's `fixture-video-again` on port 18765 and a verification-mode build; about 20 s. |
| `hardcore` | Spec 014: from the document page, a hardcore session on lines 1–3 of the 45 s clip with every step: the English preview lists the three lines; watch first and watch after stop within 0.5 s of the part's end and go back to the session; a drill with one Again records one `review` per grade, each with `hardcore` and `line`; Diagnostics shows the plan's 8 step records and both player sessions linked by `hardcore-watch`; a second session on the same lines the same day has no words left to drill. Needs make-fixtures.sh's 45 s clip on port 18765 and a verification-mode build; about 60 s. |
| `videoagain` | A video document with only its sound kept (2026-11-08) offers "Download the video again" (not pressed: it would run termux-url-opener); marked as waiting, the library stops offering that video's Termux download as new; the document page then takes the video from the bundle into the same document and drops the mark. Needs make-fixtures.sh's `fixture-video-*` on port 18765 and a verification-mode build; about 20 s. |
| `lineeditor` | ADR-0050 at 390 px, on the human English fixture: a long press on a word opens the line editor without looking the word up; the Chinese split at the cursor; a line's English made to start at a tapped word above, end at one below (the line between left empty), and end at its own word; +1 s and Undo; after a reload the edits stay and the English menu reads Edited by you. Screenshot `/tmp/reader-line-editor.png`. Needs make-fixtures.sh's tracks on port 18765 and a verification-mode build; about 30 s. |
| `resume` | A video continues at the start of the line where playback stopped (stopped at 11 s → 9 s), its page offering Continue watching and Start from the beginning (which starts at 0); stopped within 30 s of the end, the page says Watch again and the video starts at 0. Needs make-fixtures.sh's 45 s clip on port 18765 and a verification-mode build; about 30 s. |
| `faileddownload` | Issue #28: make-fixtures.sh's `fixture-failed` shows under New from Termux as "Download failed" with yt-dlp's reason and the shared address as its title; ✕ dismisses it and a reload does not offer it again. Needs the fixture service on port 18765 and a verification-mode build; about 15 s. |
| `report` | More → Troubleshooting → Report a problem or idea: Send is refused without a token; with a deliberately invalid one the real request reaches api.github.com from the cross-origin-isolated page and its 401 is shown (no issue can be created); the attached state names the build, route and storage, and from the reader the document id, kind and position but none of its text. 390px screenshot in `/tmp/reader-report.png`. Verification-mode build, needs a network; about 15 s. |
| `reportvideo` | Report a problem or idea while a video plays: covered on the full-screen stage, reachable after ☰; opening it pauses the video and saves the session first, so the report has the kind, the position and the ☰ setting recorded just before, timed from the first event. Needs make-fixtures.sh's 45 s clip on port 18765 and a verification-mode build; about 30 s. |
| `probe` | What is actually on the page — buttons, links, text. Run this first when a selector fails, instead of guessing. |
| `tuning` | More → Cards → Learning data, empty report and JSON export through the storage worker in a disposable profile. Use a verification-mode build. |
| `cleanup` | Issue #59: three words looked up and graded on Cards become active; More → Cards → Clean up cards proposes 四十 (a number) for ignoring and 蛋糕, 野猪 (rare, not yet stable) for retiring; tapping a word shows its line; Apply ("retire 2, ignore 1") empties the lists and Undo brings back the same ones; no sideways scroll at 390 px. Screenshot `/tmp/reader-cleanup.png`. Verification-mode build; about 25 s. |
| `wordlist` | Issue #47: after a lookup of 学习 in a synthetic text, Progress lists it "Retired" (spec 019: a word is active only from its first Cards review or 14 days) with pinyin; `xuexi` and `study` both find it; an added Stability column survives a reload; the page does not scroll sideways at 390 px; tapping the row opens a sheet (Reading, Listening, Met in the text; Ignore and Close), whose Ignore shows "Ignored" in the list and whose undo shows "Retired" again. Screenshots `/tmp/reader-words-list.png`, `/tmp/reader-words-sheet-{light,dark}.png`. Verification-mode build; about 20 s. |
| `leaving` | Leaving a text after 10 s of reading (36 s here) asks the session's questions in a sheet before going: ← Texts (answer kept, shown under More → Sessions), a short visit leaves without asking, and back (popstate) asks too, Later going back. 390px screenshot in `/tmp/reader-leaving-light.png`. Verification-mode build; about 90 s. |
| `leavingvideo` | The same for a video (33 s of playing here): the sheet asks watched/listened and attention as well, playback is paused, and both answers show under More → Sessions. Screenshot `/tmp/reader-leaving-video.png`. Needs the fixture service on port 18765 (make-fixtures.sh) and a verification-mode build. |
| `study` | One minute of synthetic reading → Finish asks in the leaving sheet, then Texts → weekly credit and a one-day streak (#38) on Progress, which no longer lists sessions → the answer under More → Sessions → correction; the library shows no feedback notice; 390px light/dark screenshots in `/tmp/reader-progress-{light,dark}.png` and `/tmp/reader-library-light.png`. Use a verification-mode build. |
| `listened` | ◀ goes to the line before even 1.7 s into a line, ↻ replays the same line on a quick second press, and Finish asks in the leaving sheet, and a video session's "Only listened" + "Partly" answers are kept under More → Sessions; at about 2 AM (time zone emulated), "A day ends at" moves today back a day at 4 AM but not at midnight, and the choice survives a reload; Diagnostics shows the session opening with its stage/blur settings and a translation reveal; 390px screenshot in `/tmp/reader-listened.png`. Needs the fixture service on port 18765 (make-fixtures.sh) and a verification-mode build. |
| `fithere` | Spec 013 Story 4: Learning data's Fit on this device runs the fit in its own worker in the built app and shows its verdict ("too little data" on a fresh profile, with Apply anyway); Cancel stops a second run. Verification-mode build. |
| `parameters` | Spec 013 Story 3: More → Cards → Learning data offers a set whose report says it did not predict better only as Apply anyway, applies one fitted against a fresh profile's defaults, and returns to the Anki weights, with both changes listed. Fixture sets `fitted-set*.json` sit next to the harness. Verification-mode build. |
| `cardaudio` | Imports a synthetic Anki seed and example/audio archive, checks source and English, plays both recordings and confirms grading stops playback. Uses a disposable profile/service; blocks model downloads. |
| `cardlayout` | Synthetic text lookup → flashcard front → answer → grade; checks the front shows pinyin and both Hear buttons but no meanings or English (issue #7), meanings after the answer, and mobile width; the word sheet offers only Ignore for a new word (spec 019), Retire → Undo and Ignore → Undo each bring the card back, the page has no heading, hints, source line or settings, and More shows six closed groups (Cards second) at 390 px. Front/light/dark screenshots in `/tmp/reader-card-*.png`, More in `/tmp/reader-more.png`. Use a verification-mode build. |
| `findvideos` | Spec 015: Find videos with stubbed yt-dlp and opener (`ytdlp-stub.py`, `opener-stub.sh`; start the service with `READER_YTDLP`, `READER_OPENER`, `READER_ROOT`, `YTDLP_STUB_LOG`). A text's words marked Known, then a search streams four results into fits / below the bar / no Chinese / rate-limited, the bar re-sorts without asking yt-dlp again, Download starts a job, and the learning data is unchanged. Verification-mode build; about 30 s. |
| `story` | Spec 016: with the service started with `STORY_STUB=1`, `READER_STORY=scripts/termux/story.py` and `READER_LAPTOP_URLS=http://127.0.0.1:9`, a story is written "on the phone" and shown with its figures; Discard keeps nothing (learning data and Texts unchanged); Read it saves a text titled "Story · <date>" and opens it; Listen to it (spec 018; start the service with `SPEAK_STUB=1 READER_SPEAK=scripts/termux/speak.py` too) imports the spoken story and its player plays. Verification-mode build; about 45 s. |
| `playeropen` | Issue #33, a measurement: opens the player on a 659-line document (the 45 s clip with a film's .vtt, titled "Test film lines, 659 cues", in the service's downloads) with the CPU slowed 4×, three times on the stage and three in the list, and reports the milliseconds to a settled player. Verification-mode build; about 60 s. |
| `boot` | Console output and uncaught exceptions during start-up. |
| `firstload` | A first visit does not reload itself. Exists because it did, for 614 ms, and the reload was silently failing three other scenarios (research.md R21). |
| `shell` | The service worker takes control and the manifest is real. Also empties the precache and opens /cards, which must still start (the 2026-10-06 phone failure). |
| `words` | Real segmentation is visible in the reader and the words are words. |
| `offline` | Reading with the server stopped. Warms with `words`, then stops the server. |
| `readonly` | A second copy refuses a change it cannot keep (the storage lease). |
| `model` | Downloads the model (~110 MB over the network) and checks the analyzer switches. Slow. |
| `sheet` | The word sheet fits a phone in full screen (landscape, ~384 px tall) and in portrait, with its meaning shown; screenshots to `/tmp/reader-sheet-*.png`. |
| `corrections` | Spec 004: join from the word sheet within a second, split back, refused across 。, undone from More back to the analyzer's cut. |
| `live` | Spec 008: a video without subtitles (make-fixtures.sh's `fixture-live`, served by `reader-service.py --root <dir>`) gets the speech-model offer, downloads it (239 MB, slow), shows its first lines within 20 s, and becomes a document with `media.zh.method.json`. Run the service with `READER_TRANSLATE=scripts/termux/translate.py TRANSLATE_STUB=1` to see the transcript handed back and translated. |
| `newsubtitles` | Issue #9: one video shared twice (make-fixtures.sh's `fixture-video-*`, same YouTube id; service on port 18765). The second download replaces the first document: one library entry, its watched progress and Continue watching kept, the first job not offered again. Then the video's Chinese switch moves to the kept pinyin track, the video moved with it; More lists neither replaced document as deleted. Verification-mode build; about 40 s. |
| `bigimport` | SC-004: a 4,999-character document imports and opens within 3 seconds **with the model on the device**. Warms with `model`, so it is slow. |

`model` really does fetch the weights from HuggingFace, so it takes minutes and needs a network.
It logs progress to `model-progress.log` in the working directory, because a check that looks
identical whether it is working or wedged is worth nothing.

## The guards, and why each exists

`run.mjs` refuses to run rather than produce a misleading result:

1. **The build must carry `BASE_PATH`.** GitHub Pages serves this application from a sub-path. A
   build made without it 404s every asset, and the resulting page looks like a broken application.
2. **The debug port must belong to the browser we started.** A leftover Chrome holding
   `127.0.0.1:<port>` makes the new one lose the bind and fall back to `[::1]`; `localhost` then
   resolves to the *old* browser with its old profile. This happened with a 21-hour-old Chrome and
   a scenario spent five minutes examining the wrong page. So the port is taken from the OS only
   after confirming it is free, `bind() failed` in Chrome's own log is treated as fatal, and a
   fresh profile is expected to contain exactly one blank tab.
3. **The server must compress what the host compresses.** `serve.mjs` gzips the extensions Pages
   gzips, and `run.mjs` asserts it. Without this, a `Content-Length`-versus-body check passed here
   and failed on every real attempt — the bug in research.md R14. A verification server kinder than
   production is not verification.

Guards 1 and 3 have been exercised by deliberately breaking each. Guard 2 has not: `run.mjs` picks
a free port, so the collision cannot be provoked from inside.

## Adding a scenario

Add a method to `scenarios` in `harness.mjs`, returning an object with `pass` and whatever evidence
made you believe it. Two rules, both bought with time:

- **Never sleep.** Poll a condition with `until(...)` and a deadline. Fixed waits produced two
  *false* failures in slice 1 and cost a whole debug cycle chasing a bug that did not exist.
- **Open a target, not a browser.** `openTab` / `close` reuse the one Chrome. Slice 1 launched
  thirty.

If a scenario needs something to have happened first, add it to `WARM_UP` in `run.mjs` rather than
assuming a warm profile — `offline` and `bigimport` are the worked examples. `bigimport` is also the
example of a check that is *worthless without its warm-up*: without the model downloaded, the
application uses the fast dictionary anyway and the timing would pass while proving nothing. It
therefore asserts the model is in use before it measures anything, rather than trusting the warm-up
to have worked.

Ad-hoc poking at a live page is fine and does not belong here; write it in a scratch directory and
throw it away. What belongs here is a check worth running again.

## Isolated phone and browser interaction

For synthetic lookups, reviews, corrections, imports, and recovery tests:

```sh
npm run verify:isolated             # laptop
npm run verify:isolated -- --phone  # USB phone, using adb -d reverse
```

This builds in `verification` mode, serves the test reader at
`http://127.0.0.1:4176/language-reader/`, and starts a disposable reader service at port 18765.
All app service callers use that port in this build; the daily reader continues to use 8765.
The test reader displays a banner and cannot launch the real Termux helper. The script prints its
service data directory, creates an empty downloads directory (no link to personal downloads), and
stubs translation. Put small fixture bundles under that directory's `downloads/` to test import.
The script refuses occupied ports or existing adb mappings and removes only mappings it creates.
Ctrl-C stops its servers; the temporary data directory is retained for inspection.

The script does not open or interact with the phone. Before driving it, check the foreground app
immediately before each input; pause if the user is using another app. Open the test address in
Chrome once it is appropriate. The test origin's browser data persists across runs, independently
of the fresh service root. For a clean run, clear only this test origin or use a fresh laptop
profile. Never restore personal learning backups into the test reader.

Separate URL paths, documents, or sessions are **not** storage isolation. Do not automate learning
interactions in the installed daily reader. Its installation/update behavior still needs a narrow
production-origin check, reported separately; localhost verification does not establish that.

The test build shares `build/` with normal local builds. Before production-like browser checks,
rebuild with `BASE_PATH=/language-reader npm run build`. CI always makes its own production build.
A speech checkpoint-write failure now retries from the saved window once, then reports failure;
the focused regression is `tests/speech/transcriber.test.ts`. This does not resolve the recorded
real-audio resume discrepancy in the backlog.
