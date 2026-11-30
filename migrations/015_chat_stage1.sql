-- Module 15, stage 1 of the messaging upgrade: per-person chat state (pin, archive, mute, unread, clear, remove from list),
-- edited and forwarded messages, starred messages, and full-text search of message text.
-- Everything here is per person or additive: nothing another participant sees changes when one person archives, mutes or clears.

-- One row per person per conversation, created the first time they change something.
CREATE TABLE conversation_user_state (
  conversation_id uuid NOT NULL,
  university_id   text NOT NULL,
  user_id         uuid NOT NULL,
  pinned_at       timestamptz,                         -- set = pinned (newest pin first)
  archived_at     timestamptz,                         -- set = in "Archived"; stays there until the person restores it
  muted_until     timestamptz,                         -- in the future (or 'infinity') = no push notifications
  marked_unread   boolean NOT NULL DEFAULT false,      -- "mark as unread": a dot until the chat is opened
  cleared_at      timestamptz,                         -- "clear chat": this person sees nothing older than this
  removed_at      timestamptz,                         -- "delete chat": off the list until a newer message arrives
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, user_id),
  FOREIGN KEY (conversation_id, university_id) REFERENCES conversations (id, university_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, university_id)         REFERENCES memberships (user_id, university_id) ON DELETE CASCADE
);
CREATE INDEX conversation_user_state_user_idx ON conversation_user_state (user_id);

-- Edited and forwarded messages. `forwarded_from_user` is the person who wrote the text originally (kept even through
-- several forwards), so the new chat can say "Forwarded from Ayesha". It carries no link back to the original chat.
ALTER TABLE messages
  ADD COLUMN edited_at           timestamptz,
  ADD COLUMN forwarded           boolean NOT NULL DEFAULT false,
  ADD COLUMN forwarded_from_user uuid REFERENCES users (id) ON DELETE SET NULL;

-- Starred messages are private to the person who starred them. They go away with the message.
CREATE TABLE message_stars (
  message_id    uuid NOT NULL,
  university_id text NOT NULL,
  user_id       uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id),
  FOREIGN KEY (message_id, university_id) REFERENCES messages (id, university_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, university_id)    REFERENCES memberships (user_id, university_id) ON DELETE CASCADE
);
CREATE INDEX message_stars_user_idx ON message_stars (user_id, created_at DESC);

-- Searching message text. 'simple' = no stemming, which suits English mixed with Urdu written in Latin letters.
CREATE INDEX messages_body_fts_idx ON messages USING gin (to_tsvector('simple', body)) WHERE kind = 'text' AND deleted_at IS NULL;
