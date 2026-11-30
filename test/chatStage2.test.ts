import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createCtx, type Ctx, type TestUser } from './helpers.js';

let t: Ctx;
let ayesha: TestUser;
let bilal: TestUser;
let cara: TestUser;
let dina: TestUser;
let admin: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  t = await createCtx();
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

const group = async (by: TestUser, members: TestUser[], name = 'Study crew') => (await t.call('POST', '/v1/chats/groups', { token: by.token, body: { name, memberIds: members.map(m => m.id) } })).body.id as string;
const say = (u: TestUser, conv: string, body: string, extra: Record<string, unknown> = {}) => t.call('POST', `/v1/chats/${conv}/messages`, { token: u.token, body: { body, ...extra } });
const sayId = async (u: TestUser, conv: string, body: string) => (await say(u, conv, body)).body.id as string;
const thread = async (u: TestUser, conv: string) => (await t.call('GET', `/v1/chats/${conv}/messages`, { token: u.token })).body as { messages: any[]; room: any };
const invite = async (u: TestUser, conv: string) => t.call('POST', `/v1/chats/groups/${conv}/invite`, { token: u.token });
const society = async (head: TestUser, members: TestUser[]) => {
  const s = (await t.call('POST', '/v1/societies', { token: admin.token, body: { name: 'Debate Club', category: 'Cultural' } })).body;
  await t.call('PUT', `/v1/societies/${s.id}/heads/${head.id}`, { token: admin.token });
  for (const u of members) {
    await t.call('PUT', `/v1/societies/${s.id}/join`, { token: u.token });
  }
  return (await t.call('GET', `/v1/chats/society/${s.id}`, { token: head.token })).body.id as string;
};

describe('invite code', () => {
  it('lets only an admin make a code, and shows it only to admins', async () => {
    const conv = await group(ayesha, [bilal]);
    expect((await invite(bilal, conv)).status).toBe(403);
    const made = await invite(ayesha, conv);
    expect(made.status).toBe(200);
    expect(made.body.code).toMatch(/^[A-Z2-9]{10}$/);
    expect((await t.call('GET', `/v1/chats/groups/${conv}`, { token: ayesha.token })).body.inviteCode).toBe(made.body.code);
    expect((await t.call('GET', `/v1/chats/groups/${conv}`, { token: bilal.token })).body.inviteCode).toBeNull();
  });

  it('lets a classmate preview and join, who then sees only what is said afterwards', async () => {
    const conv = await group(ayesha, [bilal]);
    await say(ayesha, conv, 'before cara');
    const { code } = (await invite(ayesha, conv)).body;

    const preview = await t.call('GET', `/v1/chats/groups/join/${code}`, { token: cara.token });
    expect(preview.body).toMatchObject({ id: conv, name: 'Study crew', people: 2, alreadyIn: false });

    const joined = await t.call('POST', `/v1/chats/groups/join/${code}`, { token: cara.token });
    expect(joined.status).toBe(200);
    expect(joined.body).toMatchObject({ id: conv, joined: true });
    await say(bilal, conv, 'after cara');

    const seen = (await thread(cara, conv)).messages.filter(m => m.kind === 'text').map(m => m.body);
    expect(seen).toEqual(['after cara']);
    const people = (await t.call('GET', `/v1/chats/groups/${conv}`, { token: ayesha.token })).body.members.map((x: any) => x.name);
    expect(people).toContain('Cara');
  });

  it('is harmless to join twice', async () => {
    const conv = await group(ayesha, [bilal]);
    const { code } = (await invite(ayesha, conv)).body;
    const again = await t.call('POST', `/v1/chats/groups/join/${code}`, { token: bilal.token });
    expect(again.status).toBe(200);
    expect(again.body.joined).toBe(false);
    expect((await t.call('GET', `/v1/chats/groups/${conv}`, { token: ayesha.token })).body.members).toHaveLength(2);
  });

  it('stops working when it is turned off or replaced', async () => {
    const conv = await group(ayesha, [bilal]);
    const first = (await invite(ayesha, conv)).body.code as string;
    const second = (await invite(ayesha, conv)).body.code as string;
    expect(second).not.toBe(first);
    expect((await t.call('POST', `/v1/chats/groups/join/${first}`, { token: cara.token })).status).toBe(404);
    expect((await t.call('POST', `/v1/chats/groups/join/${second}`, { token: cara.token })).status).toBe(200);
    expect((await t.call('DELETE', `/v1/chats/groups/${conv}/invite`, { token: ayesha.token })).status).toBe(204);
    expect((await t.call('POST', `/v1/chats/groups/join/${second}`, { token: dina.token })).status).toBe(404);
  });

  it('does not work for another university, for junk, or for someone who blocked an admin', async () => {
    const conv = await group(ayesha, [bilal]);
    const { code } = (await invite(ayesha, conv)).body;
    expect((await t.call('GET', `/v1/chats/groups/join/${code}`, { token: outsider.token })).status).toBe(404);
    expect((await t.call('POST', `/v1/chats/groups/join/${code}`, { token: outsider.token })).status).toBe(404);
    expect((await t.call('GET', '/v1/chats/groups/join/abc', { token: cara.token })).status).toBe(404);
    await t.call('PUT', `/v1/users/${ayesha.id}/block`, { token: dina.token });
    expect((await t.call('POST', `/v1/chats/groups/join/${code}`, { token: dina.token })).status).toBe(403);
  });

  it('is refused for people who are not signed in', async () => {
    const conv = await group(ayesha, [bilal]);
    const { code } = (await invite(ayesha, conv)).body;
    expect((await t.call('GET', `/v1/chats/groups/join/${code}`)).status).toBe(401);
  });
});

