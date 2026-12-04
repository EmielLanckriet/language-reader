# ADR-0051: Derived data is rebuildable, not rebuilt on every visit

Status: Accepted. Date: 2026-12-04. Refines ADR-0003.

ADR-0003 keeps the earned log and lets everything else be derived from it. Several screens took
that literally and derived their answer from the whole log on every visit. On 2026-12-04, with the
reader's data (30,090 played stretches, 274,536 tokens, 45,771 study-time and review records),
Cards spent 0.72 s finding the words met in a sentence, the Texts tab about 3.2 s counting words
per document, and the study week 0.3–1.3 s. The reader: "we should always be able to rebuild, not
always have to rebuild".

Decided:

- **A derived summary a screen needs is kept in its own table** and updated in the same
  transaction as the records that change it: an appended encounter, a document's tokens written.
- **Each keeps a full rebuild** from the log. Its migration fills the table that way; rare events
  that can take something away (a withdrawn session, a re-segmented or deleted document) rebuild
  the part they touch rather than patching it.
- **Each has a test** that the table equals a full rebuild after a mix of appends, withdrawals,
  re-segmentation and deletion.
- A merely faster full scan is not the fix where an incremental one is affordable.

First table, `met_word (document_id, lexeme_id)`: the words of each document met in a read,
played, looked-up or checked stretch outside withdrawn sessions, which a card needs for its
sentence. A new stretch adds its words; tokens written or a session withdrawn recompute that
document's rows from its own encounters.
