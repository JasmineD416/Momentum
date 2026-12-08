-- Publishing Studio: feedback sits under each uploaded version, and a message can carry a link and one document
-- (for example marked-up pages) so revisions are explained properly. The document is stored with the message.
ALTER TABLE pub_feedback ADD COLUMN link TEXT NOT NULL DEFAULT '';
ALTER TABLE pub_feedback ADD COLUMN attach_name TEXT NOT NULL DEFAULT '';
ALTER TABLE pub_feedback ADD COLUMN attach_type TEXT NOT NULL DEFAULT '';
ALTER TABLE pub_feedback ADD COLUMN attach_size INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pub_feedback ADD COLUMN attach_data BLOB;
