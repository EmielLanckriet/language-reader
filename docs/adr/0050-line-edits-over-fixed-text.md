# ADR-0050: A video's lines are edited as a layout over its fixed text

Status: Accepted. Date: 2026-11-07. Replaces the joined runs of `sentences.json`.

YouTube's subtitles are sometimes cut badly: a human English track split mid-sentence across lines
(非诚勿扰), English one line off, Chinese lines that drift out of sync with the sound. The reader
asked to fix these by hand, rarely: a long press on a line opens it; merge, split at a cursor, and
shift backward or forward, for the Chinese and the English at once.

A media document's text is the Chinese lines joined by line breaks, and everything earned points
into it by offset: encounters, lookups, corrections (ADR-0049). Changing it means a new document
in the old one's place (as switching the Chinese track does), which drops that document's
corrections.

Decided:

- **The text never changes.** Edits are a layout over it (`media/layout.ts`, kept in
  `layout.json` beside the video): where shown lines start (an original line start left out, or a
  cut inside a line), a timing shift for every line and per shown line, and English placed by
  hand. Retyping a wrong character is not offered.
- **A cut inside a line is timed by its characters**, in proportion; a split snaps to the
  analyzer's word boundaries. The recorder counts in the document's own lines with the shifts
  applied.
- **English placed by hand is its own choice**, "Edited by you", next to the video's tracks and
  machine English; the first English edit starts it from the English shown then. It is kept as
  spans of shown lines by text position, so it stays put when the Chinese is cut differently
  later. No translator runs while it is chosen.
- `sentences.json` is read once as joins. Copies carry `layout.json` (and `sentences.json`).

Not done: card audio still uses the lines' original times.

2026-11-10: a human track is now re-cut over the lines (`translation/recut.ts`) instead of joined
into whole sentences; the first English edit starts from the re-cut lines. Hand editing as built
here proved confusing (whole merged sentences as the unit, "and all after"); its replacement, one
line's share of the English moved by tapping a word (`setEdge`), replaced join, split and move
the same day. Kept English is still `Placed` spans, now one per line.

2026-11-20 (#61): `layout.json` gains `ends`, keyed like `shifts`: a shown line ends that much
later with its start kept. Later than the next line's start pushes that start (subtitles are
mostly back to back, so a line timed too short can only grow this way); capped at the next line's
end, since swallowing it is a join. An older `layout.json` reads as no ends.

2026-12-06: the reader's timing edits on 都挺好 1, 2 and 6 were mostly a lead-in: starts ~0.3 s
before the voice (Silero VAD; the cues' own starts sit on it), ends lengthened back after a whole
-line shift had pulled them early. Playback now pads every line (a replay starts 0.3 s early, a
stop waits 0.2 s, `media/subtitles.ts`); the shown times are unchanged. A start-only edit is a
shift plus the opposite end change (`shiftStart`), so `layout.json` keeps its shape. "All lines"
still moves whole lines: with the lead-in in playback it is for subtitles truly out of sync.
