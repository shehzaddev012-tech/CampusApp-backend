import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createCtx, type Ctx, type TestUser } from './helpers.js';

let t: Ctx;
let ayesha: TestUser;
let bilal: TestUser;
let cara: TestUser;
let dina: TestUser;
let admin: TestUser;
let outsider: TestUser;
let jpg: Buffer;

beforeAll(async () => {
  t = await createCtx();
  jpg = await sharp({ create: { width: 90, height: 60, channels: 3, background: '#FF6600' } }).jpeg().toBuffer();
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  await t.universe('iac');
  await t.universe('uol');
  ayesha = await t.user({ email: 'ayesha@iac.test', name: 'Ayesha', uni: 'iac' });
  bilal = await t.user({ email: 'bilal@iac.test', name: 'Bilal', uni: 'iac' });
  cara = await t.user({ email: 'cara@iac.test', name: 'Cara', uni: 'iac' });
  dina = await t.user({ email: 'dina@iac.test', name: 'Dina', uni: 'iac' });
  admin = await t.user({ email: 'admin@iac.test', name: 'Admin', uni: 'iac', role: 'uni_admin' });
  outsider = await t.user({ email: 'out@uol.test', name: 'Outsider', uni: 'uol' });
});

const dm = async (a: TestUser, b: TestUser) => (await t.call('POST', '/v1/chats/dm', { token: a.token, body: { userId: b.id } })).body.id as string;
const group = async (by: TestUser, members: TestUser[], name = 'Study crew') => (await t.call('POST', '/v1/chats/groups', { token: by.token, body: { name, memberIds: members.map(m => m.id) } })).body.id as string;
const say = (u: TestUser, conv: string, body: string) => t.call('POST', `/v1/chats/${conv}/messages`, { token: u.token, body: { body } });
const sayId = async (u: TestUser, conv: string, body: string) => (await say(u, conv, body)).body.id as string;
const list = async (u: TestUser, scope?: 'archived') => (await t.call('GET', `/v1/chats${scope ? `?scope=${scope}` : ''}`, { token: u.token })).body as { chats: any[]; archived?: { count: number; unread: number } };
const ids = async (u: TestUser, scope?: 'archived') => (await list(u, scope)).chats.map(c => c.id);
const chat = async (u: TestUser, conv: string) => (await list(u)).chats.find(c => c.id === conv);
const state = (u: TestUser, conv: string, body: Record<string, unknown>) => t.call('PATCH', `/v1/chats/${conv}/state`, { token: u.token, body });
const bodies = async (u: TestUser, conv: string) => ((await t.call('GET', `/v1/chats/${conv}/messages`, { token: u.token })).body.messages as any[]).filter(m => m.kind === 'text').map(m => m.body);
const globalSearch = async (u: TestUser, q: string) => (await t.call('GET', `/v1/chats/search?q=${encodeURIComponent(q)}`, { token: u.token })).body.results as any[];
const inChat = async (u: TestUser, conv: string, q: string) => (await t.call('GET', `/v1/chats/${conv}/search?q=${encodeURIComponent(q)}`, { token: u.token })).body.results as any[];
const society = async (members: TestUser[]) => {
  const s = (await t.call('POST', '/v1/societies', { token: admin.token, body: { name: 'Debate Club', category: 'Cultural' } })).body;
  for (const u of members) {
    await t.call('PUT', `/v1/societies/${s.id}/join`, { token: u.token });
  }
  return (await t.call('GET', `/v1/chats/society/${s.id}`, { token: members[0]!.token })).body.id as string;
};

describe('archive', () => {
  it('moves the chat off my list only, and it stays archived when a new message arrives', async () => {
    const conv = await dm(ayesha, bilal);
    await say(bilal, conv, 'hello');
    expect(await ids(ayesha)).toEqual([conv]);

    const res = await state(ayesha, conv, { archived: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ archived: true, pinned: false });

    expect(await ids(ayesha)).toEqual([]); // not in the normal list
    expect(await ids(ayesha, 'archived')).toEqual([conv]);
    expect(await ids(bilal)).toEqual([conv]); // Bilal is not affected at all
    expect((await chat(bilal, conv)).archived).toBe(false);

    await say(bilal, conv, 'are you there?'); // a new message does not bring it back
    expect(await ids(ayesha)).toEqual([]);
    const archived = (await list(ayesha, 'archived')).chats[0];
    expect(archived).toMatchObject({ id: conv, unread: 2, archived: true });
    expect((await t.call('GET', `/v1/chats/${conv}/messages`, { token: ayesha.token })).status).toBe(200); // still reachable
  });

  it('tells the main list how many archived chats there are and whether any has news', async () => {
    const a = await dm(ayesha, bilal);
    const b = await dm(ayesha, cara);
    await say(bilal, a, 'one');
    await say(cara, b, 'two');
    expect((await list(ayesha)).archived).toEqual({ count: 0, unread: 0 });
    await state(ayesha, a, { archived: true });
    expect((await list(ayesha)).archived).toEqual({ count: 1, unread: 1 });
    await t.call('POST', `/v1/chats/${a}/read`, { token: ayesha.token });
    expect((await list(ayesha)).archived).toEqual({ count: 1, unread: 0 });
  });

  it('can be restored', async () => {
    const conv = await dm(ayesha, bilal);
    await say(ayesha, conv, 'hi');
    await state(ayesha, conv, { archived: true });
    expect((await state(ayesha, conv, { archived: false })).body.archived).toBe(false);
    expect(await ids(ayesha)).toEqual([conv]);
    expect(await ids(ayesha, 'archived')).toEqual([]);
  });

  it('works for groups and society rooms too, per person', async () => {
    const g = await group(ayesha, [bilal, cara]);
    const room = await society([ayesha, bilal]);
    await say(ayesha, g, 'hello group');
    await say(ayesha, room, 'hello society');
    await state(ayesha, g, { archived: true });
    await state(ayesha, room, { archived: true });
    expect(await ids(ayesha)).toEqual([]);
    expect(await ids(bilal)).toContain(g);
    expect(await ids(bilal)).toContain(room);
    expect(await ids(cara)).toContain(g);
  });
});

