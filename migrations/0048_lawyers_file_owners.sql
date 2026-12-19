-- Only lawyers own files in the JD Law file chart. People › Edit has a Lawyer tick box (only Jasmine can change it);
-- Jasmine (the Owner) is a lawyer. For now every open file (Active, Verify – Intake, Transferred) is hers.
ALTER TABLE members ADD COLUMN lawyer INTEGER NOT NULL DEFAULT 0 CHECK (lawyer IN (0, 1));
UPDATE members SET lawyer = 1 WHERE role = 'Owner';
UPDATE file_chart SET owner_id = (SELECT id FROM members WHERE role = 'Owner'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), rev = rev + 1
  WHERE section IN ('active', 'intake', 'transferred') AND EXISTS (SELECT 1 FROM members WHERE role = 'Owner')
    AND owner_id IS NOT (SELECT id FROM members WHERE role = 'Owner');
