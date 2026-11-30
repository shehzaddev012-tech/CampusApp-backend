-- Chat stage 3: voice messages. An attachment can now be 'audio', which always has a length.
-- Only widens a check and adds a nullable column; existing pictures and documents are untouched.

ALTER TABLE message_attachments DROP CONSTRAINT message_attachments_kind_check;
ALTER TABLE message_attachments ADD CONSTRAINT message_attachments_kind_check CHECK (kind IN ('image', 'file', 'audio'));

ALTER TABLE message_attachments ADD COLUMN duration_ms integer;
ALTER TABLE message_attachments ADD CONSTRAINT message_attachments_audio_duration_check
  CHECK ((kind = 'audio') = (duration_ms IS NOT NULL) AND (duration_ms IS NULL OR duration_ms BETWEEN 500 AND 600000));