describe('pin', () => {
  it('keeps pinned chats on top, newest pin first, for me only', async () => {
    const a = await dm(ayesha, bilal);
    const b = await dm(ayesha, cara);
    const c = await dm(ayesha, dina);
    await say(ayesha, a, '1');
    await say(ayesha, b, '2');
    await say(ayesha, c, '3'); // c is the newest chat
    expect(await ids(ayesha)).toEqual([c, b, a]);

    await state(ayesha, a, { pinned: true });
    expect(await ids(ayesha)).toEqual([a, c, b]);
    await state(ayesha, b, { pinned: true });
    expect(await ids(ayesha)).toEqual([b, a, c]); // the newer pin goes first
    expect((await chat(ayesha, a)).pinned).toBe(true);
    expect((await chat(bilal, a)).pinned).toBe(false); // Bilal's list is not touched

    await state(ayesha, a, { pinned: false });
    expect(await ids(ayesha)).toEqual([b, c, a]);
  });

  it('allows at most three pinned chats', async () => {
    const convs = [await dm(ayesha, bilal), await dm(ayesha, cara), await dm(ayesha, dina), await dm(ayesha, admin)];
    for (const c of convs) {
      await say(ayesha, c, 'hi');
    }
    for (const c of convs.slice(0, 3)) {
      expect((await state(ayesha, c, { pinned: true })).status).toBe(200);
    }
    const fourth = await state(ayesha, convs[3]!, { pinned: true });
    expect(fourth.status).toBe(409);
    expect(fourth.body.error.code).toBe('pin_limit');
    expect((await state(ayesha, convs[0]!, { pinned: true })).status).toBe(200); // pinning what is pinned is fine
    await state(ayesha, convs[0]!, { pinned: false });
    expect((await state(ayesha, convs[3]!, { pinned: true })).status).toBe(200);
  });

  it('is undone by archiving, and an archived chat cannot be pinned', async () => {
    const conv = await dm(ayesha, bilal);
    await say(ayesha, conv, 'hi');
    await state(ayesha, conv, { pinned: true });
    const res = await state(ayesha, conv, { archived: true });
    expect(res.body).toMatchObject({ archived: true, pinned: false });
    expect((await state(ayesha, conv, { pinned: true })).status).toBe(400);
    expect((await state(ayesha, conv, { pinned: true, archived: true })).status).toBe(400);
    expect((await state(ayesha, conv, { archived: false, pinned: true })).status).toBe(200);
  });
});

describe('mute', () => {
  it('stops notifications for me only, while the messages still arrive', async () => {
    const g = await group(ayesha, [bilal, cara]);
    const res = await state(ayesha, g, { mutedFor: '8h' });
    expect(res.body.muted).toBe(true);
    expect(res.body.mutedUntil).toBeGreaterThan(Date.now() + 7 * 3_600_000);
    expect((await chat(ayesha, g)).muted).toBe(true);
    expect((await chat(bilal, g)).muted).toBe(false);

    t.push.reset();
    await say(bilal, g, 'who is coming tomorrow?');
    const notified = t.push.sent.flatMap(p => p.userIds);
    expect(notified).toContain(cara.id);
    expect(notified).not.toContain(ayesha.id);
    expect(await bodies(ayesha, g)).toContain('who is coming tomorrow?'); // still delivered
    expect((await chat(ayesha, g)).unread).toBe(1); // and still counted
  });

  it('works for a person-to-person chat and can be switched off or set for good', async () => {
    const conv = await dm(ayesha, bilal);
    await say(ayesha, conv, 'first hello');
    await state(bilal, conv, { mutedFor: 'always' });
    const forGood = await chat(bilal, conv);
    expect(forGood).toMatchObject({ muted: true, mutedUntil: null });
    t.push.reset();
    await say(ayesha, conv, 'ping');
    expect(t.push.sent).toHaveLength(0);

    expect((await state(bilal, conv, { mutedFor: null })).body.muted).toBe(false);
    await say(ayesha, conv, 'ping again');
    expect(t.push.sent.flatMap(p => p.userIds)).toEqual([bilal.id]);
  });

  it('an ended mute no longer counts', async () => {
    const conv = await dm(ayesha, bilal);
    await say(ayesha, conv, 'first hello');
    await state(bilal, conv, { mutedFor: '8h' });
    await t.pool.query("UPDATE conversation_user_state SET muted_until = now() - interval '1 minute' WHERE user_id = $1", [bilal.id]);
    expect((await chat(bilal, conv)).muted).toBe(false);
    t.push.reset();
    await say(ayesha, conv, 'ping');
    expect(t.push.sent.flatMap(p => p.userIds)).toEqual([bilal.id]);
  });
});

describe('mark as unread', () => {
  it('shows a dot until the chat is opened, for me only', async () => {
    const conv = await dm(ayesha, bilal);
    await say(bilal, conv, 'hi');
    await t.call('POST', `/v1/chats/${conv}/read`, { token: ayesha.token });
    expect(await chat(ayesha, conv)).toMatchObject({ unread: 0, markedUnread: false });

    expect((await state(ayesha, conv, { unread: true })).body.markedUnread).toBe(true);
    expect(await chat(ayesha, conv)).toMatchObject({ unread: 0, markedUnread: true });
    expect((await chat(bilal, conv)).markedUnread).toBe(false);

    await t.call('POST', `/v1/chats/${conv}/read`, { token: ayesha.token }); // opening the chat
    expect((await chat(ayesha, conv)).markedUnread).toBe(false);
  });

  it('can also be taken back by hand', async () => {
    const conv = await dm(ayesha, bilal);
    await say(bilal, conv, 'hi');
    await state(ayesha, conv, { unread: true });
    await state(ayesha, conv, { unread: false });
    expect((await chat(ayesha, conv)).markedUnread).toBe(false);
  });
});

