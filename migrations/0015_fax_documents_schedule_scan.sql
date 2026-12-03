-- Fax Centre: page editing (reorder, remove, rotate pages of each document), scheduled sending, and virus scanning.

-- Pages to send, in order, as JSON [{"p": original page index from 0, "r": extra rotation 0/90/180/270}]. NULL = every page as uploaded.
ALTER TABLE fax_documents ADD COLUMN page_ops TEXT;
-- Pages in the converted document before any editing (fax_documents.pages is the count after editing).
ALTER TABLE fax_documents ADD COLUMN source_pages INTEGER NOT NULL DEFAULT 0;
UPDATE fax_documents SET source_pages = pages;
-- What the file was before conversion to PDF (pdf, image, tiff, office), for the record.
ALTER TABLE fax_documents ADD COLUMN source_type TEXT NOT NULL DEFAULT '';
-- Virus scan: '' (not scanned: no scanner configured), 'Clean', or 'Infected' (received faxes only; infected uploads are refused).
ALTER TABLE fax_documents ADD COLUMN scan_status TEXT NOT NULL DEFAULT '';
ALTER TABLE fax_documents ADD COLUMN scan_detail TEXT NOT NULL DEFAULT '';

-- Scheduled sending: a Queued fax isn't submitted before this time (UTC). NULL = as soon as possible.
ALTER TABLE fax_records ADD COLUMN scheduled_at TEXT;
CREATE INDEX fax_records_due ON fax_records (status, scheduled_at, next_retry_at);
