# Slowed speech for listening: what the research says (2026-12-10)

Gathered by a research agent. Tags: [V] read in the source, [2] only seen cited by another source, [S] search snippet only.

## Slowing vs pauses (L2 listening)

- Blau 1990, TESOL Quarterly 24(4):746–753 [2, via Van Loon 2000]:
  - Puerto Rican ESL students heard three versions: normal, about 10% slower, and normal speed plus 3 s pauses at clause/phrase boundaries (about 1 per 23 words).
  - Pauses gave significantly better comprehension. The slowed version scored _below_ normal.
  - Proficient learners gained less.
- Van Loon 2000, UVic MA thesis, Japanese learners [V]: 500 ms pauses at intonational/syntactic junctures improved comprehension of radio news, and placement mattered. Gains were largest for lower-level learners.
  https://dspace.library.uvic.ca/items/2498862b-739a-486e-a6c6-baef9574fad7
- Griffiths 1990, JALT Journal 12(1) [V]: 200/150/100 wpm, low-intermediate learners. Fast hurt, while slow vs average made no marked difference (p = .055, n = 15). It cites Kelch 1985: fast speech hurts more than slow speech helps.
  https://jalt-publications.org/sites/default/files/pdf-article/jj-12.1-art6.pdf
- Zhao 1997, Applied Linguistics 18(1):49–68 [S]: learner-controlled rate improved comprehension, mainly because learners chose slower speech.
- No meta-analysis isolates rate vs pauses.

## Tones

- Cao, Pavlik & Bidelman 2024, Frontiers in Psychology, doi:10.3389/fpsyg.2024.1403816 [V, partly read]:
  - Isolated synthetic syllables at 400/800/1200 ms.
  - Tone 1 was best at 400 ms, tone 2 at 800 ms, tones 3 and 4 at 1200 ms. Longer is not uniformly better.
- Nothing found on time-stretched _connected_ Mandarin, or on the effect of time-scale modification (TSM) on F0 in tonal languages.

## Stretch quality

- Roberts & Paliwal 2020, JASA, arXiv:2006.00848 [V]:
  - 42,529 MOS ratings.
  - Slowing sounds worse than speeding up by the same ratio.
  - For slowing, the phase vocoder beats WSOLA (WSOLA doubles transients).
  - Objective metrics correlate poorly with the ratings.
  - Rubber Band was not tested.
- Driedger & Müller 2016, Applied Sciences 6(2):57 [V]: music review. WSOLA gives phase-jump artifacts on harmonic sound, and the phase vocoder smears transients.
- Nothing found on the factor at which speech over background music breaks down.

## Learning vs dependency

- No study found on fading toward normal speed, or on dependency on slowed input.

## Time at boundaries instead of slowing (#68, 2026-12-10)

Gathered by two research agents; mostly abstracts and open-access pages, same tags as above.

What counts is extra time at each sentence or clause end. The studies vary the pause per boundary.
The overall slow-down of the recording is only a side effect.