describe('clear chat', () => {
  it('clears only my history; the other person keeps everything', async () => {
    const conv = await dm(ayesha, bilal);
    await say(ayesha, conv, 'old one');
    await say(bilal, conv, 'old two');
    expect((await t.call('POST', `/v1/chats/${conv}/clear`, { token: ayesha.token })).status).toBe(204);

    expect(await bodies(ayesha, conv)).toEqual([]);
    expect(await bodies(bilal, conv)).toEqual(['old one', 'old two']);
    const row = await chat(ayesha, conv);
    expect(row).toMatchObject({ lastMessage: null, unread: 0 }); // the chat stays in my list, empty

    await say(bilal, conv, 'new one');
    expect(await bodies(ayesha, conv)).toEqual(['new one']); // only what comes after
    expect((await chat(ayesha, conv)).unread).toBe(1);
    expect(await bodies(bilal, conv)).toEqual(['old one', 'old two', 'new one']);
  });

  it('hides old messages from search and from jumping to them', async () => {
    const conv = await dm(ayesha, bilal);
    const old = await sayId(bilal, conv, 'the secret keyword');
    await t.call('POST', `/v1/chats/${conv}/clear`, { token: ayesha.token });
    expect(await globalSearch(ayesha, 'keyword')).toHaveLength(0);
    expect(await inChat(ayesha, conv, 'keyword')).toHaveLength(0);
    expect((await t.call('GET', `/v1/chats/${conv}/messages?around=${old}`, { token: ayesha.token })).status).toBe(404);
    expect(await globalSearch(bilal, 'keyword')).toHaveLength(1); // Bilal still finds it
  });

  it('does not touch a group for the other members, and keeps what I starred', async () => {
    const g = await group(ayesha, [bilal, cara]);
    const keep = await sayId(bilal, g, 'remember the deadline');
    await say(bilal, g, 'something else');
    await t.call('PUT', `/v1/chats/${g}/messages/${keep}/star`, { token: ayesha.token });
    await t.call('POST', `/v1/chats/${g}/clear`, { token: ayesha.token });
    expect(await bodies(ayesha, g)).toEqual([]);
    expect(await bodies(cara, g)).toEqual(['remember the deadline', 'something else']);
    const starred = (await t.call('GET', '/v1/starred', { token: ayesha.token })).body.starred as any[];
    expect(starred.map(s => s.message.body)).toEqual(['remember the deadline']);
  });
});

describe('delete chat', () => {
  it('takes a one-to-one chat off my list until someone writes again, without touching the other person', async () => {
    const conv = await dm(ayesha, bilal);
    await say(ayesha, conv, 'first');
    await say(bilal, conv, 'second');
    expect((await t.call('DELETE', `/v1/chats/${conv}`, { token: ayesha.token })).status).toBe(204);
    expect(await ids(ayesha)).toEqual([]);
    expect(await ids(bilal)).toEqual([conv]);
    expect(await bodies(bilal, conv)).toEqual(['first', 'second']);

    await say(bilal, conv, 'third');
    expect(await ids(ayesha)).toEqual([conv]); // it comes back with the new message
    expect(await bodies(ayesha, conv)).toEqual(['third']); // but the old ones stay gone for me
  });

  it('removes a group from my list but leaves the group and my membership alone', async () => {
    const g = await group(ayesha, [bilal, cara]);
    await say(bilal, g, 'hello');
    await t.call('DELETE', `/v1/chats/${g}`, { token: bilal.token });
    expect(await ids(bilal)).not.toContain(g);
    expect(await ids(ayesha)).toContain(g);
    expect(await ids(cara)).toContain(g);
    const info = await t.call('GET', `/v1/chats/groups/${g}`, { token: bilal.token });
    expect(info.status).toBe(200); // still a member
    expect(info.body.members).toHaveLength(3);
    await say(cara, g, 'welcome back');
    expect(await ids(bilal)).toContain(g);
  });

  it('also drops a pin and an archive on that chat', async () => {
    const conv = await dm(ayesha, bilal);
    await say(ayesha, conv, 'hi');
    await state(ayesha, conv, { pinned: true });
    await t.call('DELETE', `/v1/chats/${conv}`, { token: ayesha.token });
    await say(bilal, conv, 'back');
    expect(await chat(ayesha, conv)).toMatchObject({ pinned: false, archived: false });
  });

  it('a chat I have cleared and then deleted still comes back after a new message', async () => {
    const conv = await dm(ayesha, bilal);
    await say(ayesha, conv, 'hi');
    await t.call('DELETE', `/v1/chats/${conv}`, { token: ayesha.token });
    await say(bilal, conv, 'one');
    await t.call('POST', `/v1/chats/${conv}/clear`, { token: ayesha.token });
    expect(await ids(ayesha)).toEqual([conv]); // cleared, not deleted: it stays, empty
    await say(bilal, conv, 'two');
    expect(await bodies(ayesha, conv)).toEqual(['two']);
  });
});