describe('pinned message', () => {
  it('lets an admin pin and unpin, and everybody sees the pin', async () => {
    const conv = await group(ayesha, [bilal]);
    const id = await sayId(bilal, conv, 'Exam on Monday');
    const pin = await t.call('PUT', `/v1/chats/${conv}/pin`, { token: ayesha.token, body: { messageId: id } });
    expect(pin.status).toBe(200);
    expect(pin.body.pinned).toMatchObject({ id, senderName: 'Bilal', body: 'Exam on Monday' });
    expect((await thread(bilal, conv)).room.pinned.id).toBe(id);

    await t.call('PUT', `/v1/chats/${conv}/pin`, { token: ayesha.token, body: { messageId: null } });
    expect((await thread(bilal, conv)).room.pinned).toBeNull();
  });

  it('is for admins only, and only for a message of this chat', async () => {
    const conv = await group(ayesha, [bilal]);
    const other = await group(ayesha, [bilal], 'Other');
    const id = await sayId(ayesha, conv, 'hello');
    const foreign = await sayId(ayesha, other, 'elsewhere');
    expect((await t.call('PUT', `/v1/chats/${conv}/pin`, { token: bilal.token, body: { messageId: id } })).status).toBe(403);
    expect((await t.call('PUT', `/v1/chats/${conv}/pin`, { token: ayesha.token, body: { messageId: foreign } })).status).toBe(404);
    expect((await t.call('PUT', `/v1/chats/${conv}/pin`, { token: cara.token, body: { messageId: id } })).status).toBe(404); // not a member: the group does not exist for her
  });

  it('disappears when the pinned message is deleted for everyone', async () => {
    const conv = await group(ayesha, [bilal]);
    const id = await sayId(ayesha, conv, 'pin me');
    await t.call('PUT', `/v1/chats/${conv}/pin`, { token: ayesha.token, body: { messageId: id } });
    await t.call('DELETE', `/v1/chats/${conv}/messages/${id}?for=everyone`, { token: ayesha.token });
    expect((await thread(bilal, conv)).room.pinned).toBeNull();
  });

  it('is not shown to a person who deleted that message for themselves', async () => {
    const conv = await group(ayesha, [bilal]);
    const id = await sayId(ayesha, conv, 'pin me');
    await t.call('PUT', `/v1/chats/${conv}/pin`, { token: ayesha.token, body: { messageId: id } });
    await t.call('POST', `/v1/chats/${conv}/messages/delete`, { token: bilal.token, body: { ids: [id], for: 'me' } });
    expect((await thread(bilal, conv)).room.pinned).toBeNull();
    expect((await thread(ayesha, conv)).room.pinned.id).toBe(id);
  });

  it('is not shown to someone who joined after it was written', async () => {
    const conv = await group(ayesha, [bilal]);
    const id = await sayId(bilal, conv, 'old news');
    await t.call('PUT', `/v1/chats/${conv}/pin`, { token: ayesha.token, body: { messageId: id } });
    const { code } = (await invite(ayesha, conv)).body;
    await t.call('POST', `/v1/chats/groups/join/${code}`, { token: cara.token });
    expect((await thread(cara, conv)).room.pinned).toBeNull();
    expect((await thread(bilal, conv)).room.pinned.id).toBe(id);
  });

  it('does not exist in a one-to-one chat', async () => {
    const dmId = (await t.call('POST', '/v1/chats/dm', { token: ayesha.token, body: { userId: bilal.id } })).body.id as string;
    const id = await sayId(ayesha, dmId, 'hi');
    expect((await t.call('PUT', `/v1/chats/${dmId}/pin`, { token: ayesha.token, body: { messageId: id } })).status).toBe(403);
  });
});

