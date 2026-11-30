import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import multipart from '@fastify/multipart';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { withTx, type Db } from '../db/pool.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { postSystemMessage } from '../chat/system.js';
import { ms, parse, uuid } from '../lib/http.js';
import { readMultipart } from '../lib/multipart.js';
import { MAX_UPLOAD_BYTES, processImage } from '../media/image.js';
import { signedPath, verifySignature } from '../media/signedUrl.js';
import { emptyTrash } from '../media/trash.js';
import type { Routes } from './types.js';

export interface ConvRow {
  id: string;
  kind: 'dm' | 'society' | 'group' | 'custom';
  user_a: string | null;
  user_b: string | null;
  society_id: string | null;
  group_id: string | null;
  /** Groups people made themselves: the group name, my role, and when I joined (I see nothing older). */
  name: string | null;
  only_admins_post: boolean;
  my_role: 'member' | 'admin' | null;
  joined_at: Date | null;
  /** When I last cleared this chat (I see nothing older). */
  cleared_at: Date | null;
  pinned_message_id: string | null;
}

/** Rooms where someone can be an admin: groups students made (their admins) and society rooms (the society head). */
export const hasAdmins = (conv: ConvRow) => conv.kind === 'custom' || conv.kind === 'society';

/** The oldest moment I may see in a conversation: when I joined a group, or when I last cleared the chat. */
export function floorOf(conv: ConvRow): Date | null {
  const a = conv.kind === 'custom' ? conv.joined_at : null;
  const b = conv.cleared_at;
  return a && b ? (a > b ? a : b) : (a ?? b);
}

/** SQL: may `me` read conversation `c`? (The same rule as findAccessible, for queries that look at many chats at once.) */
export const canSeeSql = (c: string, me: string) =>
  `((${c}.kind = 'dm' AND ${me} IN (${c}.user_a, ${c}.user_b))
    OR (${c}.kind = 'custom' AND EXISTS (SELECT 1 FROM conversation_members cmx WHERE cmx.conversation_id = ${c}.id AND cmx.user_id = ${me}))
    OR (${c}.kind = 'society' AND EXISTS (SELECT 1 FROM society_members smx WHERE smx.society_id = ${c}.society_id AND smx.user_id = ${me}))
    OR (${c}.kind = 'group' AND EXISTS (SELECT 1 FROM study_group_members gmx WHERE gmx.group_id = ${c}.group_id AND gmx.user_id = ${me})))`;

/** Turns what someone typed into a safe prefix query ("proj exam" becomes "proj:* & exam:*"), or null when there is no usable word. */
export function searchQuery(raw: string): { query: string; words: string[] } | null {
  const words = (raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 6).map(w => w.slice(0, 40));
  return words.length === 0 ? null : { query: words.map(w => `${w}:*`).join(' & '), words };
}