- **Placement.** Wingfield, Tun, Koh & Rosen 1999, Psychology and Aging 14(3):380–389,
  doi:10.1037/0882-7974.14.3.380 [S, and 2 via O'Leary 2023]:
  - The time lost to compressing speech was given back as pauses, at linguistic boundaries or at
    random points.
  - Pauses at boundaries helped recall; random points gave "little or no improvement".
- **Amount by boundary rank.** O'Leary et al. 2023, Trends in Hearing, PMC10637151 [V]:
  - Speech compressed to 60%, then time put back at clause and sentence ends, with sentence pauses
    twice as long as clause pauses.
  - Recall recovered ~95% for clear speech in young listeners (n=27), with pupil-measured effort
    back near baseline.
  - Compared against compressed speech, not against uniform slowing.
- **L2 pauses vs slower articulation.** Sugai, Yamane & Kanzaki 2016, ARELE 27:97–108 [V, abstract]:
  - 450 ms pauses helped lower-intermediate Japanese EFL learners.
  - Slower articulation alone did not reliably help.
- **Uniform slowing alone helps little.** Blau 1990, above; Nejime & Moore 1998, JASA 103(1) [S]:
  slowing did not help intelligibility in noise.
- **Mandarin pause lengths** (Academia Sinica corpus papers) [S]:
  - About 330–600 ms at major boundaries.
  - About 250 ms at prosodic-phrase boundaries, which often have no silence at all.
  - Silence is not a reliable boundary marker in Mandarin.
- **How systems vary the rate.**
  - Mach1, Covell, Withgott & Slaney, ICASSP 1998 [V]:
    - A continuous rate curve that compresses pauses most and stressed vowels least.
    - Silence next to speech is treated as speech; pauses shorter than ~150 ms make false boundaries.
    - Fast changes in the target rate were "distracting".
    - Beat linear compression on comprehension.
  - NHK rate conversion, patent US6374213 [V]: cosine ramps at speech/non-speech changes; gaps under
    200 ms are left alone.
- **Video.** Lancaster/BBC, ACM TOMM [S, press release]: 0.9× is largely unnoticed, 0.8× unnoticed
  for half the content, and 0.7× is noticed and disliked.
- **Not found:** no cap on a single pause's length, no study of stretched music in pauses, and none
  on Mandarin learners and pauses.

### Measured on 都挺好 (`boundaries.py`, episodes 2 and 6)

- **No punctuation.** The official zh-Hans subtitles have none; a space marks a pause inside a line.
- **Line ends are still boundaries.** A sentence is often split over two lines, nearly always
  where a comma would go. Real run-ons were ~3 of 40 sampled line ends.
- **The model's labels.** xlm-roberta punctuation labels ~37% of line ends as sentence ends, ~41%
  as clause ends and ~22% as run-ons. The run-on label is unreliable (5 of 9 sampled were real
  boundaries, often a change of speaker).
- **Most line ends have no gap.** In dialogue, speech fills 72–75% of the time, and only about a
  third of line ends have a VAD silence of 0.2 s or more (297 of 829 in episode 2). Stretching
  existing gaps cannot give the other two-thirds of boundaries their time: it has to be made there.

### Listening tests (one listener, 2026-12-10; ratings in ~/.cache/reader-bakeoff/stretch/{boundary,hard,final})

1. **+0.5/+1 s at each line end, 都挺好 ep 2 clips the reader knew well.**
   - Stretching where there is no pause (a 0.2 s window centred on the line end, up to 11×)
     smeared the next line's start: 10/100, "the slowdown affects the beginning of speaking".
   - Stretching only existing pauses rated 92–100, the same as the even slow-down taking as long.
   - Two of four screens had no sound (a file-name bug), so +1 s went unrated.
2. **Pauses ≥ 0.36 s only (+0.5 s), three ep 2 passages the reader had barely played.**
   - "Not much difference". These are the pauses the reader already finds long enough; the short
     or missing ones were left out.
   - The gapless argument scene was hardest (followed 40), and the even slow-down did not help there.
3. **The end of every line slowed (at most 2.5×, back to speed 50 ms before the next line), three
   unplayed ep 15 passages.**
   - Picked the even slow-down twice and the original once; never the line-end slowing.
   - Followed 20 and 50 when heard first with line-end slowing, 70 with the even slow-down (one
     first listen per passage, so mostly passage difficulty).
   - Built anyway for the reader to try in daily watching.

In the app (`media/linepauses.ts`, `slowdown.ts`):

- **Pitch.** The lead's speed changes around every line end, and its pitch correction must change
  with it.
  - A correction scheduled ahead (`output`) did not apply on live input.
  - An immediate one is right ~50 ms after the speed is set (laptop: 1 block of 188 off by
    > 100 cents).
  - On the phone, timer jitter leaves p95 200–340 cents with a curve deepest just before the next
    line, and 130–156 with an even (sin²) curve, which the app uses.
- **Lip sync.** Starting under a varying speed needed the picture let go by the plan (not the
  chosen speed), kept at the plan's speed while settling, and no play-delay learning where the plan
  is uneven. On the phone, drift is ±10–60 ms once settled.