describe('mentions', () => {
  it('stores people who are in the room and drops everyone else', async () => {
    const conv = await group(ayesha, [bilal, cara]);
    const sent = await say(ayesha, conv, 'hey @Bilal and @Dina', { mentions: [bilal.id, dina.id, ayesha.id] });
    expect(sent.status).toBe(201);
    expect(sent.body.mentions).toEqual([{ uid: bilal.id, name: 'Bilal' }]); // Dina is not in the group, Ayesha is the sender
    const seenByCara = (await thread(cara, conv)).messages.find(m => m.kind === 'text');
    expect(seenByCara.mentions).toEqual([{ uid: bilal.id, name: 'Bilal' }]);
  });

  it('pings the tagged person even when they muted the group, and nobody else twice', async () => {
    const conv = await group(ayesha, [bilal, cara]);
    await t.call('PATCH', `/v1/chats/${conv}/state`, { token: bilal.token, body: { mutedFor: 'always' } });
    t.push.reset();
    await say(ayesha, conv, 'look @Bilal', { mentions: [bilal.id] });
    const toBilal = t.push.sent.filter(p => p.userIds.includes(bilal.id));
    const toCara = t.push.sent.filter(p => p.userIds.includes(cara.id));
    expect(toBilal).toHaveLength(1);
    expect(toBilal[0]!.message.title).toContain('mentioned you');
    expect(toCara).toHaveLength(1);
    expect(toCara[0]!.message.title).toBe('Study crew');
  });

  it('does not ping a person who blocked the sender', async () => {
    const conv = await group(ayesha, [bilal, cara]);
    await t.call('PUT', `/v1/users/${ayesha.id}/block`, { token: bilal.token });
    t.push.reset();
    await say(ayesha, conv, 'look @Bilal', { mentions: [bilal.id] });
    expect(t.push.sent.some(p => p.userIds.includes(bilal.id))).toBe(false);
  });

  it('is ignored in a one-to-one chat and rejects malformed ids', async () => {
    const dmId = (await t.call('POST', '/v1/chats/dm', { token: ayesha.token, body: { userId: bilal.id } })).body.id as string;
    expect((await say(ayesha, dmId, 'hi', { mentions: [bilal.id] })).body.mentions).toEqual([]);
    const conv = await group(ayesha, [bilal]);
    expect((await say(ayesha, conv, 'hi', { mentions: ['nope'] })).status).toBe(400);
    expect((await say(ayesha, conv, 'hi', { mentions: Array(11).fill(bilal.id) })).status).toBe(400);
  });
});

