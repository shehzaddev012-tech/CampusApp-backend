-- Chat stage 2: group invite codes, a pinned message per room, and @mentions.
-- Only adds columns and an index; nothing existing changes meaning.

ALTER TABLE conversations
  ADD COLUMN invite_code       text,
  ADD COLUMN pinned_message_id uuid;

-- A code opens exactly one group; turning the code off (or making a new one) stops the old one working.
CREATE UNIQUE INDEX conversations_invite_code_key ON conversations (invite_code) WHERE invite_code IS NOT NULL;

-- If the pinned message row is ever really removed, the pin just disappears.
ALTER TABLE conversations
  ADD CONSTRAINT conversations_pinned_message_fk FOREIGN KEY (pinned_message_id) REFERENCES messages (id) ON DELETE SET NULL;

-- People tagged with @ in a message. Only people who are in the room are ever stored.
ALTER TABLE messages ADD COLUMN mentions uuid[] NOT NULL DEFAULT '{}';
