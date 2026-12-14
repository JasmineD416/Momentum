-- How each File chart file ended, and when, for the PNC dashboard.
--   Settled – Closed section: 'Settled' or 'Closed without monetary settlement' (for example, a dismissal without costs)
--   Transferred section:      'Transferred out'
-- The date is the day it closed or transferred out (Toronto). Files already in those sections have no date, so they
-- aren't counted until someone records one.
ALTER TABLE file_chart ADD COLUMN outcome TEXT NOT NULL DEFAULT '' CHECK (outcome IN ('', 'Settled', 'Closed without monetary settlement', 'Transferred out'));
ALTER TABLE file_chart ADD COLUMN outcome_date TEXT NOT NULL DEFAULT '';
UPDATE file_chart SET outcome = 'Transferred out' WHERE section = 'transferred';
CREATE INDEX file_chart_outcome ON file_chart (outcome, outcome_date);