describe('society room', () => {
  it('makes the society head an admin of the room, and nobody else', async () => {
    const room = await society(ayesha, [bilal]);
    expect((await thread(ayesha, room)).room).toMatchObject({ canAdmin: true, canPost: true, onlyAdminsPost: false });
    expect((await thread(bilal, room)).room).toMatchObject({ canAdmin: false, canPost: true });
  });

  it('lets the head turn announcements on, so members read but cannot write', async () => {
    const room = await society(ayesha, [bilal]);
    expect((await t.call('PATCH', `/v1/chats/${room}/room`, { token: bilal.token, body: { onlyAdminsPost: true } })).status).toBe(403);
    const on = await t.call('PATCH', `/v1/chats/${room}/room`, { token: ayesha.token, body: { onlyAdminsPost: true } });
    expect(on.body).toMatchObject({ onlyAdminsPost: true, canPost: true });

    expect((await say(bilal, room, 'can I talk?')).status).toBe(403);
    expect((await say(ayesha, room, 'Meeting at 5')).status).toBe(201);
    const view = await thread(bilal, room);
    expect(view.room).toMatchObject({ onlyAdminsPost: true, canPost: false, canAdmin: false });
    expect(view.messages.some(m => m.kind === 'text' && m.body === 'Meeting at 5')).toBe(true);

    await t.call('PATCH', `/v1/chats/${room}/room`, { token: ayesha.token, body: { onlyAdminsPost: false } });
    expect((await say(bilal, room, 'now I can')).status).toBe(201);
  });

  it('lets the head pin a message for the whole society', async () => {
    const room = await society(ayesha, [bilal]);
    const id = await sayId(ayesha, room, 'Rules of the club');
    expect((await t.call('PUT', `/v1/chats/${room}/pin`, { token: bilal.token, body: { messageId: id } })).status).toBe(403);
    expect((await t.call('PUT', `/v1/chats/${room}/pin`, { token: ayesha.token, body: { messageId: id } })).status).toBe(200);
    expect((await thread(bilal, room)).room.pinned.body).toBe('Rules of the club');
  });

  it('stops being admin when the head is removed as head', async () => {
    const room = await society(ayesha, [bilal]);
    const s = (await t.call('GET', '/v1/societies', { token: admin.token })).body.societies[0];
    await t.call('DELETE', `/v1/societies/${s.id}/heads/${ayesha.id}`, { token: admin.token });
    expect((await thread(ayesha, room)).room.canAdmin).toBe(false);
  });

  it('keeps study-group rooms and one-to-one chats free of admin settings', async () => {
    const dmId = (await t.call('POST', '/v1/chats/dm', { token: ayesha.token, body: { userId: bilal.id } })).body.id as string;
    expect((await thread(ayesha, dmId)).room).toMatchObject({ canAdmin: false, canPost: true, pinned: null });
    expect((await t.call('PATCH', `/v1/chats/${dmId}/room`, { token: ayesha.token, body: { onlyAdminsPost: true } })).status).toBe(403);
  });
});

describe('group admin changes', () => {
  it('leave a line in the chat when someone becomes or stops being an admin', async () => {
    const conv = await group(ayesha, [bilal]);
    await t.call('PUT', `/v1/chats/groups/${conv}/admins/${bilal.id}`, { token: ayesha.token });
    await t.call('DELETE', `/v1/chats/groups/${conv}/admins/${bilal.id}`, { token: ayesha.token });
    const lines = (await thread(ayesha, conv)).messages.filter(m => m.kind === 'system').map(m => m.body);
    expect(lines).toContain('made Bilal an admin');
    expect(lines).toContain('removed Bilal as an admin');
  });
});