describe('searching messages', () => {
  it('finds a word, or the start of a word, in every chat I belong to', async () => {
    const d = await dm(ayesha, bilal);
    const g = await group(ayesha, [bilal, cara], 'Project team');
    const room = await society([ayesha, bilal]);
    await say(bilal, d, 'Submit the project report by Friday');
    await say(cara, g, 'the projector is booked');
    await say(ayesha, room, 'Debate on Monday, project ideas welcome');
    await say(bilal, d, 'lunch?');

    const hits = await globalSearch(ayesha, 'proj');
    expect(hits).toHaveLength(3);
    expect(hits.map(h => h.conversationId).sort()).toEqual([d, g, room].sort());
    const one = hits.find(h => h.conversationId === d)!;
    expect(one).toMatchObject({ kind: 'dm', title: 'Bilal', senderName: 'Bilal', mine: false, otherUserId: bilal.id });
    expect(one.snippet).toContain('project report');
    expect(hits.find(h => h.conversationId === g)).toMatchObject({ kind: 'custom', title: 'Project team' });
    expect(hits.find(h => h.conversationId === room)).toMatchObject({ kind: 'society', title: 'Debate Club', mine: true });

    expect(await globalSearch(ayesha, 'project report')).toHaveLength(1); // every word must match
    expect(await globalSearch(ayesha, 'PROJECT REPORT')).toHaveLength(1); // upper and lower case
    expect(hits[0]!.at).toBeGreaterThanOrEqual(hits[2]!.at); // newest first
  });

  it('never shows messages from chats I am not in', async () => {
    const d = await dm(ayesha, bilal);
    const g = await group(ayesha, [bilal]);
    const room = await society([ayesha]);
    await say(ayesha, d, 'private plan alpha');
    await say(ayesha, g, 'group plan alpha');
    await say(ayesha, room, 'society plan alpha');
    expect(await globalSearch(cara, 'alpha')).toHaveLength(0);
    expect(await globalSearch(admin, 'alpha')).toHaveLength(0); // not even an admin reads other people's chats
    expect(await globalSearch(outsider, 'alpha')).toHaveLength(0);
    expect(await globalSearch(bilal, 'alpha')).toHaveLength(2); // the DM and the group, not the society
    expect((await t.call('GET', `/v1/chats/${d}/search?q=alpha`, { token: cara.token })).status).toBe(404);
    expect((await t.call('GET', `/v1/chats/${d}/search?q=alpha`, { token: outsider.token })).status).toBe(404);
  });

  it('skips deleted, hidden and blocked messages', async () => {
    const d = await dm(ayesha, bilal);
    const gone = await sayId(bilal, d, 'unicorn deleted for everyone');
    const hidden = await sayId(bilal, d, 'unicorn hidden by me');
    await say(bilal, d, 'unicorn still here');
    await t.call('DELETE', `/v1/chats/${d}/messages/${gone}?for=everyone`, { token: bilal.token });
    await t.call('DELETE', `/v1/chats/${d}/messages/${hidden}?for=me`, { token: ayesha.token });
    expect((await globalSearch(ayesha, 'unicorn')).map(h => h.snippet)).toEqual(['unicorn still here']);
    expect(await globalSearch(bilal, 'unicorn')).toHaveLength(2); // Bilal lost the one he deleted for everyone; the one Ayesha hid is still his

    const g = await group(ayesha, [bilal, cara]);
    await say(cara, g, 'walrus from cara');
    await t.call('PUT', `/v1/users/${cara.id}/block`, { token: ayesha.token });
    expect(await globalSearch(ayesha, 'walrus')).toHaveLength(0); // I blocked the sender
    expect(await globalSearch(bilal, 'walrus')).toHaveLength(1);
  });

  it('hides a one-to-one chat from search once either person blocks the other', async () => {
    const d = await dm(ayesha, bilal);
    await say(ayesha, d, 'zebra crossing');
    await t.call('PUT', `/v1/users/${ayesha.id}/block`, { token: bilal.token });
    expect(await globalSearch(ayesha, 'zebra')).toHaveLength(0);
    expect(await globalSearch(bilal, 'zebra')).toHaveLength(0);
  });

  it('searches inside one chat only, and is safe with odd input', async () => {
    const d = await dm(ayesha, bilal);
    const other = await dm(ayesha, cara);
    await say(bilal, d, 'exam on Monday');
    await say(ayesha, d, 'which exam hall?');
    await say(cara, other, 'exam tips');
    const hits = await inChat(ayesha, d, 'exam');
    expect(hits).toHaveLength(2);
    expect(hits.map(h => h.senderName)).toEqual(['Ayesha', 'Bilal']);
    expect((await globalSearch(ayesha, 'exam')).length).toBe(3);

    for (const weird of ["'; DROP TABLE messages; --", '& | ! ( )', ':*', '\\', 'a'.repeat(200).slice(0, 100)]) {
      const r = await t.call('GET', `/v1/chats/${d}/search?q=${encodeURIComponent(weird)}`, { token: ayesha.token });
      expect(r.status, weird).toBe(200);
    }
    expect((await t.call('GET', `/v1/chats/search?q=`, { token: ayesha.token })).status).toBe(400);
    expect((await t.call('GET', `/v1/chats/search?q=${'x'.repeat(101)}`, { token: ayesha.token })).status).toBe(400);
  });

  it('opens the messages around a result, in both directions', async () => {
    const d = await dm(ayesha, bilal);
    const all: string[] = [];
    for (let i = 1; i <= 70; i++) {
      all.push(await sayId(i % 2 ? ayesha : bilal, d, i === 35 ? 'needle in the middle' : `filler message ${i}`));
    }
    const hit = (await inChat(ayesha, d, 'needle'))[0]!;
    expect(hit.messageId).toBe(all[34]);

    const win = (await t.call('GET', `/v1/chats/${d}/messages?around=${hit.messageId}`, { token: ayesha.token })).body;
    expect(win.messages).toHaveLength(51); // 25 before, the message, 25 after
    expect(win.messages[25].id).toBe(hit.messageId);
    expect(win.messages[0].body).toBe('filler message 10');
    expect(win.messages[50].body).toBe('filler message 60');
    expect(win).toMatchObject({ hasOlder: true, hasNewer: true });

    const early = (await t.call('GET', `/v1/chats/${d}/messages?around=${all[2]}`, { token: ayesha.token })).body;
    expect(early.hasOlder).toBe(false);
    expect(early.messages[0].body).toBe('filler message 1');

    const latest = (await t.call('GET', `/v1/chats/${d}/messages`, { token: ayesha.token })).body;
    expect(latest.messages).toHaveLength(50);
    expect(latest).toMatchObject({ hasOlder: true, hasNewer: false });
    const older = (await t.call('GET', `/v1/chats/${d}/messages?before=${latest.messages[0].createdAt}`, { token: ayesha.token })).body;
    expect(older.messages.at(-1).body).toBe('filler message 20');

    expect((await t.call('GET', `/v1/chats/${d}/messages?around=${all[0]}`, { token: cara.token })).status).toBe(404);
    const elsewhere = await dm(ayesha, cara);
    expect((await t.call('GET', `/v1/chats/${elsewhere}/messages?around=${all[0]}`, { token: ayesha.token })).status).toBe(404); // not a message of that chat
  });
});

