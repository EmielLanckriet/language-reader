-- Words met in each document (ADR-0051).
--
-- `met_word` is DERIVED: the words of each document inside a read, played, looked-up or checked
-- stretch outside withdrawn sessions, which a card needs for its sentence. Kept as records arrive
-- (repository.ts, `MET_WORD_PAIRS` is its rebuild); filled here as a rebuild would.

CREATE TABLE met_word (
  document_id INTEGER NOT NULL,
  lexeme_id   INTEGER NOT NULL,
  PRIMARY KEY (document_id, lexeme_id)
);

CREATE INDEX met_word_lexeme ON met_word (lexeme_id);

INSERT INTO met_word (document_id, lexeme_id)
SELECT DISTINCT t.document_id, t.lexeme_id
  FROM (SELECT DISTINCT document_id, from_offset, to_offset FROM encounter
         WHERE kind IN ('read', 'played', 'lookup', 'check')
           AND (session_id IS NULL OR session_id NOT IN
                (SELECT session_id FROM encounter WHERE kind = 'withdrawn' AND session_id IS NOT NULL))) e
  JOIN token t ON t.document_id = e.document_id
   AND t.start >= e.from_offset AND t.start <= e.to_offset AND t.end <= e.to_offset
 WHERE t.lexeme_id IS NOT NULL;