/** A short piece of `body` around the first searched word, for the result list. */
export function snippetOf(body: string, words: string[]): string {
  const lower = body.toLowerCase();
  const hits = words.map(w => lower.indexOf(w)).filter(i => i >= 0);
  const start = Math.max(0, (hits.length > 0 ? Math.min(...hits) : 0) - 30);
  return `${start > 0 ? '…' : ''}${body.slice(start, start + 120)}${start + 120 < body.length ? '…' : ''}`;
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`);

/** The reactions people can use (like WhatsApp's quick row). */
export const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'] as const;

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_DAY = 100;
const DELETE_FOR_EVERYONE_MS = 2 * 24 * 3_600_000;

const OFFICE: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/**
 * Is this a document we accept? A PDF must start with "%PDF-"; a Word, Excel or PowerPoint file is a zip
 * ("PK") with the matching extension. Anything else (including executables) is not accepted as a document.
 * The file is stored under a name WE choose and is only ever served as a download.
 */
export function detectDocument(data: Buffer, originalName: string): { ext: string; mime: string } | null {
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { ext: 'pdf', mime: 'application/pdf' };
  }
  const ext = originalName.toLowerCase().split('.').pop() ?? '';
  if (OFFICE[ext] && data.length > 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04) {
    return { ext, mime: OFFICE[ext] as string };
  }
  return null;
}

/**
 * Is this a voice message the app recorded? Phones record AAC in an MP4/3GP container ("ftyp"), raw AAC (ADTS),
 * Ogg or WebM. It is stored under a name WE choose and only ever served as audio (never as a page).
 */
export function detectAudio(data: Buffer): { ext: string; mime: string } | null {
  if (data.length < 12) {
    return null;
  }
  if (data.subarray(4, 8).toString('latin1') === 'ftyp') {
    return { ext: 'm4a', mime: 'audio/mp4' };
  }
  if (data.subarray(0, 4).toString('latin1') === 'OggS') {
    return { ext: 'ogg', mime: 'audio/ogg' };
  }
  if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return { ext: 'webm', mime: 'audio/webm' };
  }
  if (data[0] === 0xff && ((data[1] as number) & 0xf6) === 0xf0) {
    return { ext: 'aac', mime: 'audio/aac' };
  }
  return null;
}

const MIN_VOICE_MS = 500;
const MAX_VOICE_MS = 10 * 60_000;

/** A name that is safe to show and to put in a download header. */
const cleanName = (raw: string, ext: string): string => {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f"<>|:*?]/g, '').trim().slice(0, 100);
  return cleaned.length > 0 ? cleaned : `file.${ext}`;
};

/** The conversation, if this person may use it (null otherwise). The single place that decides who can read a chat. */
export async function findAccessible(db: Db, id: string, universityId: string, userId: string): Promise<ConvRow | null> {
  const { rows } = await db.query<ConvRow>(
    `SELECT c.id, c.kind, c.user_a, c.user_b, c.society_id, c.group_id, c.name, c.only_admins_post, c.pinned_message_id,
            COALESCE(cm.role, CASE WHEN smh.role = 'head' THEN 'admin' END) AS my_role, cm.joined_at, cus.cleared_at
       FROM conversations c
       LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $3
       LEFT JOIN society_members smh ON smh.society_id = c.society_id AND smh.user_id = $3
       LEFT JOIN conversation_user_state cus ON cus.conversation_id = c.id AND cus.user_id = $3
      WHERE c.id = $1 AND c.university_id = $2
        AND ((c.kind = 'dm' AND $3 IN (c.user_a, c.user_b))
          OR (c.kind = 'custom' AND cm.user_id IS NOT NULL)
          OR (c.kind = 'society' AND EXISTS (SELECT 1 FROM society_members sm WHERE sm.society_id = c.society_id AND sm.user_id = $3))
          OR (c.kind = 'group' AND EXISTS (SELECT 1 FROM study_group_members gm WHERE gm.group_id = c.group_id AND gm.user_id = $3)))`,
    [id, universityId, userId],
  );
  return rows[0] ?? null;
}

/** Everybody in the conversation except `except`. */
export async function audienceOf(db: Db, conv: ConvRow, except: string): Promise<string[]> {
  if (conv.kind === 'dm') {
    return [conv.user_a === except ? conv.user_b : conv.user_a].filter((u): u is string => u !== null);
  }
  const sql: Record<string, [string, unknown]> = {
    society: ['SELECT user_id FROM society_members WHERE society_id = $1', conv.society_id],
    group: ['SELECT user_id FROM study_group_members WHERE group_id = $1', conv.group_id],
    custom: ['SELECT user_id FROM conversation_members WHERE conversation_id = $1', conv.id],
  };
  const [text, arg] = sql[conv.kind]!;
  return (await db.query<{ user_id: string }>(text, [arg])).rows.map(r => r.user_id).filter(u => u !== except);
}

/**
 * Chat. A conversation is one of: a one-to-one chat, a society's room (members only), a study group's room
 * (members only) or a group students made themselves. Who can read a room is decided by the rows that already say
 * who belongs to it, so there is no second list to keep in step. The app is nudged over a WebSocket when something
 * new arrives (see realtime) and asks the normal endpoints for the content.
 */
export const chatRoutes: Routes = async (app, { deps, guards }) => {
  const { config, pool, push, hub, storage } = deps;
  const member = { preHandler: guards.member };
  const limit = (max: number) => ({ config: { rateLimit: { max: config.nodeEnv === 'test' ? 100_000 : max, timeWindow: '1 minute' } } });

  await app.register(multipart, { limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 4, parts: 6 } });

  /** Is either person blocking the other? */
  async function blocked(db: Db, a: string, b: string): Promise<boolean> {
    const r = await db.query('SELECT 1 FROM user_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)', [a, b]);
    return (r.rowCount ?? 0) > 0;
  }

  /** The conversation, if this person may use it. Otherwise "not found" (never reveals that it exists). */
  async function access(db: Db, id: string, universityId: string, userId: string): Promise<ConvRow> {
    const conv = await findAccessible(db, id, universityId, userId);
    if (!conv) {
      throw notFound('Conversation not found.');
    }
    return conv;
  }

  async function room(kind: 'society' | 'group', targetId: string, universityId: string): Promise<string> {
    const col = kind === 'society' ? 'society_id' : 'group_id';
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO conversations (university_id, kind, ${col}) VALUES ($1, $2, $3)
       ON CONFLICT (${col}) WHERE kind = '${kind}' DO UPDATE SET kind = conversations.kind RETURNING id`,
      [universityId, kind, targetId],
    );
    return (rows[0] as { id: string }).id;
  }

  // -- list -------------------------------------------------------------------
  interface ListRow {
    id: string; kind: string; title: string; other_id: string | null; other_photo: string | null; society_id: string | null; group_id: string | null; last_body: string | null; last_at: Date | null; last_sender: string | null; unread: number; members: number | null;
    pinned_at: Date | null; archived_at: Date | null; muted_ms: number | null; marked_unread: boolean | null;
  }

  /** My chat list. `archived` = only the chats I archived; otherwise everything else. Pinned chats come first. */
  async function listChats(m: { userId: string; universityId: string }, archived: boolean): Promise<ListRow[]> {
    const { rows } = await pool.query<ListRow>(
      `SELECT c.id, c.kind, c.society_id, c.group_id,
              CASE c.kind WHEN 'dm' THEN ou.name WHEN 'society' THEN s.name WHEN 'custom' THEN c.name ELSE g.title END AS title,
              CASE WHEN c.kind = 'dm' THEN ou.id END AS other_id,
              CASE WHEN c.kind = 'dm' THEN ou.photo_url END AS other_photo,
              lm.body AS last_body, lm.created_at AS last_at, lu.name AS last_sender,
              (SELECT count(*)::int FROM messages x
                WHERE x.conversation_id = c.id AND x.sender_id <> $2 AND x.kind = 'text'
                  AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = x.id AND h.user_id = $2)
                  AND x.created_at >= COALESCE(GREATEST(cmj.joined_at, cus.cleared_at), 'epoch')
                  AND x.created_at > COALESCE((SELECT last_read_at FROM conversation_reads r WHERE r.conversation_id = c.id AND r.user_id = $2), 'epoch')) AS unread,
              CASE c.kind WHEN 'society' THEN (SELECT count(*)::int FROM society_members WHERE society_id = c.society_id)
                          WHEN 'group' THEN (SELECT count(*)::int FROM study_group_members WHERE group_id = c.group_id)
                          WHEN 'custom' THEN (SELECT count(*)::int FROM conversation_members WHERE conversation_id = c.id) END AS members,
              cus.pinned_at, cus.archived_at, cus.marked_unread,
              CASE WHEN cus.muted_until > now() THEN CASE WHEN cus.muted_until = 'infinity' THEN -1 ELSE (extract(epoch FROM cus.muted_until) * 1000)::float8 END END AS muted_ms
         FROM conversations c
         LEFT JOIN conversation_members cmj ON cmj.conversation_id = c.id AND cmj.user_id = $2
         LEFT JOIN conversation_user_state cus ON cus.conversation_id = c.id AND cus.user_id = $2
         LEFT JOIN users ou ON c.kind = 'dm' AND ou.id = CASE WHEN c.user_a = $2 THEN c.user_b ELSE c.user_a END
         LEFT JOIN societies s ON s.id = c.society_id
         LEFT JOIN study_groups g ON g.id = c.group_id
         LEFT JOIN LATERAL (
           SELECT CASE WHEN x.deleted_at IS NOT NULL THEN '🚫 This message was deleted'
                       WHEN x.body <> '' THEN x.body
                       WHEN at.kind = 'image' THEN '📷 Photo'
                       WHEN at.kind = 'audio' THEN '🎤 Voice message (' || (at.duration_ms / 60000) || ':' || lpad(((at.duration_ms / 1000) % 60)::text, 2, '0') || ')'
                       ELSE '📄 ' || COALESCE(at.name, 'Document') END AS body,
                  x.created_at, x.sender_id
             FROM messages x LEFT JOIN message_attachments at ON at.message_id = x.id
            WHERE x.conversation_id = c.id AND x.created_at >= COALESCE(GREATEST(cmj.joined_at, cus.cleared_at), 'epoch')
              AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = x.id AND h.user_id = $2)
            ORDER BY x.created_at DESC LIMIT 1) lm ON true
         LEFT JOIN users lu ON lu.id = lm.sender_id
        WHERE c.university_id = $1
          AND ((cus.archived_at IS NOT NULL) = $3)
          AND (cus.removed_at IS NULL OR lm.created_at > cus.removed_at)
          AND ((c.kind = 'dm' AND $2 IN (c.user_a, c.user_b)
                AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = c.user_a AND b.blocked_id = c.user_b) OR (b.blocker_id = c.user_b AND b.blocked_id = c.user_a))
                AND (lm.body IS NOT NULL OR (cus.cleared_at IS NOT NULL AND cus.removed_at IS NULL)))
            OR (c.kind = 'custom' AND cmj.user_id IS NOT NULL)
            OR (c.kind = 'society' AND EXISTS (SELECT 1 FROM society_members sm WHERE sm.society_id = c.society_id AND sm.user_id = $2))
            OR (c.kind = 'group' AND EXISTS (SELECT 1 FROM study_group_members gm WHERE gm.group_id = c.group_id AND gm.user_id = $2)))
        ORDER BY (cus.pinned_at IS NOT NULL) DESC, cus.pinned_at DESC NULLS LAST, COALESCE(lm.created_at, c.created_at) DESC LIMIT 100`,
      [m.universityId, m.userId, archived],
    );
    return rows;
  }

  const listDto = (r: ListRow) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    otherUserId: r.other_id,
    otherPhotoUrl: r.other_photo,
    targetId: r.kind === 'society' ? r.society_id : r.kind === 'group' ? r.group_id : null,
    memberCount: r.members,
    lastMessage: r.last_body ? { body: r.last_body, at: ms(r.last_at), sender: r.last_sender } : null,
    unread: r.unread,
    pinned: r.pinned_at !== null,
    archived: r.archived_at !== null,
    muted: r.muted_ms !== null,
    /** When the mute ends (ms); null while muted = for good. */
    mutedUntil: r.muted_ms !== null && r.muted_ms > 0 ? r.muted_ms : null,
    markedUnread: r.marked_unread === true,
  });

  app.get<{ Querystring: { scope?: string } }>('/chats', member, async req => {
    const m = req.member!;
    const scope = parse(z.enum(['main', 'archived']).default('main'), req.query.scope);
    // Make sure every society and group I belong to has its room.
    const [socs, grps] = await Promise.all([
      pool.query<{ id: string }>('SELECT society_id AS id FROM society_members WHERE user_id = $1', [m.userId]),
      pool.query<{ id: string }>('SELECT group_id AS id FROM study_group_members WHERE user_id = $1', [m.userId]),
    ]);
    await Promise.all([...socs.rows.map(s => room('society', s.id, m.universityId)), ...grps.rows.map(g => room('group', g.id, m.universityId))]);

    const rows = await listChats(m, scope === 'archived');
    if (scope === 'archived') {
      return { chats: rows.map(listDto) };
    }
    // The "Archived" row at the top of the list: how many chats are in there and whether any has news.
    const any = await pool.query('SELECT 1 FROM conversation_user_state WHERE user_id = $1 AND archived_at IS NOT NULL LIMIT 1', [m.userId]);
    const archivedRows = any.rowCount ? await listChats(m, true) : [];
    return {
      chats: rows.map(listDto),
      archived: { count: archivedRows.length, unread: archivedRows.filter(r => r.unread > 0 || r.marked_unread).length },
    };
  });

  // The room of a society or study group I belong to.
  for (const kind of ['society', 'group'] as const) {
    app.get<{ Params: { id: string } }>(`/chats/${kind}/:id`, member, async req => {
      const m = req.member!;
      const targetId = uuid(req.params.id);
      const isIn = kind === 'society'
        ? await pool.query('SELECT s.name AS title FROM society_members sm JOIN societies s ON s.id = sm.society_id WHERE sm.society_id = $1 AND sm.user_id = $2 AND s.university_id = $3', [targetId, m.userId, m.universityId])
        : await pool.query('SELECT g.title FROM study_group_members gm JOIN study_groups g ON g.id = gm.group_id WHERE gm.group_id = $1 AND gm.user_id = $2 AND g.university_id = $3', [targetId, m.userId, m.universityId]);
      const row = isIn.rows[0] as { title: string } | undefined;
      if (!row) {
        throw forbidden('Join first to open the chat.');
      }
      return { id: await room(kind, targetId, m.universityId), title: row.title };
    });
  }

  // -- people (to start a chat) ----------------------------------------------
  app.get<{ Querystring: { q?: string } }>('/people', member, async req => {
    const m = req.member!;
    // Without a search word this is the whole contact list (everyone at the university, A to Z).
    const q = parse(z.object({ q: z.string().trim().max(60).optional() }), req.query).q ?? '';
    const { rows } = await pool.query<{ id: string; name: string; photo_url: string | null; department: string; batch: string }>(
      `SELECT u.id, u.name, u.photo_url, mem.department, mem.batch FROM memberships mem JOIN users u ON u.id = mem.user_id
        WHERE mem.university_id = $1 AND mem.status = 'active' AND mem.user_id <> $2 AND u.name ILIKE $3
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = $2 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $2))
        ORDER BY u.name LIMIT 200`,
      [m.universityId, m.userId, `%${likeEscape(q)}%`],
    );
    return { people: rows.map(r => ({ uid: r.id, name: r.name, photoUrl: r.photo_url, department: r.department, batch: r.batch })) };
  });

  // One person's public card (what you see when you tap their name in a chat). No email, no student ID.
  app.get<{ Params: { id: string } }>('/people/:id', member, async req => {
    const m = req.member!;
    const id = uuid(req.params.id);
    const who = await pool.query<{ name: string; photo_url: string | null; department: string; role: string; created_at: Date }>(
      `SELECT u.name, u.photo_url, mem.department, mem.role, mem.created_at
         FROM memberships mem JOIN users u ON u.id = mem.user_id
        WHERE mem.user_id = $1 AND mem.university_id = $2 AND mem.status = 'active'`,
      [id, m.universityId],
    );
    const p = who.rows[0];
    if (!p || (await blocked(pool, m.userId, id))) {
      throw notFound('That person was not found.');
    }
    const soc = await pool.query<{ id: string; name: string; role: string }>(
      `SELECT s.id, s.name, sm.role FROM society_members sm JOIN societies s ON s.id = sm.society_id
        WHERE sm.user_id = $1 AND s.university_id = $2 ORDER BY (sm.role = 'head') DESC, s.name`,
      [id, m.universityId],
    );
    return {
      uid: id,
      name: p.name,
      photoUrl: p.photo_url,
      department: p.department,
      role: p.role,
      joinedAt: ms(p.created_at),
      societies: soc.rows.map(s => ({ id: s.id, name: s.name, head: s.role === 'head' })),
    };
  });

  // -- start / find a one-to-one chat -----------------------------------------
  app.post('/chats/dm', member, async (req, reply) => {
    const m = req.member!;
    const { userId } = parse(z.object({ userId: z.string().uuid() }), req.body);
    if (userId === m.userId) {
      throw badRequest('You cannot message yourself.');
    }
    const other = await pool.query<{ name: string }>(
      `SELECT u.name FROM memberships mem JOIN users u ON u.id = mem.user_id WHERE mem.user_id = $1 AND mem.university_id = $2 AND mem.status = 'active'`,
      [userId, m.universityId],
    );
    if (!other.rows[0]) {
      throw notFound('That student was not found.');
    }
    if (await blocked(pool, m.userId, userId)) {
      throw forbidden('You cannot message this person.');
    }
    const [a, b] = m.userId < userId ? [m.userId, userId] : [userId, m.userId];
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO conversations (university_id, kind, user_a, user_b) VALUES ($1, 'dm', $2, $3)
       ON CONFLICT (university_id, user_a, user_b) WHERE kind = 'dm' DO UPDATE SET kind = conversations.kind RETURNING id`,
      [m.universityId, a, b],
    );
    return reply.status(200).send({ id: (rows[0] as { id: string }).id, title: other.rows[0].name });
  });

  // ── messages ───────────────────────────────────────────────────────────────

  interface MessageRow {
    id: string;
    sender_id: string;
    name: string;
    body: string;
    created_at: Date;
    att_id: string | null;
    att_kind: 'image' | 'file' | 'audio' | null;
    att_duration: number | null;
    att_name: string | null;
    att_mime: string | null;
    att_bytes: number | null;
    att_width: number | null;
    att_height: number | null;
    kind: 'text' | 'system';
    deleted_at: Date | null;
    rt_id: string | null;
    rt_name: string | null;
    rt_body: string | null;
    rt_att_kind: 'image' | 'file' | 'audio' | null;
    rt_deleted: Date | null;
    reactions: { emoji: string; count: number; mine: boolean }[];
    edited_at: Date | null;
    forwarded: boolean;
    fwd_id: string | null;
    fwd_name: string | null;
    starred: boolean;
    mention_list: { uid: string; name: string }[];
  }

  /** The columns of a message, with its attachment and its reactions (`$me` is the placeholder holding my user id). */
  const messageColumns = (me: string) => `
    x.id, x.sender_id, u.name, x.body, x.created_at,
    a.id AS att_id, a.kind AS att_kind, a.name AS att_name, a.mime AS att_mime, a.bytes AS att_bytes, a.width AS att_width, a.height AS att_height, a.duration_ms AS att_duration,
    x.kind, x.deleted_at, rm.id AS rt_id, ru.name AS rt_name, rm.body AS rt_body, ra.kind AS rt_att_kind, rm.deleted_at AS rt_deleted,
    COALESCE((SELECT json_agg(json_build_object('emoji', r.emoji, 'count', r.n, 'mine', r.mine) ORDER BY r.first_at)
                FROM (SELECT emoji, count(*)::int AS n, bool_or(user_id = ${me}) AS mine, min(created_at) AS first_at
                        FROM message_reactions WHERE message_id = x.id GROUP BY emoji) r), '[]'::json) AS reactions,
    x.edited_at, x.forwarded, x.forwarded_from_user AS fwd_id, fu.name AS fwd_name,
    EXISTS (SELECT 1 FROM message_stars st WHERE st.message_id = x.id AND st.user_id = ${me}) AS starred,
    CASE WHEN cardinality(x.mentions) = 0 THEN '[]'::json
         ELSE (SELECT COALESCE(json_agg(json_build_object('uid', mu.id, 'name', mu.name)), '[]'::json) FROM users mu WHERE mu.id = ANY(x.mentions)) END AS mention_list`;
  const messageFrom = `FROM messages x JOIN users u ON u.id = x.sender_id LEFT JOIN message_attachments a ON a.message_id = x.id
    LEFT JOIN messages rm ON rm.id = x.reply_to LEFT JOIN users ru ON ru.id = rm.sender_id LEFT JOIN message_attachments ra ON ra.message_id = rm.id
    LEFT JOIN users fu ON fu.id = x.forwarded_from_user`;

  const messageDto = (r: MessageRow, me: string) => ({
    id: r.id,
    kind: r.kind,
    senderId: r.sender_id,
    senderName: r.name,
    // A message deleted for everyone keeps its place but loses its content.
    body: r.deleted_at ? '' : r.body,
    deleted: r.deleted_at !== null,
    createdAt: ms(r.created_at),
    mine: r.sender_id === me,
    replyTo:
      r.rt_id && !r.deleted_at
        ? { id: r.rt_id, senderName: r.rt_name ?? '', body: r.rt_deleted ? '' : (r.rt_body ?? '').slice(0, 200), attachmentKind: r.rt_deleted ? null : r.rt_att_kind, deleted: r.rt_deleted !== null }
        : null,
    attachment: r.att_id && !r.deleted_at
      ? {
          kind: r.att_kind,
          name: r.att_name,
          mime: r.att_mime,
          bytes: r.att_bytes,
          url: signedPath(config, 'chat', r.att_id, r.att_kind === 'file' ? 'file' : 'full'),
          durationMs: r.att_kind === 'audio' ? r.att_duration : null,
          thumbUrl: r.att_kind === 'image' ? signedPath(config, 'chat', r.att_id, 'thumb') : null,
          width: r.att_width,
          height: r.att_height,
        }
      : null,
    reactions: r.deleted_at ? [] : r.reactions,
    edited: !r.deleted_at && r.edited_at !== null,
    editedAt: !r.deleted_at ? ms(r.edited_at) : null,
    /** A forwarded message says who wrote it first (the name may be missing if that person left). */
    forwarded: !r.deleted_at && r.forwarded ? { fromName: r.fwd_name, fromMine: r.fwd_id === me } : null,
    starred: !r.deleted_at && r.starred,
    /** People tagged with @ in this message (the app highlights their names). */
    mentions: r.deleted_at ? [] : r.mention_list,
  });

  async function loadMessage(id: string, me: string): Promise<ReturnType<typeof messageDto>> {
    const { rows } = await pool.query<MessageRow>(`SELECT ${messageColumns('$2')} ${messageFrom} WHERE x.id = $1`, [id, me]);
    return messageDto(rows[0] as MessageRow, me);
  }

  /** Everybody who should hear about a change in this conversation, except `except`. */
  const audience = (conv: ConvRow, except: string) => audienceOf(pool, conv, except);

  /**
   * The ticks. For a one-to-one chat or a group the students made: how far everybody else has read, and how far
   * their phones have received it. (Society and study-group rooms are big and show no ticks.)
   */
  async function receiptsFor(conv: ConvRow, me: string): Promise<{ deliveredAt: number; readAt: number } | null> {
    if (conv.kind !== 'dm' && conv.kind !== 'custom') {
      return null;
    }
    const others = await audience(conv, me);
    if (others.length === 0) {
      return { deliveredAt: 0, readAt: 0 };
    }
    const { rows } = await pool.query<{ read_at: Date; delivered_at: Date }>(
      `SELECT min(COALESCE(r.last_read_at, 'epoch')) AS read_at,
              min(GREATEST(COALESCE(r.last_read_at, 'epoch'), COALESCE(r.last_delivered_at, 'epoch'))) AS delivered_at
         FROM unnest($2::uuid[]) AS o(user_id)
         LEFT JOIN conversation_reads r ON r.conversation_id = $1 AND r.user_id = o.user_id`,
      [conv.id, others],
    );
    return { deliveredAt: ms(rows[0]!.delivered_at) ?? 0, readAt: ms(rows[0]!.read_at) ?? 0 };
  }

  /**
   * "My phone has received this conversation" (the second tick). Only tells the others when something new was
   * really received, so two phones opening each other's chat can never nudge each other forever.
   */
  async function markDelivered(conv: ConvRow, userId: string, universityId: string) {
    const { rows } = await pool.query<{ newer: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM messages x WHERE x.conversation_id = $1 AND x.sender_id <> $2
                         AND x.created_at > COALESCE((SELECT last_delivered_at FROM conversation_reads WHERE conversation_id = $1 AND user_id = $2), 'epoch')) AS newer`,
      [conv.id, userId],
    );
    if (!rows[0]?.newer) {
      return;
    }
    await pool.query(
      `INSERT INTO conversation_reads (conversation_id, university_id, user_id, last_read_at, last_delivered_at) VALUES ($1, $2, $3, 'epoch', now())
       ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_delivered_at = now()`,
      [conv.id, universityId, userId],
    );
    hub.notify(await audience(conv, userId), { type: 'chat', conversationId: conv.id });
  }

  /** "I have read it" (the blue ticks). Same rule: the others hear about it only when something new was read. */
  async function markRead(conv: ConvRow, userId: string, universityId: string) {
    const { rows } = await pool.query<{ newer: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM messages x WHERE x.conversation_id = $1 AND x.sender_id <> $2
                         AND x.created_at > COALESCE((SELECT last_read_at FROM conversation_reads WHERE conversation_id = $1 AND user_id = $2), 'epoch')) AS newer`,
      [conv.id, userId],
    );
    await pool.query(
      `INSERT INTO conversation_reads (conversation_id, university_id, user_id, last_read_at, last_delivered_at) VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_at = now(), last_delivered_at = now()`,
      [conv.id, universityId, userId],
    );
    // Opening the chat also takes away a "marked as unread" dot.
    const dot = await pool.query('UPDATE conversation_user_state SET marked_unread = false, updated_at = now() WHERE conversation_id = $1 AND user_id = $2 AND marked_unread', [conv.id, userId]);
    if (dot.rowCount) {
      hub.notify([userId], { type: 'chat', conversationId: conv.id }); // my other phones update their list too
    }
    if (rows[0]?.newer) {
      hub.notify(await audience(conv, userId), { type: 'chat', conversationId: conv.id });
    }
  }

  /**
   * What the app needs to draw the room: may I write here, am I an admin of it, and which message is pinned.
   * (A pinned message that was deleted, or that I may not see, simply is not shown.)
   */
  async function roomOf(conv: ConvRow, me: string) {
    let pinned: { id: string; senderName: string; body: string; attachmentKind: 'image' | 'file' | 'audio' | null } | null = null;
    if (conv.pinned_message_id) {
      const { rows } = await pool.query<{ id: string; name: string; body: string; att_kind: 'image' | 'file' | 'audio' | null }>(
        `SELECT x.id, u.name, x.body, a.kind AS att_kind FROM messages x JOIN users u ON u.id = x.sender_id LEFT JOIN message_attachments a ON a.message_id = x.id
          WHERE x.id = $1 AND x.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = $2 AND b.blocked_id = x.sender_id)
            AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = x.id AND h.user_id = $2)
            AND ($3::timestamptz IS NULL OR x.created_at >= $3)`,
        [conv.pinned_message_id, me, floorOf(conv)],
      );
      const r = rows[0];
      pinned = r ? { id: r.id, senderName: r.name, body: r.body.slice(0, 120), attachmentKind: r.att_kind } : null;
    }
    const admin = hasAdmins(conv) && conv.my_role === 'admin';
    return { onlyAdminsPost: hasAdmins(conv) && conv.only_admins_post, canPost: !(hasAdmins(conv) && conv.only_admins_post) || admin, canAdmin: admin, pinned };
  }

  // Newest 50, oldest first. `after` (ms) returns only messages newer than that, `before` older ones.
  // `around` = a message id: 25 messages before it, it, and 25 after (used to jump to a search result or a starred message).
  app.get<{ Params: { id: string }; Querystring: { after?: string; before?: string; around?: string } }>('/chats/:id/messages', member, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const q = parse(z.object({ after: z.coerce.number().int().min(0).optional(), before: z.coerce.number().int().min(0).optional(), around: z.string().uuid().optional() }), req.query);
    // What I may see of this chat (blocked people, messages I deleted for myself, anything before I joined or cleared the chat).
    const visible = `x.conversation_id = $1
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = $2 AND b.blocked_id = x.sender_id)
          AND ($3::timestamptz IS NULL OR x.created_at >= $3)
          AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = x.id AND h.user_id = $2)`;
    const floor = floorOf(conv);
    if (q.around) {
      const target = await pool.query(`SELECT 1 FROM messages x WHERE ${visible} AND x.id = $4`, [conv.id, m.userId, floor, q.around]);
      if (!target.rowCount) {
        throw notFound('Message not found.');
      }
      const older = await pool.query<MessageRow>(`SELECT ${messageColumns('$2')} ${messageFrom} WHERE ${visible} AND x.created_at <= (SELECT created_at FROM messages WHERE id = $4) ORDER BY x.created_at DESC LIMIT 27`, [conv.id, m.userId, floor, q.around]);
      const newer = await pool.query<MessageRow>(`SELECT ${messageColumns('$2')} ${messageFrom} WHERE ${visible} AND x.created_at > (SELECT created_at FROM messages WHERE id = $4) ORDER BY x.created_at ASC LIMIT 26`, [conv.id, m.userId, floor, q.around]);
      await markDelivered(conv, m.userId, m.universityId);
      return {
        messages: [...older.rows.slice(0, 26).reverse(), ...newer.rows.slice(0, 25)].map(r => messageDto(r, m.userId)),
        receipts: await receiptsFor(conv, m.userId),
        hasOlder: older.rows.length > 26,
        hasNewer: newer.rows.length > 25,
        room: await roomOf(conv, m.userId),
      };
    }
    const { rows } = await pool.query<MessageRow>(
      `SELECT ${messageColumns('$2')} ${messageFrom}
        WHERE ${visible}
          AND ($4::bigint IS NULL OR date_trunc('milliseconds', x.created_at) > to_timestamp($4::double precision / 1000))
          AND ($5::bigint IS NULL OR date_trunc('milliseconds', x.created_at) < to_timestamp($5::double precision / 1000))
        ORDER BY x.created_at DESC LIMIT 50`,
      [conv.id, m.userId, floor, q.after ?? null, q.before ?? null],
    );
    // Fetching the messages means this phone has received them: that is the second tick for the sender.
    await markDelivered(conv, m.userId, m.universityId);
    return { messages: rows.reverse().map(r => messageDto(r, m.userId)), receipts: await receiptsFor(conv, m.userId), hasOlder: rows.length === 50 && q.after === undefined, hasNewer: false, room: await roomOf(conv, m.userId) };
  });

  interface Attachment {
    kind: 'image' | 'file' | 'audio';
    durationMs?: number | null;
    storageKey: string;
    thumbKey: string | null;
    name: string;
    mime: string;
    bytes: number;
    width: number | null;
    height: number | null;
  }

  /** Checks the rules, saves the message (with its attachment), and tells the other people. */
  async function deliver(req: FastifyRequest, conv: ConvRow, body: string, attachment: Attachment | null, replyTo: string | null = null, forwardedFrom: string | null = null, mentionIds: string[] = []) {
    const m = req.member!;
    // Only people who are really in this room can be tagged (and only in rooms with more than two people).
    let mentions: string[] = [];
    if (mentionIds.length > 0 && conv.kind !== 'dm') {
      const inRoom = new Set(await audience(conv, m.userId));
      mentions = [...new Set(mentionIds)].filter(id => inRoom.has(id)).slice(0, 10);
    }
    if (replyTo) {
      const quoted = await pool.query('SELECT 1 FROM messages WHERE id = $1 AND conversation_id = $2', [replyTo, conv.id]);
      if (!quoted.rowCount) {
        throw badRequest('The message you are replying to is not in this chat.');
      }
    }
    const peer = conv.kind === 'dm' ? (conv.user_a === m.userId ? conv.user_b : conv.user_a) : null;
    if (hasAdmins(conv) && conv.only_admins_post && conv.my_role !== 'admin') {
      throw forbidden(conv.kind === 'society' ? 'Only the society head can send messages here.' : 'Only the group admins can send messages here.');
    }
    if (peer) {
      if (await blocked(pool, m.userId, peer)) {
        throw forbidden('You cannot message this person.');
      }
      const still = await pool.query("SELECT 1 FROM memberships WHERE user_id = $1 AND university_id = $2 AND status = 'active'", [peer, m.universityId]);
      if (!still.rowCount) {
        throw conflict('This person is no longer available.', 'peer_unavailable');
      }
    }
    const sentId = await withTx(pool, async c => {
      const { rows } = await c.query<{ id: string; created_at: Date }>(
        'INSERT INTO messages (conversation_id, university_id, sender_id, body, reply_to, forwarded, forwarded_from_user, mentions) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[]) RETURNING id, created_at',
        [conv.id, m.universityId, m.userId, body, replyTo, forwardedFrom !== null, forwardedFrom, mentions],
      );
      const sent = rows[0] as { id: string; created_at: Date };
      if (attachment) {
        await c.query(
          `INSERT INTO message_attachments (message_id, university_id, kind, storage_key, thumb_key, name, mime, bytes, width, height, duration_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [sent.id, m.universityId, attachment.kind, attachment.storageKey, attachment.thumbKey, attachment.name, attachment.mime, attachment.bytes, attachment.width, attachment.height, attachment.durationMs ?? null],
        );
      }
      await c.query('UPDATE conversations SET last_message_at = $2 WHERE id = $1', [conv.id, sent.created_at]);
      await c.query(
        `INSERT INTO conversation_reads (conversation_id, university_id, user_id, last_read_at, last_delivered_at) VALUES ($1, $2, $3, now(), now())
         ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_at = now(), last_delivered_at = now()`,
        [conv.id, m.universityId, m.userId],
      );
      return sent.id;
    });
    // Tell everyone who is connected right now (no content in the nudge: the app fetches it the normal way).
    hub.notify(await audience(conv, m.userId), { type: 'chat', conversationId: conv.id });
    // A person-to-person message pings the other person, and so does a group the students made themselves
    // (everyone there chose to be in it). Society and study-group rooms stay quiet so they never turn into spam.
    const preview = body || (attachment?.kind === 'image' ? '📷 Photo' : attachment?.kind === 'audio' ? '🎤 Voice message' : `📄 ${attachment?.name ?? 'Document'}`);
    // Someone who muted the chat gets no notification (the message itself still arrives).
    const notMuted = `AND NOT EXISTS (SELECT 1 FROM conversation_user_state s WHERE s.conversation_id = $1 AND s.user_id = %U% AND s.muted_until > now())`;
    if (peer) {
      const quiet = await pool.query('SELECT 1 FROM conversation_user_state s WHERE s.conversation_id = $1 AND s.user_id = $2 AND s.muted_until > now()', [conv.id, peer]);
      if (!quiet.rowCount) {
        await push.sendToUsers([peer], { title: req.user!.name, body: preview.length > 80 ? `${preview.slice(0, 77)}...` : preview, data: { kind: 'chat' } });
      }
    } else if (conv.kind === 'custom') {
      const text = `${req.user!.name}: ${preview}`;
      const reachable = await pool.query<{ user_id: string }>(
        `SELECT user_id FROM conversation_members cm
          WHERE cm.conversation_id = $1 AND cm.user_id <> $2
            AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = cm.user_id AND b.blocked_id = $2)
            AND cm.user_id <> ALL($3::uuid[])
            ${notMuted.replace('%U%', 'cm.user_id')}`,
        [conv.id, m.userId, mentions],
      );
      await push.sendToUsers(reachable.rows.map(r => r.user_id), { title: conv.name ?? 'Group', body: text.length > 100 ? `${text.slice(0, 97)}...` : text, data: { kind: 'chat' } });
    }
    // Being tagged is the one thing that pings you in any room, even one you muted (unless you blocked the sender).
    if (mentions.length > 0) {
      const tagged = await pool.query<{ id: string }>(
        'SELECT u.id FROM unnest($1::uuid[]) AS t(id) JOIN users u ON u.id = t.id WHERE NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = t.id AND b.blocked_id = $2)',
        [mentions, m.userId],
      );
      const roomName = conv.kind === 'custom' ? (conv.name ?? 'a group') : conv.kind === 'society' ? 'your society' : 'a study group';
      await push.sendToUsers(tagged.rows.map(r => r.id), { title: `${req.user!.name} mentioned you in ${roomName}`, body: preview.length > 100 ? `${preview.slice(0, 97)}...` : preview, data: { kind: 'chat' } });
    }
    return loadMessage(sentId, m.userId);
  }

  app.post<{ Params: { id: string } }>('/chats/:id/messages', { preHandler: guards.member, ...limit(40) }, async (req, reply) => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const { body, replyTo, mentions } = parse(z.object({ body: z.string().trim().min(1).max(1000), replyTo: z.string().uuid().nullish(), mentions: z.array(z.string().uuid()).max(10).default([]) }), req.body);
    return reply.status(201).send(await deliver(req, conv, body, null, replyTo ?? null, null, mentions));
  });

  // A picture or a document (multipart: one file, and an optional text field "caption").
  // Pictures are decoded and re-saved (like every upload). Documents must really be a PDF or an Office file,
  // are never shown inline by a browser, and are always downloaded.
  app.post<{ Params: { id: string } }>('/chats/:id/attachments', { preHandler: guards.member, ...limit(20) }, async (req, reply) => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const { fields, files } = await readMultipart(req, { maxFiles: 1, maxBytes: MAX_FILE_BYTES });
    const file = files[0];
    if (!file) {
      throw badRequest('Choose a picture or a document to send.');
    }
    const caption = (fields.caption ?? '').trim();
    if (caption.length > 1000) {
      throw badRequest('The caption can have up to 1000 characters.');
    }
    const today = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM message_attachments a JOIN messages x ON x.id = a.message_id WHERE x.sender_id = $1 AND a.created_at > now() - interval '1 day'", [m.userId]);
    if ((today.rows[0]?.n ?? 0) >= MAX_ATTACHMENTS_PER_DAY) {
      throw new AppError(429, 'upload_limit', `You can send up to ${MAX_ATTACHMENTS_PER_DAY} pictures and documents a day.`);
    }
    const id = randomUUID();
    const dir = `${m.universityId}/chat`;
    const written: string[] = [];
    let attachment: Attachment;
    try {
      const voiceMs = fields.durationMs === undefined ? null : Math.round(Number(fields.durationMs));
      const doc = voiceMs === null ? detectDocument(file.data, file.name) : null;
      if (voiceMs !== null) {
        // A voice message: the app says how long it is, and the file must really be audio.
        if (!Number.isFinite(voiceMs) || voiceMs < MIN_VOICE_MS || voiceMs > MAX_VOICE_MS) {
          throw badRequest('A voice message can be from half a second to 10 minutes long.');
        }
        const audio = detectAudio(file.data);
        if (!audio) {
          throw badRequest('That is not a voice message we can use.');
        }
        const key = `${dir}/${id}.${audio.ext}`;
        await storage.put(key, file.data, audio.mime);
        written.push(key);
        attachment = { kind: 'audio', storageKey: key, thumbKey: null, name: `voice.${audio.ext}`, mime: audio.mime, bytes: file.data.length, width: null, height: null, durationMs: voiceMs };
      } else if (doc) {
        const key = `${dir}/${id}.${doc.ext}`;
        await storage.put(key, file.data, doc.mime);
        written.push(key);
        attachment = { kind: 'file', storageKey: key, thumbKey: null, name: cleanName(file.name, doc.ext), mime: doc.mime, bytes: file.data.length, width: null, height: null };
      } else {
        if (file.data.length > MAX_UPLOAD_BYTES) {
          throw new AppError(413, 'file_too_large', `A picture can be up to ${Math.round(MAX_UPLOAD_BYTES / 1_048_576)} MB.`);
        }
        let image;
        try {
          image = await processImage(file.data);
        } catch {
          throw badRequest('You can send pictures (JPEG, PNG, WebP) and documents (PDF, Word, Excel, PowerPoint).');
        }
        written.push(`${dir}/${id}.jpg`, `${dir}/${id}_t.jpg`);
        await storage.put(`${dir}/${id}.jpg`, image.full, 'image/jpeg');
        await storage.put(`${dir}/${id}_t.jpg`, image.thumb, 'image/jpeg');
        attachment = { kind: 'image', storageKey: `${dir}/${id}.jpg`, thumbKey: `${dir}/${id}_t.jpg`, name: cleanName(file.name, 'jpg'), mime: 'image/jpeg', bytes: image.full.length, width: image.width, height: image.height };
      }
      const replyTo = /^[0-9a-f-]{36}$/i.test(fields.replyTo ?? '') ? (fields.replyTo as string) : null;
      const message = await deliver(req, conv, caption, attachment, replyTo);
      void emptyTrash(pool, storage).catch(() => undefined);
      return reply.status(201).send(message);
    } catch (err) {
      await Promise.all(written.map(k => storage.delete(k).catch(() => undefined))); // nothing half-saved is left behind
      throw err;
    }
  });

  // The file itself: the signed link is the proof (see media/signedUrl.ts). Pictures show; documents download.
  app.get<{ Params: { id: string; variant: string }; Querystring: { exp?: string; sig?: string } }>('/chat-files/:id/:variant', async (req, reply) => {
    const { id, variant } = req.params;
    if (!['full', 'thumb', 'file'].includes(variant) || !verifySignature(config, 'chat', id, variant, req.query.exp, req.query.sig)) {
      throw notFound();
    }
    const row = await pool.query<{ kind: string; storage_key: string; thumb_key: string | null; name: string; mime: string }>('SELECT kind, storage_key, thumb_key, name, mime FROM message_attachments WHERE id = $1', [uuid(id)]);
    const a = row.rows[0];
    const key = !a ? null : variant === 'thumb' ? a.thumb_key : a.storage_key;
    const file = key ? await storage.open(key) : null;
    if (!a || !file || (variant === 'file') !== (a.kind === 'file')) {
      throw notFound();
    }
    if (a.kind === 'audio') {
      // Voice messages are small. The player asks for byte ranges (to seek), so serve those properly.
      const bytes = await readAll(file.stream);
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
      let start = 0;
      let end = bytes.length - 1;
      if (range && (range[1] !== '' || range[2] !== '')) {
        if (range[1] === '') {
          start = Math.max(0, bytes.length - Number(range[2]));
        } else {
          start = Number(range[1]);
          end = range[2] === '' ? end : Math.min(end, Number(range[2]));
        }
        if (start > end || start >= bytes.length) {
          return reply.status(416).header('Content-Range', `bytes */${bytes.length}`).send();
        }
      }
      reply
        .status(range ? 206 : 200)
        .header('Content-Type', a.mime)
        .header('Accept-Ranges', 'bytes')
        .header('Cache-Control', 'private, max-age=86400')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cross-Origin-Resource-Policy', 'cross-origin');
      if (range) {
        reply.header('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
      }
      return reply.send(bytes.subarray(start, end + 1));
    }
    reply
      .header('Content-Type', a.mime)
      .header('Content-Length', file.size)
      .header('Cache-Control', 'private, max-age=86400')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'cross-origin');
    if (a.kind === 'file') {
      reply.header('Content-Disposition', `attachment; filename="${a.name.replace(/[^\w.\- ]/g, '_')}"`);
    }
    return reply.send(file.stream);
  });

  // ── reactions ──────────────────────────────────────────────────────────────
  /** A message of this conversation that I am allowed to see, or 404. */
  async function visibleMessage(conv: ConvRow, messageId: string, userId: string) {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM messages x WHERE x.id = $1 AND x.conversation_id = $2
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = $3 AND b.blocked_id = x.sender_id)
          AND ($4::timestamptz IS NULL OR x.created_at >= $4)`,
      [messageId, conv.id, userId, floorOf(conv)],
    );
    if (!rowCount) {
      throw notFound('Message not found.');
    }
  }

  app.put<{ Params: { id: string; messageId: string } }>('/chats/:id/messages/:messageId/reaction', { preHandler: guards.member, ...limit(120) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const messageId = uuid(req.params.messageId);
    const { emoji } = parse(z.object({ emoji: z.enum(REACTIONS) }), req.body);
    await visibleMessage(conv, messageId, m.userId);
    await pool.query(
      `INSERT INTO message_reactions (message_id, university_id, user_id, emoji) VALUES ($1, $2, $3, $4)
       ON CONFLICT (message_id, user_id) DO UPDATE SET emoji = EXCLUDED.emoji, created_at = now()`,
      [messageId, m.universityId, m.userId, emoji],
    );
    hub.notify(await audience(conv, m.userId), { type: 'chat', conversationId: conv.id });
    return loadMessage(messageId, m.userId);
  });

  app.delete<{ Params: { id: string; messageId: string } }>('/chats/:id/messages/:messageId/reaction', { preHandler: guards.member, ...limit(120) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const messageId = uuid(req.params.messageId);
    await visibleMessage(conv, messageId, m.userId);
    await pool.query('DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2', [messageId, m.userId]);
    hub.notify(await audience(conv, m.userId), { type: 'chat', conversationId: conv.id });
    return loadMessage(messageId, m.userId);
  });

  app.post<{ Params: { id: string } }>('/chats/:id/read', member, async (req, reply) => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    await markRead(conv, m.userId, m.universityId);
    return reply.status(204).send();
  });

  // Delete a message. "for me" hides it from my own view only; "for everyone" (only the sender, within two days)
  // leaves a "This message was deleted" in its place for everybody and removes its picture or document.
  app.delete<{ Params: { id: string; messageId: string }; Querystring: { for?: string } }>('/chats/:id/messages/:messageId', { preHandler: guards.member, ...limit(60) }, async (req, reply) => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const messageId = uuid(req.params.messageId);
    const scope = parse(z.enum(['me', 'everyone']).default('me'), req.query.for);
    const { rows } = await pool.query<{ sender_id: string; kind: string; created_at: Date; deleted_at: Date | null }>(
      'SELECT sender_id, kind, created_at, deleted_at FROM messages WHERE id = $1 AND conversation_id = $2',
      [messageId, conv.id],
    );
    const msg = rows[0];
    if (!msg) {
      throw notFound('Message not found.');
    }
    if (scope === 'me') {
      await withTx(pool, async c => {
        await c.query('INSERT INTO message_hidden (message_id, university_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [messageId, m.universityId, m.userId]);
        await c.query('DELETE FROM message_stars WHERE message_id = $1 AND user_id = $2', [messageId, m.userId]); // gone from my view, gone from my stars
      });
      return reply.status(204).send();
    }
    if (msg.sender_id !== m.userId || msg.kind !== 'text') {
      throw forbidden('You can only delete your own messages for everyone.');
    }
    if (Date.now() - msg.created_at.getTime() > DELETE_FOR_EVERYONE_MS) {
      throw conflict('You can delete a message for everyone only within two days of sending it.', 'too_late');
    }
    await withTx(pool, async c => {
      await c.query("UPDATE messages SET deleted_at = COALESCE(deleted_at, now()), body = '' WHERE id = $1", [messageId]);
      await c.query('DELETE FROM message_attachments WHERE message_id = $1', [messageId]); // its files go to the trash list
      await c.query('DELETE FROM message_reactions WHERE message_id = $1', [messageId]);
      await c.query('DELETE FROM message_stars WHERE message_id = $1', [messageId]);
    });
    await emptyTrash(pool, storage);
    hub.notify(await audience(conv, m.userId), { type: 'chat', conversationId: conv.id });
    return reply.status(204).send();
  });

  // ── Stage 1: what each person does with their own chats ────────────────────────
  // Everything below changes only MY view (my list, my notifications, my history). Nothing here changes what another
  // participant sees, and no chat, group or society is deleted.
  const HOUR_MS = 3_600_000;
  const EDIT_WINDOW_MS = 15 * 60_000;
  const MAX_PINNED = 3;
  const MUTE_MS = { '8h': 8 * HOUR_MS, '1w': 7 * 24 * HOUR_MS } as const;
  const MAX_SEARCH_HITS = 50;

  /** Tells all MY phones (nobody else) that my chat list or my messages changed. */
  const nudgeMe = (userId: string, conversationId: string) => hub.notify([userId], { type: 'chat', conversationId });

  const stateReturning = `RETURNING (pinned_at IS NOT NULL) AS pinned, (archived_at IS NOT NULL) AS archived, marked_unread,
    CASE WHEN muted_until > now() THEN CASE WHEN muted_until = 'infinity' THEN -1 ELSE (extract(epoch FROM muted_until) * 1000)::float8 END END AS muted_ms`;
  interface StateRow { pinned: boolean; archived: boolean; marked_unread: boolean; muted_ms: number | null }
  const stateDto = (r: StateRow) => ({ pinned: r.pinned, archived: r.archived, muted: r.muted_ms !== null, mutedUntil: r.muted_ms !== null && r.muted_ms > 0 ? r.muted_ms : null, markedUnread: r.marked_unread });

  // Pin, archive, mute, mark as unread: any mix in one request. A chat that gets archived is unpinned (like WhatsApp),
  // and at most three chats can be pinned. The checks and the change happen together under a per-person lock.
  app.patch<{ Params: { id: string } }>('/chats/:id/state', { preHandler: guards.member, ...limit(120) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const b = parse(
      z.object({ pinned: z.boolean().optional(), archived: z.boolean().optional(), mutedFor: z.enum(['8h', '1w', 'always']).nullable().optional(), unread: z.boolean().optional() }).strict().refine(v => Object.keys(v).length > 0, 'Nothing to change.'),
      req.body,
    );
    if (b.pinned === true && b.archived === true) {
      throw badRequest('An archived chat cannot be pinned.');
    }
    const state = await withTx(pool, async c => {
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 15))', [m.userId]);
      await c.query('INSERT INTO conversation_user_state (conversation_id, university_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [conv.id, m.universityId, m.userId]);
      const cur = (await c.query<{ pinned_at: Date | null; archived_at: Date | null }>('SELECT pinned_at, archived_at FROM conversation_user_state WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE', [conv.id, m.userId])).rows[0]!;
      const args: unknown[] = [conv.id, m.userId];
      const sets: string[] = ['updated_at = now()'];
      const set = (column: string, value: unknown) => {
        args.push(value);
        sets.push(`${column} = $${args.length}`);
      };
      if (b.archived === true) {
        set('archived_at', cur.archived_at ?? new Date());
        set('pinned_at', null);
      } else if (b.archived === false) {
        set('archived_at', null);
      }
      if (b.pinned === true && !cur.pinned_at) {
        if (cur.archived_at && b.archived !== false) {
          throw badRequest('Restore the chat before pinning it.');
        }
        const pinned = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM conversation_user_state s JOIN conversations cc ON cc.id = s.conversation_id
            WHERE s.user_id = $1 AND s.pinned_at IS NOT NULL AND s.conversation_id <> $2 AND ${canSeeSql('cc', '$1')}`,
          [m.userId, conv.id],
        );
        if ((pinned.rows[0]?.n ?? 0) >= MAX_PINNED) {
          throw conflict(`You can pin up to ${MAX_PINNED} chats. Unpin one first.`, 'pin_limit');
        }
        set('pinned_at', new Date());
      } else if (b.pinned === false) {
        set('pinned_at', null);
      }
      if (b.mutedFor !== undefined) {
        set('muted_until', b.mutedFor === null ? null : b.mutedFor === 'always' ? 'infinity' : new Date(Date.now() + MUTE_MS[b.mutedFor]));
      }
      if (b.unread !== undefined) {
        set('marked_unread', b.unread);
      }
      return (await c.query<StateRow>(`UPDATE conversation_user_state SET ${sets.join(', ')} WHERE conversation_id = $1 AND user_id = $2 ${stateReturning}`, args)).rows[0]!;
    });
    nudgeMe(m.userId, conv.id);
    return stateDto(state);
  });

  // "Clear chat": from now on I see nothing older than this moment. The other people keep their history, and so do the
  // messages I starred (they stay in my Starred list).
  app.post<{ Params: { id: string } }>('/chats/:id/clear', { preHandler: guards.member, ...limit(30) }, async (req, reply) => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    await pool.query(
      `INSERT INTO conversation_user_state (conversation_id, university_id, user_id, cleared_at, marked_unread) VALUES ($1, $2, $3, now(), false)
       ON CONFLICT (conversation_id, user_id) DO UPDATE SET cleared_at = now(), removed_at = NULL, marked_unread = false, updated_at = now()`,
      [conv.id, m.universityId, m.userId],
    );
    nudgeMe(m.userId, conv.id);
    return reply.status(204).send();
  });

  // "Delete chat": it leaves MY list (and my history of it is cleared) until somebody writes again. The group, society or
  // person on the other side is untouched. I am still a member of a group, for example.
  app.delete<{ Params: { id: string } }>('/chats/:id', { preHandler: guards.member, ...limit(30) }, async (req, reply) => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    await pool.query(
      `INSERT INTO conversation_user_state (conversation_id, university_id, user_id, cleared_at, removed_at, marked_unread) VALUES ($1, $2, $3, now(), now(), false)
       ON CONFLICT (conversation_id, user_id) DO UPDATE SET cleared_at = now(), removed_at = now(), pinned_at = NULL, archived_at = NULL, marked_unread = false, updated_at = now()`,
      [conv.id, m.universityId, m.userId],
    );
    nudgeMe(m.userId, conv.id);
    return reply.status(204).send();
  });

  // ── search ────────────────────────────────────────────────────────────────────
  // Only text that is still there (not deleted for everyone), that I have not hidden, from people I have not blocked,
  // in chats I belong to, and newer than when I joined or cleared the chat.
  const searchableFrom = (me: string) => `
    FROM messages x
    JOIN users u ON u.id = x.sender_id
    JOIN conversations c ON c.id = x.conversation_id
    LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ${me}
    LEFT JOIN conversation_user_state cus ON cus.conversation_id = c.id AND cus.user_id = ${me}
    LEFT JOIN users ou ON c.kind = 'dm' AND ou.id = CASE WHEN c.user_a = ${me} THEN c.user_b ELSE c.user_a END
    LEFT JOIN societies s ON s.id = c.society_id
    LEFT JOIN study_groups g ON g.id = c.group_id`;
  const searchableWhere = (me: string) => `
    x.kind = 'text' AND x.deleted_at IS NULL
    AND x.created_at >= COALESCE(GREATEST(cm.joined_at, cus.cleared_at), 'epoch')
    AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = x.id AND h.user_id = ${me})
    AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ${me} AND b.blocked_id = x.sender_id)
    AND (c.kind <> 'dm' OR NOT EXISTS (SELECT 1 FROM user_blocks b2 WHERE (b2.blocker_id = c.user_a AND b2.blocked_id = c.user_b) OR (b2.blocker_id = c.user_b AND b2.blocked_id = c.user_a)))`;

  app.get<{ Querystring: { q?: string } }>('/chats/search', { preHandler: guards.member, ...limit(60) }, async req => {
    const m = req.member!;
    const { q } = parse(z.object({ q: z.string().trim().min(1).max(100) }), req.query);
    const s = searchQuery(q);
    if (!s) {
      return { results: [] };
    }
    const { rows } = await pool.query<{
      id: string; conversation_id: string; body: string; created_at: Date; sender_id: string; sender: string; kind: string; title: string; other_id: string | null; other_photo: string | null; society_id: string | null; group_id: string | null;
    }>(
      `SELECT x.id, x.conversation_id, x.body, x.created_at, x.sender_id, u.name AS sender, c.kind, c.society_id, c.group_id, ou.id AS other_id, ou.photo_url AS other_photo,
              CASE c.kind WHEN 'dm' THEN ou.name WHEN 'society' THEN s.name WHEN 'custom' THEN c.name ELSE g.title END AS title
         ${searchableFrom('$2')}
        WHERE c.university_id = $1 AND ${canSeeSql('c', '$2')} AND ${searchableWhere('$2')}
          AND to_tsvector('simple', x.body) @@ to_tsquery('simple', $3)
        ORDER BY x.created_at DESC LIMIT ${MAX_SEARCH_HITS}`,
      [m.universityId, m.userId, s.query],
    );
    return {
      results: rows.map(r => ({
        messageId: r.id,
        conversationId: r.conversation_id,
        kind: r.kind,
        title: r.title,
        otherUserId: r.other_id,
        otherPhotoUrl: r.other_photo,
        targetId: r.kind === 'society' ? r.society_id : r.kind === 'group' ? r.group_id : null,
        senderName: r.sender,
        mine: r.sender_id === m.userId,
        at: ms(r.created_at),
        snippet: snippetOf(r.body, s.words),
      })),
    };
  });

  app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/chats/:id/search', { preHandler: guards.member, ...limit(60) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const { q } = parse(z.object({ q: z.string().trim().min(1).max(100) }), req.query);
    const s = searchQuery(q);
    if (!s) {
      return { results: [] };
    }
    const { rows } = await pool.query<{ id: string; body: string; created_at: Date; sender_id: string; sender: string }>(
      `SELECT x.id, x.body, x.created_at, x.sender_id, u.name AS sender
         ${searchableFrom('$2')}
        WHERE x.conversation_id = $1 AND ${searchableWhere('$2')}
          AND to_tsvector('simple', x.body) @@ to_tsquery('simple', $3)
        ORDER BY x.created_at DESC LIMIT 100`,
      [conv.id, m.userId, s.query],
    );
    return { results: rows.map(r => ({ messageId: r.id, at: ms(r.created_at), senderName: r.sender, mine: r.sender_id === m.userId, snippet: snippetOf(r.body, s.words) })) };
  });

  // ── editing ───────────────────────────────────────────────────────────────────
  // Only my own text, only for 15 minutes, never a forwarded message. The message keeps its place and shows "edited".
  app.patch<{ Params: { id: string; messageId: string } }>('/chats/:id/messages/:messageId', { preHandler: guards.member, ...limit(60) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const messageId = uuid(req.params.messageId);
    const { body } = parse(z.object({ body: z.string().trim().max(1000) }), req.body);
    await visibleMessage(conv, messageId, m.userId);
    const row = (
      await pool.query<{ sender_id: string; kind: string; created_at: Date; deleted_at: Date | null; forwarded: boolean; body: string; has_file: boolean }>(
        'SELECT x.sender_id, x.kind, x.created_at, x.deleted_at, x.forwarded, x.body, EXISTS (SELECT 1 FROM message_attachments a WHERE a.message_id = x.id) AS has_file FROM messages x WHERE x.id = $1',
        [messageId],
      )
    ).rows[0]!;
    if (row.sender_id !== m.userId) {
      throw forbidden('You can only edit your own messages.');
    }
    if (row.deleted_at || row.kind !== 'text' || row.forwarded) {
      throw conflict(row.forwarded ? 'A forwarded message cannot be edited.' : 'This message cannot be edited.', 'not_editable');
    }
    if (Date.now() - row.created_at.getTime() > EDIT_WINDOW_MS) {
      throw conflict('You can edit a message only within 15 minutes of sending it.', 'too_late');
    }
    if (body.length === 0 && !row.has_file) {
      throw badRequest('A message cannot be empty.');
    }
    if (hasAdmins(conv) && conv.only_admins_post && conv.my_role !== 'admin') {
      throw forbidden(conv.kind === 'society' ? 'Only the society head can send messages here.' : 'Only the group admins can send messages here.');
    }
    if (body !== row.body) {
      await pool.query('UPDATE messages SET body = $2, edited_at = now() WHERE id = $1', [messageId, body]);
      hub.notify([...(await audience(conv, m.userId)), m.userId], { type: 'chat', conversationId: conv.id });
    }
    return loadMessage(messageId, m.userId);
  });

  // ── media gallery and who reacted (stage 3) ───────────────────────────────────

  // Everything of one kind that was shared in this chat, newest first: pictures, documents or messages with links.
  // The same rules as reading the chat apply (nothing before I joined or cleared it, nothing I hid, nobody I blocked).
  app.get<{ Params: { id: string }; Querystring: { type?: string; before?: string } }>('/chats/:id/media', { preHandler: guards.member, ...limit(60) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const q = parse(z.object({ type: z.enum(['media', 'docs', 'links']), before: z.coerce.number().int().min(0).optional() }), req.query);
    const kindSql = q.type === 'media' ? "a.kind = 'image'" : q.type === 'docs' ? "a.kind = 'file'" : "x.body ~* 'https?://'";
    const { rows } = await pool.query<MessageRow>(
      `SELECT ${messageColumns('$2')} ${messageFrom}
        WHERE x.conversation_id = $1 AND x.kind = 'text' AND x.deleted_at IS NULL AND ${kindSql}
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = $2 AND b.blocked_id = x.sender_id)
          AND ($3::timestamptz IS NULL OR x.created_at >= $3)
          AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = x.id AND h.user_id = $2)
          AND ($4::bigint IS NULL OR date_trunc('milliseconds', x.created_at) < to_timestamp($4::double precision / 1000))
        ORDER BY x.created_at DESC LIMIT 41`,
      [conv.id, m.userId, floorOf(conv), q.before ?? null],
    );
    const page = rows.slice(0, 40);
    return {
      items: page.map(r => ({ ...messageDto(r, m.userId), links: q.type === 'links' ? (r.body.match(/https?:\/\/[^\s<>"']+/gi) ?? []).slice(0, 5) : [] })),
      more: rows.length > 40,
    };
  });

  // Who reacted with what (people who blocked me, or whom I blocked, are left out).
  app.get<{ Params: { id: string; messageId: string } }>('/chats/:id/messages/:messageId/reactions', { preHandler: guards.member, ...limit(120) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const messageId = uuid(req.params.messageId);
    await visibleMessage(conv, messageId, m.userId);
    const { rows } = await pool.query<{ emoji: string; id: string; name: string; photo_url: string | null }>(
      `SELECT r.emoji, u.id, u.name, u.photo_url FROM message_reactions r JOIN users u ON u.id = r.user_id
        WHERE r.message_id = $1
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = $2 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $2))
        ORDER BY r.created_at`,
      [messageId, m.userId],
    );
    const by = new Map<string, { uid: string; name: string; photoUrl: string | null; mine: boolean }[]>();
    for (const r of rows) {
      by.set(r.emoji, [...(by.get(r.emoji) ?? []), { uid: r.id, name: r.name, photoUrl: r.photo_url, mine: r.id === m.userId }]);
    }
    return { reactions: [...by].map(([emoji, users]) => ({ emoji, users })) };
  });

  // ── room settings (stage 2) ───────────────────────────────────────────────────
  // Admins here are the admins of a group students made, or the head of a society (for its room).

  const mustAdmin = (conv: ConvRow) => {
    if (!hasAdmins(conv)) {
      throw forbidden('This chat has no admins.');
    }
    if (conv.my_role !== 'admin') {
      throw forbidden(conv.kind === 'society' ? 'Only the society head can do this.' : 'Only group admins can do this.');
    }
  };

  // The other people in this room, A to Z (for choosing who to @mention). Anyone I blocked, or who blocked me, is left out.
  app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/chats/:id/members', { preHandler: guards.member, ...limit(60) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const { q } = parse(z.object({ q: z.string().trim().max(40).optional() }), req.query);
    const others = await audience(conv, m.userId);
    const { rows } = await pool.query<{ id: string; name: string; photo_url: string | null }>(
      `SELECT u.id, u.name, u.photo_url FROM users u
        WHERE u.id = ANY($1::uuid[]) AND ($3::text IS NULL OR u.name ILIKE $3 ESCAPE '\\')
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = $2 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $2))
        ORDER BY u.name LIMIT 100`,
      [others, m.userId, q ? `%${likeEscape(q)}%` : null],
    );
    return { members: rows.map(r => ({ uid: r.id, name: r.name, photoUrl: r.photo_url })) };
  });

  // Pin one message at the top of the room, or take the pin away (`messageId: null`).
  app.put<{ Params: { id: string } }>('/chats/:id/pin', { preHandler: guards.member, ...limit(30) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    mustAdmin(conv);
    const { messageId } = parse(z.object({ messageId: z.string().uuid().nullable() }), req.body);
    if (messageId) {
      const ok = await pool.query("SELECT 1 FROM messages x WHERE x.id = $1 AND x.conversation_id = $2 AND x.kind = 'text' AND x.deleted_at IS NULL", [messageId, conv.id]);
      if (!ok.rowCount) {
        throw notFound('Message not found.');
      }
      await visibleMessage(conv, messageId, m.userId);
    }
    await pool.query('UPDATE conversations SET pinned_message_id = $2 WHERE id = $1', [conv.id, messageId]);
    if (messageId) {
      await postSystemMessage(pool, conv.id, m.universityId, m.userId, 'pinned a message');
    }
    hub.notify([...(await audience(conv, m.userId)), m.userId], { type: 'chat', conversationId: conv.id });
    return roomOf({ ...conv, pinned_message_id: messageId }, m.userId);
  });

  // The society head turns announcement mode on or off for the society's room (groups use PATCH /chats/groups/:id).
  app.patch<{ Params: { id: string } }>('/chats/:id/room', { preHandler: guards.member, ...limit(20) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    mustAdmin(conv);
    const { onlyAdminsPost } = parse(z.object({ onlyAdminsPost: z.boolean() }), req.body);
    if (onlyAdminsPost !== conv.only_admins_post) {
      await pool.query('UPDATE conversations SET only_admins_post = $2 WHERE id = $1', [conv.id, onlyAdminsPost]);
      await postSystemMessage(pool, conv.id, m.universityId, m.userId, onlyAdminsPost ? 'turned on announcements: only admins can send messages' : 'let everyone send messages again');
      hub.notify([...(await audience(conv, m.userId)), m.userId], { type: 'chat', conversationId: conv.id });
    }
    return roomOf({ ...conv, only_admins_post: onlyAdminsPost }, m.userId);
  });

  // ── forwarding ────────────────────────────────────────────────────────────────
  const readAll = async (stream: Readable): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Buffer));
    }
    return Buffer.concat(chunks);
  };

  interface ForwardSource {
    id: string; body: string; sender_id: string; forwarded_from_user: string | null;
    att_kind: 'image' | 'file' | 'audio' | null; att_duration: number | null; storage_key: string | null; thumb_key: string | null; att_name: string | null; att_mime: string | null; att_bytes: number | null; att_width: number | null; att_height: number | null;
  }

  // Forwarding gives every target its OWN copy (including its own copy of the picture or document, so deleting one
  // message never breaks the other) and remembers who wrote it first.
  app.post<{ Params: { id: string } }>('/chats/:id/messages/forward', { preHandler: guards.member, ...limit(20) }, async (req, reply) => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const b = parse(z.object({ messageIds: z.array(z.string().uuid()).min(1).max(20), targetIds: z.array(z.string().uuid()).min(1).max(5) }), req.body);
    const ids = [...new Set(b.messageIds)];
    const targetIds = [...new Set(b.targetIds)];
    const src = await pool.query<ForwardSource>(
      `SELECT x.id, x.body, x.sender_id, x.forwarded_from_user, a.kind AS att_kind, a.storage_key, a.thumb_key, a.name AS att_name, a.mime AS att_mime, a.bytes AS att_bytes, a.width AS att_width, a.height AS att_height, a.duration_ms AS att_duration
         FROM messages x LEFT JOIN message_attachments a ON a.message_id = x.id
        WHERE x.id = ANY($1::uuid[]) AND x.conversation_id = $2 AND x.kind = 'text' AND x.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM user_blocks bl WHERE bl.blocker_id = $3 AND bl.blocked_id = x.sender_id)
          AND ($4::timestamptz IS NULL OR x.created_at >= $4)
          AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = x.id AND h.user_id = $3)
        ORDER BY x.created_at ASC`,
      [ids, conv.id, m.userId, floorOf(conv)],
    );
    if (src.rows.length !== ids.length) {
      throw notFound('One of those messages is not available.');
    }
    const files = src.rows.filter(r => r.att_kind).length * targetIds.length;
    if (files > 0) {
      const today = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM message_attachments a JOIN messages x ON x.id = a.message_id WHERE x.sender_id = $1 AND a.created_at > now() - interval '1 day'", [m.userId]);
      if ((today.rows[0]?.n ?? 0) + files > MAX_ATTACHMENTS_PER_DAY) {
        throw new AppError(429, 'upload_limit', `You can send up to ${MAX_ATTACHMENTS_PER_DAY} pictures and documents a day.`);
      }
    }
    const sent: { targetId: string; messageIds: string[] }[] = [];
    const failed: { targetId: string; reason: string }[] = [];
    for (const targetId of targetIds) {
      const target = await findAccessible(pool, targetId, m.universityId, m.userId);
      if (!target) {
        failed.push({ targetId, reason: 'not_found' });
        continue;
      }
      const made: string[] = [];
      for (const s of src.rows) {
        const written: string[] = [];
        try {
          let attachment: Attachment | null = null;
          if (s.att_kind && s.storage_key) {
            const original = await storage.open(s.storage_key);
            if (!original) {
              throw conflict('That file is no longer available.', 'file_gone');
            }
            const base = `${m.universityId}/chat/${randomUUID()}`;
            const ext = s.storage_key.split('.').pop() ?? 'bin';
            await storage.put(`${base}.${ext}`, await readAll(original.stream), s.att_mime ?? 'application/octet-stream');
            written.push(`${base}.${ext}`);
            let thumbKey: string | null = null;
            const thumb = s.thumb_key ? await storage.open(s.thumb_key) : null;
            if (thumb) {
              thumbKey = `${base}_t.jpg`;
              await storage.put(thumbKey, await readAll(thumb.stream), 'image/jpeg');
              written.push(thumbKey);
            }
            attachment = { kind: s.att_kind, storageKey: `${base}.${ext}`, thumbKey, name: s.att_name ?? 'file', mime: s.att_mime ?? 'application/octet-stream', bytes: s.att_bytes ?? 0, width: s.att_width, height: s.att_height, durationMs: s.att_duration };
          }
          const message = await deliver(req, target, s.body, attachment, null, s.forwarded_from_user ?? s.sender_id);
          made.push(message.id);
        } catch (err) {
          await Promise.all(written.map(k => storage.delete(k).catch(() => undefined)));
          failed.push({ targetId, reason: err instanceof AppError ? err.code : 'failed' });
          break;
        }
      }
      if (made.length > 0) {
        sent.push({ targetId, messageIds: made });
      }
    }
    return reply.status(200).send({ sent, failed });
  });

  // ── stars ─────────────────────────────────────────────────────────────────────
  const starMessage = async (req: FastifyRequest<{ Params: { id: string; messageId: string } }>, on: boolean) => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const messageId = uuid(req.params.messageId);
    await visibleMessage(conv, messageId, m.userId);
    if (on) {
      const ok = await pool.query("SELECT 1 FROM messages WHERE id = $1 AND kind = 'text' AND deleted_at IS NULL", [messageId]);
      if (!ok.rowCount) {
        throw notFound('Message not found.');
      }
      await pool.query('INSERT INTO message_stars (message_id, university_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [messageId, m.universityId, m.userId]);
    } else {
      await pool.query('DELETE FROM message_stars WHERE message_id = $1 AND user_id = $2', [messageId, m.userId]);
    }
    nudgeMe(m.userId, conv.id);
    return loadMessage(messageId, m.userId);
  };
  app.put<{ Params: { id: string; messageId: string } }>('/chats/:id/messages/:messageId/star', { preHandler: guards.member, ...limit(120) }, req => starMessage(req, true));
  app.delete<{ Params: { id: string; messageId: string } }>('/chats/:id/messages/:messageId/star', { preHandler: guards.member, ...limit(120) }, req => starMessage(req, false));

  // My starred messages, newest star first. A starred message stays here after I clear the chat. It disappears when it is
  // deleted (for me or for everyone) or when I can no longer read that chat (I left the group).
  app.get<{ Querystring: { before?: string } }>('/starred', { preHandler: guards.member, ...limit(60) }, async req => {
    const m = req.member!;
    const q = parse(z.object({ before: z.coerce.number().int().min(0).optional() }), req.query);
    const { rows } = await pool.query<MessageRow & { starred_at: Date; conv_id: string; conv_kind: string; conv_title: string; other_id: string | null; other_photo: string | null; society_id: string | null; group_id: string | null }>(
      `SELECT ${messageColumns('$2')}, mine_star.created_at AS starred_at, c.id AS conv_id, c.kind AS conv_kind, c.society_id, c.group_id, ou.id AS other_id, ou.photo_url AS other_photo,
              CASE c.kind WHEN 'dm' THEN ou.name WHEN 'society' THEN soc.name WHEN 'custom' THEN c.name ELSE grp.title END AS conv_title
         ${messageFrom}
         JOIN message_stars mine_star ON mine_star.message_id = x.id AND mine_star.user_id = $2
         JOIN conversations c ON c.id = x.conversation_id
         LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2
         LEFT JOIN users ou ON c.kind = 'dm' AND ou.id = CASE WHEN c.user_a = $2 THEN c.user_b ELSE c.user_a END
         LEFT JOIN societies soc ON soc.id = c.society_id
         LEFT JOIN study_groups grp ON grp.id = c.group_id
        WHERE c.university_id = $1 AND ${canSeeSql('c', '$2')} AND x.deleted_at IS NULL
          AND (cm.joined_at IS NULL OR x.created_at >= cm.joined_at)
          AND NOT EXISTS (SELECT 1 FROM message_hidden h WHERE h.message_id = x.id AND h.user_id = $2)
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = $2 AND b.blocked_id = x.sender_id)
          AND (c.kind <> 'dm' OR NOT EXISTS (SELECT 1 FROM user_blocks b2 WHERE (b2.blocker_id = c.user_a AND b2.blocked_id = c.user_b) OR (b2.blocker_id = c.user_b AND b2.blocked_id = c.user_a)))
          AND ($3::bigint IS NULL OR date_trunc('milliseconds', mine_star.created_at) < to_timestamp($3::double precision / 1000))
        ORDER BY mine_star.created_at DESC LIMIT 50`,
      [m.universityId, m.userId, q.before ?? null],
    );
    return {
      starred: rows.map(r => ({
        message: messageDto(r, m.userId),
        starredAt: ms(r.starred_at),
        chat: { id: r.conv_id, kind: r.conv_kind, title: r.conv_title, otherUserId: r.other_id, otherPhotoUrl: r.other_photo, targetId: r.conv_kind === 'society' ? r.society_id : r.conv_kind === 'group' ? r.group_id : null },
      })),
    };
  });

  // ── deleting several messages at once ─────────────────────────────────────────
  // "for me": every message I can see. "for everyone": only my own texts, within two days. The answer says which
  // messages were deleted and which were skipped (and why), so the app can tell the person.
  app.post<{ Params: { id: string } }>('/chats/:id/messages/delete', { preHandler: guards.member, ...limit(30) }, async req => {
    const m = req.member!;
    const conv = await access(pool, uuid(req.params.id), m.universityId, m.userId);
    const b = parse(z.object({ ids: z.array(z.string().uuid()).min(1).max(50), for: z.enum(['me', 'everyone']).default('me') }), req.body);
    const ids = [...new Set(b.ids)];
    const found = await pool.query<{ id: string; sender_id: string; kind: string; created_at: Date; deleted_at: Date | null }>(
      `SELECT x.id, x.sender_id, x.kind, x.created_at, x.deleted_at FROM messages x
        WHERE x.id = ANY($1::uuid[]) AND x.conversation_id = $2 AND ($3::timestamptz IS NULL OR x.created_at >= $3)`,
      [ids, conv.id, floorOf(conv)],
    );
    const byId = new Map(found.rows.map(r => [r.id, r]));
    const deleted: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) {
        skipped.push({ id, reason: 'not_found' });
      } else if (b.for === 'me') {
        deleted.push(id);
      } else if (r.sender_id !== m.userId) {
        skipped.push({ id, reason: 'not_yours' });
      } else if (r.kind !== 'text') {
        skipped.push({ id, reason: 'not_text' });
      } else if (r.deleted_at) {
        skipped.push({ id, reason: 'already_deleted' });
      } else if (Date.now() - r.created_at.getTime() > DELETE_FOR_EVERYONE_MS) {
        skipped.push({ id, reason: 'too_late' });
      } else {
        deleted.push(id);
      }
    }
    if (deleted.length > 0) {
      await withTx(pool, async c => {
        if (b.for === 'me') {
          await c.query('INSERT INTO message_hidden (message_id, university_id, user_id) SELECT unnest($1::uuid[]), $2, $3 ON CONFLICT DO NOTHING', [deleted, m.universityId, m.userId]);
          await c.query('DELETE FROM message_stars WHERE message_id = ANY($1::uuid[]) AND user_id = $2', [deleted, m.userId]);
        } else {
          await c.query("UPDATE messages SET deleted_at = COALESCE(deleted_at, now()), body = '' WHERE id = ANY($1::uuid[])", [deleted]);
          await c.query('DELETE FROM message_attachments WHERE message_id = ANY($1::uuid[])', [deleted]); // their files go to the trash list
          await c.query('DELETE FROM message_reactions WHERE message_id = ANY($1::uuid[])', [deleted]);
          await c.query('DELETE FROM message_stars WHERE message_id = ANY($1::uuid[])', [deleted]);
        }
      });
      if (b.for === 'everyone') {
        await emptyTrash(pool, storage);
        hub.notify(await audience(conv, m.userId), { type: 'chat', conversationId: conv.id });
      }
      nudgeMe(m.userId, conv.id);
    }
    return { deleted, skipped };
  });

  // Is this person online, and if not, when were they last seen? (Anyone in my university I have not blocked.)
  app.get<{ Params: { id: string } }>('/users/:id/presence', member, async req => {
    const m = req.member!;
    const target = uuid(req.params.id);
    const there = await pool.query("SELECT 1 FROM memberships WHERE user_id = $1 AND university_id = $2 AND status = 'active'", [target, m.universityId]);
    if (!there.rowCount || (await blocked(pool, m.userId, target))) {
      throw notFound('That student was not found.');
    }
    const online = hub.isOnline(target);
    const seen = online ? null : (await pool.query<{ last_seen_at: Date }>('SELECT last_seen_at FROM user_presence WHERE user_id = $1', [target])).rows[0];
    return { online, lastSeenAt: seen ? ms(seen.last_seen_at) : null };
  });

  // -- blocking ---------------------------------------------------------------
  app.get('/blocks', member, async req => {
    const m = req.member!;
    const { rows } = await pool.query<{ id: string; name: string }>('SELECT u.id, u.name FROM user_blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = $1 ORDER BY u.name', [m.userId]);
    return { blocked: rows.map(r => ({ uid: r.id, name: r.name })) };
  });

  app.put<{ Params: { id: string } }>('/users/:id/block', member, async (req, reply) => {
    const m = req.member!;
    const target = uuid(req.params.id);
    if (target === m.userId) {
      throw badRequest('You cannot block yourself.');
    }
    const there = await pool.query('SELECT 1 FROM memberships WHERE user_id = $1 AND university_id = $2', [target, m.universityId]);
    if (!there.rowCount) {
      throw notFound('That student was not found.');
    }
    await pool.query('INSERT INTO user_blocks (blocker_id, blocked_id, university_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [m.userId, target, m.universityId]);
    return reply.status(204).send();
  });

  app.delete<{ Params: { id: string } }>('/users/:id/block', member, async (req, reply) => {
    await pool.query('DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2', [req.member!.userId, uuid(req.params.id)]);
    return reply.status(204).send();
  });
};