describe('editing a message', () => {
  it('lets me change my own text, and everyone sees it marked as edited', async () => {
    const conv = await dm(ayesha, bilal);
    const first = await sayId(ayesha, conv, 'Meet at 5');
    const res = await t.call('PATCH', `/v1/chats/${conv}/messages/${first}`, { token: ayesha.token, body: { body: 'Meet at 6' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ body: 'Meet at 6', edited: true, mine: true });
    expect(res.body.editedAt).toBeGreaterThan(0);
    const seen = (await t.call('GET', `/v1/chats/${conv}/messages`, { token: bilal.token })).body.messages[0];
    expect(seen).toMatchObject({ body: 'Meet at 6', edited: true, mine: false });
    expect(await globalSearch(bilal, 'meet')).toHaveLength(1);
    expect((await globalSearch(bilal, 'meet'))[0].snippet).toBe('Meet at 6');

    const reply = (await t.call('POST', `/v1/chats/${conv}/messages`, { token: bilal.token, body: { body: 'ok', replyTo: first } })).body;
    expect(reply.replyTo.body).toBe('Meet at 6'); // quotes show the new text
    expect((await t.call('GET', `/v1/chats/${conv}/messages`, { token: ayesha.token })).body.messages[1].edited).toBe(false);
  });

  it('is not allowed on someone else\'s message, an old one, a deleted one or a forwarded one', async () => {
    const conv = await dm(ayesha, bilal);
    const mine = await sayId(ayesha, conv, 'original');
    const edit = (u: TestUser, id: string, body = 'changed') => t.call('PATCH', `/v1/chats/${conv}/messages/${id}`, { token: u.token, body: { body } });
    expect((await edit(bilal, mine)).status).toBe(403);
    expect((await edit(cara, mine)).status).toBe(404);
    expect((await edit(outsider, mine)).status).toBe(404);
    expect((await edit(ayesha, mine, '   ')).status).toBe(400);
    expect((await edit(ayesha, mine, 'x'.repeat(1001))).status).toBe(400);
    expect((await edit(ayesha, '00000000-0000-4000-8000-000000000000')).status).toBe(404);

    const old = await sayId(ayesha, conv, 'old one');
    await t.pool.query("UPDATE messages SET created_at = now() - interval '16 minutes' WHERE id = $1", [old]);
    const tooLate = await edit(ayesha, old);
    expect(tooLate.status).toBe(409);
    expect(tooLate.body.error.code).toBe('too_late');

    const gone = await sayId(ayesha, conv, 'to be deleted');
    await t.call('DELETE', `/v1/chats/${conv}/messages/${gone}?for=everyone`, { token: ayesha.token });
    expect((await edit(ayesha, gone)).status).toBe(409);

    const fwd = (await t.call('POST', `/v1/chats/${conv}/messages/forward`, { token: bilal.token, body: { messageIds: [mine], targetIds: [conv] } })).body.sent[0].messageIds[0];
    expect((await edit(bilal, fwd)).status).toBe(409); // forwarded text cannot be edited
    expect(await bodies(bilal, conv)).toContain('original');
  });

  it('can change a caption, and an emptied caption is fine only on a picture', async () => {
    const conv = await dm(ayesha, bilal);
    const sent = (await t.upload(`/v1/chats/${conv}/attachments`, ayesha.token, [{ name: 'p.jpg', data: jpg, type: 'image/jpeg' }], { caption: 'nice view' })).body;
    expect((await t.call('PATCH', `/v1/chats/${conv}/messages/${sent.id}`, { token: ayesha.token, body: { body: '' } })).body.body).toBe('');
    const plain = await sayId(ayesha, conv, 'text');
    expect((await t.call('PATCH', `/v1/chats/${conv}/messages/${plain}`, { token: ayesha.token, body: { body: '' } })).status).toBe(400);
  });

  it('respects a group where only admins may post', async () => {
    const g = await group(ayesha, [bilal]);
    const msg = await sayId(bilal, g, 'before the rule');
    await t.call('PATCH', `/v1/chats/groups/${g}`, { token: ayesha.token, body: { onlyAdminsPost: true } });
    expect((await t.call('PATCH', `/v1/chats/${g}/messages/${msg}`, { token: bilal.token, body: { body: 'sneaky edit' } })).status).toBe(403);
  });
});

describe('forwarding', () => {
  it('sends a copy to each chosen chat and remembers who wrote it first', async () => {
    const source = await dm(ayesha, bilal);
    const m1 = await sayId(bilal, source, 'Free tickets for the fair');
    const m2 = await sayId(bilal, source, 'Gate opens at nine');
    const toCara = await dm(ayesha, cara);
    const toGroup = await group(ayesha, [dina]);

    const res = await t.call('POST', `/v1/chats/${source}/messages/forward`, { token: ayesha.token, body: { messageIds: [m2, m1], targetIds: [toCara, toGroup] } });
    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual([]);
    expect(res.body.sent).toHaveLength(2);

    const seenByCara = (await t.call('GET', `/v1/chats/${toCara}/messages`, { token: cara.token })).body.messages;
    expect(seenByCara.map((m: any) => m.body)).toEqual(['Free tickets for the fair', 'Gate opens at nine']); // in the original order
    expect(seenByCara[0]).toMatchObject({ senderName: 'Ayesha', forwarded: { fromName: 'Bilal', fromMine: false }, replyTo: null });
    expect((await bodies(dina, toGroup))).toEqual(['Free tickets for the fair', 'Gate opens at nine']);

    // Forwarding a forwarded message still credits the first author.
    const again = await t.call('POST', `/v1/chats/${toCara}/messages/forward`, { token: cara.token, body: { messageIds: [seenByCara[0].id], targetIds: [await dm(cara, dina)] } });
    const second = (await t.call('GET', `/v1/chats/${await dm(cara, dina)}/messages`, { token: dina.token })).body.messages[0];
    expect(again.body.sent).toHaveLength(1);
    expect(second.forwarded).toEqual({ fromName: 'Bilal', fromMine: false });
    // The person who wrote it sees "from you".
    expect((await t.call('GET', `/v1/chats/${toGroup}/messages`, { token: ayesha.token })).body.messages.find((m: any) => m.kind === 'text').forwarded.fromMine).toBe(false);
    const back = await t.call('POST', `/v1/chats/${source}/messages/forward`, { token: bilal.token, body: { messageIds: [m1], targetIds: [await dm(bilal, cara)] } });
    expect((await t.call('GET', `/v1/chats/${await dm(bilal, cara)}/messages`, { token: bilal.token })).body.messages[0].forwarded.fromMine).toBe(true);
    expect(back.status).toBe(200);
    // The original is untouched.
    expect(await bodies(bilal, source)).toEqual(['Free tickets for the fair', 'Gate opens at nine']);
  });

  it('gives each copy its own file, so deleting the original never breaks a copy', async () => {
    const source = await dm(ayesha, bilal);
    const sent = (await t.upload(`/v1/chats/${source}/attachments`, bilal.token, [{ name: 'poster.jpg', data: jpg, type: 'image/jpeg' }], { caption: 'poster' })).body;
    const toCara = await dm(ayesha, cara);
    const res = await t.call('POST', `/v1/chats/${source}/messages/forward`, { token: ayesha.token, body: { messageIds: [sent.id], targetIds: [toCara] } });
    expect(res.body.failed).toEqual([]);
    const copy = (await t.call('GET', `/v1/chats/${toCara}/messages`, { token: cara.token })).body.messages[0];
    expect(copy.attachment).toMatchObject({ kind: 'image', name: 'poster.jpg' });
    const keys = await t.pool.query('SELECT storage_key FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ANY($1::uuid[]))', [[source, toCara]]);
    expect(new Set(keys.rows.map(r => r.storage_key)).size).toBe(2); // two different files

    await t.call('DELETE', `/v1/chats/${source}/messages/${sent.id}?for=everyone`, { token: bilal.token });
    for (const url of [copy.attachment.url, copy.attachment.thumbUrl]) {
      expect((await t.app.inject({ method: 'GET', url })).statusCode).toBe(200);
    }
  });

  it('only forwards what I can see, to chats I can use, and reports the ones that failed', async () => {
    const source = await dm(ayesha, bilal);
    const ok = await sayId(bilal, source, 'forward me');
    const gone = await sayId(bilal, source, 'deleted soon');
    await t.call('DELETE', `/v1/chats/${source}/messages/${gone}?for=everyone`, { token: bilal.token });
    const mine = await dm(ayesha, cara);
    const strangers = await dm(bilal, dina);

    const fwd = (u: TestUser, messageIds: string[], targetIds: string[], from = source) => t.call('POST', `/v1/chats/${from}/messages/forward`, { token: u.token, body: { messageIds, targetIds } });
    expect((await fwd(ayesha, [gone], [mine])).status).toBe(404); // deleted for everyone
    expect((await fwd(cara, [ok], [mine])).status).toBe(404); // Cara is not in that chat
    const partly = (await fwd(ayesha, [ok], [mine, strangers])).body;
    expect(partly.sent.map((s: any) => s.targetId)).toEqual([mine]);
    expect(partly.failed).toEqual([{ targetId: strangers, reason: 'not_found' }]); // no access to somebody else's chat
    expect(await bodies(dina, strangers)).toEqual([]);

    await t.call('PUT', `/v1/users/${cara.id}/block`, { token: ayesha.token });
    expect((await fwd(ayesha, [ok], [mine])).body.failed).toHaveLength(1); // a blocked person cannot be messaged

    expect((await fwd(ayesha, [], [mine])).status).toBe(400);
    expect((await fwd(ayesha, [ok], [])).status).toBe(400);
    const five = [await dm(ayesha, dina), await dm(ayesha, admin), mine, await group(ayesha, [dina]), await group(ayesha, [bilal])];
    expect((await fwd(ayesha, [ok], [...five, source])).status).toBe(400); // at most five chats at once
  });

  it('stays out of a group where only admins may post', async () => {
    const source = await dm(ayesha, bilal);
    const m = await sayId(ayesha, source, 'hello');
    const g = await group(ayesha, [bilal]);
    await t.call('PATCH', `/v1/chats/groups/${g}`, { token: ayesha.token, body: { onlyAdminsPost: true } });
    const res = (await t.call('POST', `/v1/chats/${source}/messages/forward`, { token: bilal.token, body: { messageIds: [m], targetIds: [g] } })).body;
    expect(res.sent).toEqual([]);
    expect(res.failed).toHaveLength(1);
  });
});

describe('starred messages', () => {
  it('stars and unstars privately, and lists my stars newest first', async () => {
    const d = await dm(ayesha, bilal);
    const g = await group(ayesha, [bilal]);
    const a = await sayId(bilal, d, 'room 12');
    const b = await sayId(bilal, g, 'bring your id card');
    const star = (u: TestUser, conv: string, id: string) => t.call('PUT', `/v1/chats/${conv}/messages/${id}/star`, { token: u.token });

    expect((await star(ayesha, d, a)).body.starred).toBe(true);
    expect((await star(ayesha, d, a)).status).toBe(200); // starring twice is fine
    await star(ayesha, g, b);
    const mineList = (await t.call('GET', '/v1/starred', { token: ayesha.token })).body.starred as any[];
    expect(mineList.map(s => s.message.body)).toEqual(['bring your id card', 'room 12']);
    expect(mineList[0].chat).toMatchObject({ id: g, kind: 'custom', title: 'Study crew' });
    expect(mineList[1].chat).toMatchObject({ id: d, kind: 'dm', title: 'Bilal', otherUserId: bilal.id });
    expect(mineList[1].message.starred).toBe(true);

    expect(((await t.call('GET', '/v1/starred', { token: bilal.token })).body.starred as any[])).toHaveLength(0); // private
    expect((await t.call('GET', `/v1/chats/${d}/messages`, { token: bilal.token })).body.messages[0].starred).toBe(false);

    const off = await t.call('DELETE', `/v1/chats/${d}/messages/${a}/star`, { token: ayesha.token });
    expect(off.body.starred).toBe(false);
    expect(((await t.call('GET', '/v1/starred', { token: ayesha.token })).body.starred as any[]).map(s => s.message.body)).toEqual(['bring your id card']);
  });

  it('cannot star a message I may not read', async () => {
    const d = await dm(ayesha, bilal);
    const a = await sayId(bilal, d, 'secret');
    expect((await t.call('PUT', `/v1/chats/${d}/messages/${a}/star`, { token: cara.token })).status).toBe(404);
    expect((await t.call('PUT', `/v1/chats/${d}/messages/${a}/star`, { token: outsider.token })).status).toBe(404);
    const other = await dm(ayesha, cara);
    expect((await t.call('PUT', `/v1/chats/${other}/messages/${a}/star`, { token: ayesha.token })).status).toBe(404); // wrong chat
  });

  it('goes away when the message is deleted, for me or for everyone', async () => {
    const d = await dm(ayesha, bilal);
    const a = await sayId(bilal, d, 'one');
    const b = await sayId(bilal, d, 'two');
    for (const id of [a, b]) {
      await t.call('PUT', `/v1/chats/${d}/messages/${id}/star`, { token: ayesha.token });
      await t.call('PUT', `/v1/chats/${d}/messages/${id}/star`, { token: bilal.token });
    }
    await t.call('DELETE', `/v1/chats/${d}/messages/${a}?for=me`, { token: ayesha.token });
    await t.call('DELETE', `/v1/chats/${d}/messages/${b}?for=everyone`, { token: bilal.token });
    expect(((await t.call('GET', '/v1/starred', { token: ayesha.token })).body.starred as any[])).toHaveLength(0);
    expect(((await t.call('GET', '/v1/starred', { token: bilal.token })).body.starred as any[]).map(s => s.message.body)).toEqual(['one']); // Bilal still has what he did not delete
  });

  it('disappears when I can no longer read that chat', async () => {
    const g = await group(ayesha, [bilal]);
    const m = await sayId(ayesha, g, 'meeting notes');
    await t.call('PUT', `/v1/chats/${g}/messages/${m}/star`, { token: bilal.token });
    expect(((await t.call('GET', '/v1/starred', { token: bilal.token })).body.starred as any[])).toHaveLength(1);
    await t.call('POST', `/v1/chats/groups/${g}/leave`, { token: bilal.token });
    expect(((await t.call('GET', '/v1/starred', { token: bilal.token })).body.starred as any[])).toHaveLength(0);
  });

  it('does not show a starred message from someone I blocked', async () => {
    const d = await dm(ayesha, bilal);
    const m = await sayId(bilal, d, 'hi there');
    await t.call('PUT', `/v1/chats/${d}/messages/${m}/star`, { token: ayesha.token });
    await t.call('PUT', `/v1/users/${bilal.id}/block`, { token: ayesha.token });
    expect(((await t.call('GET', '/v1/starred', { token: ayesha.token })).body.starred as any[])).toHaveLength(0);
  });
});

describe('selecting and deleting several messages', () => {
  const del = (u: TestUser, conv: string, idList: string[], scope?: 'me' | 'everyone') => t.call('POST', `/v1/chats/${conv}/messages/delete`, { token: u.token, body: { ids: idList, ...(scope ? { for: scope } : {}) } });

  it('hides many messages for me, whoever wrote them, and leaves everyone else\'s view alone', async () => {
    const d = await dm(ayesha, bilal);
    const a = await sayId(ayesha, d, 'mine');
    const b = await sayId(bilal, d, 'his');
    await sayId(bilal, d, 'kept');
    const res = await del(ayesha, d, [a, b]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: [a, b], skipped: [] });
    expect(await bodies(ayesha, d)).toEqual(['kept']);
    expect(await bodies(bilal, d)).toEqual(['mine', 'his', 'kept']);
  });

  it('deletes for everyone only my own, recent texts, and says what it skipped', async () => {
    const d = await dm(ayesha, bilal);
    const mine1 = await sayId(ayesha, d, 'mine one');
    const mine2 = await sayId(ayesha, d, 'mine two');
    const his = await sayId(bilal, d, 'his');
    const old = await sayId(ayesha, d, 'too old');
    await t.pool.query("UPDATE messages SET created_at = now() - interval '3 days' WHERE id = $1", [old]);
    await t.call('PUT', `/v1/chats/${d}/messages/${mine1}/star`, { token: bilal.token });
    const unknown = '00000000-0000-4000-8000-000000000001';

    const res = await del(ayesha, d, [mine1, mine2, his, old, unknown], 'everyone');
    expect(res.status).toBe(200);
    expect(res.body.deleted).toEqual([mine1, mine2]);
    expect(res.body.skipped).toEqual([
      { id: his, reason: 'not_yours' },
      { id: old, reason: 'too_late' },
      { id: unknown, reason: 'not_found' },
    ]);
    const bilalSees = (await t.call('GET', `/v1/chats/${d}/messages`, { token: bilal.token })).body.messages as any[];
    expect(bilalSees.filter(m => m.deleted)).toHaveLength(2);
    expect(bilalSees.find(m => m.id === his).body).toBe('his');
    expect(((await t.call('GET', '/v1/starred', { token: bilal.token })).body.starred as any[])).toHaveLength(0); // the star went with the message
    expect((await del(ayesha, d, [mine1], 'everyone')).body.skipped).toEqual([{ id: mine1, reason: 'already_deleted' }]);
  });

  it('deletes the pictures of messages deleted for everyone', async () => {
    const d = await dm(ayesha, bilal);
    const sent = (await t.upload(`/v1/chats/${d}/attachments`, ayesha.token, [{ name: 'p.jpg', data: jpg, type: 'image/jpeg' }])).body;
    const url = sent.attachment.url as string;
    expect((await t.app.inject({ method: 'GET', url })).statusCode).toBe(200);
    await del(ayesha, d, [sent.id], 'everyone');
    expect((await t.app.inject({ method: 'GET', url })).statusCode).toBe(404);
  });

  it('refuses people outside the chat and bad input', async () => {
    const d = await dm(ayesha, bilal);
    const a = await sayId(ayesha, d, 'x');
    expect((await del(cara, d, [a])).status).toBe(404);
    expect((await del(outsider, d, [a])).status).toBe(404);
    expect((await del(ayesha, d, [])).status).toBe(400);
    expect((await del(ayesha, d, [a, a, a])).status).toBe(200); // duplicates are merged
    expect((await del(ayesha, d, Array.from({ length: 51 }, (_, i) => ` 0000000-0000-4000-8000-${String(i).padStart(12, '0')}`))).status).toBe(400); // at most 50 at once
    expect((await t.call('POST', `/v1/chats/${d}/messages/delete`, { token: ayesha.token, body: { ids: [a], for: 'nobody' } })).status).toBe(400);
  });
});

describe('permissions and isolation', () => {
  it('rejects every new endpoint for people who are not in the chat, and for other universities', async () => {
    const d = await dm(ayesha, bilal);
    const m = await sayId(ayesha, d, 'hello');
    const calls: [string, string, unknown?][] = [
      ['PATCH', `/v1/chats/${d}/state`, { pinned: true }],
      ['POST', `/v1/chats/${d}/clear`],
      ['DELETE', `/v1/chats/${d}`],
      ['GET', `/v1/chats/${d}/search?q=hello`],
      ['PATCH', `/v1/chats/${d}/messages/${m}`, { body: 'x' }],
      ['POST', `/v1/chats/${d}/messages/forward`, { messageIds: [m], targetIds: [d] }],
      ['PUT', `/v1/chats/${d}/messages/${m}/star`],
      ['POST', `/v1/chats/${d}/messages/delete`, { ids: [m] }],
    ];
    for (const who of [cara, outsider]) {
      for (const [method, url, body] of calls) {
        const r = await t.call(method as 'GET', url, { token: who.token, body });
        expect(r.status, `${who.name} ${method} ${url}`).toBe(404);
      }
    }
    expect((await t.call('GET', `/v1/chats/${d}/messages`, { token: ayesha.token })).body.messages).toHaveLength(1); // nothing changed
    expect((await t.call('GET', '/v1/starred')).status).toBe(401);
    expect((await t.call('GET', '/v1/chats/search?q=hello')).status).toBe(401);
  });

  it('a suspended person cannot use them', async () => {
    const d = await dm(ayesha, bilal);
    await t.pool.query("UPDATE memberships SET status = 'suspended' WHERE user_id = $1", [ayesha.id]);
    expect((await state(ayesha, d, { pinned: true })).status).toBe(403);
    expect((await t.call('GET', '/v1/starred', { token: ayesha.token })).status).toBe(403);
  });

  it('validates the state request', async () => {
    const d = await dm(ayesha, bilal);
    for (const bad of [{}, { pinned: 'yes' }, { mutedFor: '2h' }, { nonsense: true }, { archived: 1 }]) {
      expect((await state(ayesha, d, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('leaves societies and study groups working with the new state', async () => {
    const room = await society([ayesha, bilal]);
    const study = (await t.call('POST', '/v1/study-groups', { token: ayesha.token, body: { title: 'Exam prep' } })).body;
    await t.call('PUT', `/v1/study-groups/${study.id}/join`, { token: bilal.token });
    const studyRoom = (await t.call('GET', `/v1/chats/group/${study.id}`, { token: ayesha.token })).body.id as string;
    await say(ayesha, room, 'society news');
    await say(bilal, studyRoom, 'study news');
    await state(ayesha, room, { pinned: true, mutedFor: '1w' });
    await state(bilal, studyRoom, { archived: true });
    expect(await chat(ayesha, room)).toMatchObject({ pinned: true, muted: true });
    expect(await ids(bilal)).not.toContain(studyRoom);
    expect(await ids(ayesha)).toContain(studyRoom);
    expect((await globalSearch(ayesha, 'news')).map(h => h.kind).sort()).toEqual(['group', 'society']);
    await t.call('POST', `/v1/chats/${room}/clear`, { token: ayesha.token });
    expect(await bodies(bilal, room)).toEqual(['society news']);
  });
});
