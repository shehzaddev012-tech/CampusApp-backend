import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { detectAudio } from '../src/modules/chat.js';
import { createCtx, type Ctx, type TestUser } from './helpers.js';

let t: Ctx;
let ayesha: TestUser;
let bilal: TestUser;
let cara: TestUser;
let jpg: Buffer;
/** The first bytes of an AAC voice note in an MP4 container ("ftyp"), then some audio-looking bytes. */
const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(300, 7)]);

beforeAll(async () => {
  t = await createCtx();
  jpg = await sharp({ create: { width: 90, height: 60, channels: 3, background: '#FF6600' } }).jpeg().toBuffer();
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  await t.universe('iac');
  ayesha = await t.user({ email: 'ayesha@iac.test', name: 'Ayesha', uni: 'iac' });
  bilal = await t.user({ email: 'bilal@iac.test', name: 'Bilal', uni: 'iac' });
  cara = await t.user({ email: 'cara@iac.test', name: 'Cara', uni: 'iac' });
});

const dm = async (a: TestUser, b: TestUser) => (await t.call('POST', '/v1/chats/dm', { token: a.token, body: { userId: b.id } })).body.id as string;
const group = async (by: TestUser, members: TestUser[]) => (await t.call('POST', '/v1/chats/groups', { token: by.token, body: { name: 'Crew', memberIds: members.map(m => m.id) } })).body.id as string;
const say = async (u: TestUser, conv: string, body: string) => (await t.call('POST', `/v1/chats/${conv}/messages`, { token: u.token, body: { body } })).body;
const voice = (u: TestUser, conv: string, data: Buffer, durationMs: string | number = 4200) => t.upload(`/v1/chats/${conv}/attachments`, u.token, [{ name: 'v.m4a', data, type: 'audio/mp4' }], { durationMs: String(durationMs) });
const media = async (u: TestUser, conv: string, type: string, before?: number) => (await t.call('GET', `/v1/chats/${conv}/media?type=${type}${before ? `&before=${before}` : ''}`, { token: u.token })).body as { items: any[]; more: boolean };
const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200, 1)]);

describe('detectAudio', () => {
  it('accepts what phones record and refuses everything else', () => {
    expect(detectAudio(m4a)?.mime).toBe('audio/mp4');
    expect(detectAudio(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(20)]))?.ext).toBe('ogg');
    expect(detectAudio(Buffer.concat([Buffer.from([0xff, 0xf1]), Buffer.alloc(20)]))?.ext).toBe('aac');
    expect(detectAudio(Buffer.from('MZ' + 'x'.repeat(40)))).toBeNull(); // an executable
    expect(detectAudio(jpg)).toBeNull();
    expect(detectAudio(Buffer.alloc(4))).toBeNull();
  });
});

describe('voice messages', () => {
  it('are sent with their length, shown to the other person, and play from a signed link', async () => {
    const conv = await dm(ayesha, bilal);
    const sent = await voice(ayesha, conv, m4a, 4200);
    expect(sent.status).toBe(201);
    expect(sent.body.attachment).toMatchObject({ kind: 'audio', durationMs: 4200, mime: 'audio/mp4' });
    expect(sent.body.attachment.thumbUrl).toBeNull();

    const seen = (await t.call('GET', `/v1/chats/${conv}/messages`, { token: bilal.token })).body.messages.at(-1);
    expect(seen.attachment).toMatchObject({ kind: 'audio', durationMs: 4200 });

    const file = await t.app.inject({ method: 'GET', url: seen.attachment.url });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('audio/mp4');
    expect(file.headers['accept-ranges']).toBe('bytes');
    expect(file.rawPayload.length).toBe(m4a.length);
  });

  it('can be played from the middle (byte ranges)', async () => {
    const conv = await dm(ayesha, bilal);
    const url = (await voice(ayesha, conv, m4a)).body.attachment.url as string;
    const part = await t.app.inject({ method: 'GET', url, headers: { range: 'bytes=100-199' } });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 100-199/${m4a.length}`);
    expect(part.rawPayload.length).toBe(100);
    const tail = await t.app.inject({ method: 'GET', url, headers: { range: 'bytes=300-' } });
    expect(tail.statusCode).toBe(206);
    expect(tail.rawPayload.length).toBe(m4a.length - 300);
    expect((await t.app.inject({ method: 'GET', url, headers: { range: 'bytes=9999-' } })).statusCode).toBe(416);
  });

  it('are refused when the file is not audio, or the length is missing or silly', async () => {
    const conv = await dm(ayesha, bilal);
    expect((await voice(ayesha, conv, jpg)).status).toBe(400);
    expect((await voice(ayesha, conv, Buffer.from('MZ' + 'x'.repeat(40)))).status).toBe(400);
    expect((await voice(ayesha, conv, m4a, 100)).status).toBe(400); // too short
    expect((await voice(ayesha, conv, m4a, 11 * 60_000)).status).toBe(400); // too long
    expect((await voice(ayesha, conv, m4a, 'abc')).status).toBe(400);
    // a document sent without a length still works as a document, and cannot pretend to be a voice message
    const doc = await t.upload(`/v1/chats/${conv}/attachments`, ayesha.token, [{ name: 'a.pdf', data: pdf, type: 'application/pdf' }]);
    expect(doc.body.attachment.kind).toBe('file');
  });

  it('show as a voice message in the chat list and in forward copies', async () => {
    const a = await dm(ayesha, bilal);
    await voice(ayesha, a, m4a, 65_000);
    const list = (await t.call('GET', '/v1/chats', { token: bilal.token })).body.chats;
    expect(list[0].lastMessage.body).toContain('Voice message');
    expect(list[0].lastMessage.body).toContain('1:05');

    const id = (await t.call('GET', `/v1/chats/${a}/messages`, { token: ayesha.token })).body.messages.at(-1).id as string;
    const b = await dm(ayesha, cara);
    const fwd = await t.call('POST', `/v1/chats/${a}/messages/forward`, { token: ayesha.token, body: { messageIds: [id], targetIds: [b] } });
    expect(fwd.body.sent).toHaveLength(1);
    const copy = (await t.call('GET', `/v1/chats/${b}/messages`, { token: cara.token })).body.messages.at(-1);
    expect(copy.attachment).toMatchObject({ kind: 'audio', durationMs: 65_000 });
    expect(copy.forwarded).not.toBeNull();
  });

  it('cannot be opened by someone outside the chat or without a signature', async () => {
    const conv = await dm(ayesha, bilal);
    const url = (await voice(ayesha, conv, m4a)).body.attachment.url as string;
    expect((await t.app.inject({ method: 'GET', url: url.replace(/sig=[^&]+/, 'sig=bad') })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: url.split('?')[0]! })).statusCode).toBe(404);
  });

  it('are removed from the storage list when deleted for everyone', async () => {
    const conv = await dm(ayesha, bilal);
    const id = (await voice(ayesha, conv, m4a)).body.id as string;
    await t.call('DELETE', `/v1/chats/${conv}/messages/${id}?for=everyone`, { token: ayesha.token });
    const left = await t.pool.query('SELECT 1 FROM message_attachments WHERE message_id = $1', [id]);
    expect(left.rowCount).toBe(0);
  });
});

describe('media gallery', () => {
  it('lists pictures, documents and links separately, newest first', async () => {
    const conv = await dm(ayesha, bilal);
    await t.upload(`/v1/chats/${conv}/attachments`, ayesha.token, [{ name: 'p.jpg', data: jpg, type: 'image/jpeg' }], { caption: 'first' });
    await t.upload(`/v1/chats/${conv}/attachments`, bilal.token, [{ name: 'notes.pdf', data: pdf, type: 'application/pdf' }]);
    await say(ayesha, conv, 'read https://example.com/a and http://iac.edu.pk/b?x=1 please');
    await say(bilal, conv, 'plain text, no link');
    await voice(bilal, conv, m4a); // voice messages are in neither tab

    const pics = await media(ayesha, conv, 'media');
    expect(pics.items.map(i => i.attachment.kind)).toEqual(['image']);
    const docs = await media(ayesha, conv, 'docs');
    expect(docs.items.map(i => i.attachment.name)).toEqual(['notes.pdf']);
    const links = await media(ayesha, conv, 'links');
    expect(links.items).toHaveLength(1);
    expect(links.items[0].links).toEqual(['https://example.com/a', 'http://iac.edu.pk/b?x=1']);
    expect(links.more).toBe(false);
  });

  it('pages through long lists', async () => {
    const conv = await dm(ayesha, bilal);
    for (let i = 0; i < 43; i++) {
      await say(ayesha, conv, `link ${i} https://example.com/${i}`);
    }
    const first = await media(ayesha, conv, 'links');
    expect(first.items).toHaveLength(40);
    expect(first.more).toBe(true);
    const second = await media(ayesha, conv, 'links', first.items.at(-1).createdAt);
    expect(second.items).toHaveLength(3);
    expect(second.more).toBe(false);
    expect(new Set([...first.items, ...second.items].map(i => i.id)).size).toBe(43);
  });

  it('respects who may see what: deleted, hidden, blocked, and before joining', async () => {
    const conv = await group(ayesha, [bilal]);
    const old = (await say(ayesha, conv, 'old https://old.example')).id as string;
    await t.call('PUT', `/v1/chats/groups/${conv}/admins/${bilal.id}`, { token: ayesha.token });
    const code = (await t.call('POST', `/v1/chats/groups/${conv}/invite`, { token: ayesha.token })).body.code as string;
    await t.call('POST', `/v1/chats/groups/join/${code}`, { token: cara.token });
    const fresh = (await say(ayesha, conv, 'new https://new.example')).id as string;
    const gone = (await say(ayesha, conv, 'gone https://gone.example')).id as string;
    await t.call('DELETE', `/v1/chats/${conv}/messages/${gone}?for=everyone`, { token: ayesha.token });
    void old;

    expect((await media(cara, conv, 'links')).items.map(i => i.id)).toEqual([fresh]); // nothing from before Cara joined, nothing deleted
    expect((await media(bilal, conv, 'links')).items.map(i => i.id)).toEqual([fresh, old]);

    await t.call('POST', `/v1/chats/${conv}/messages/delete`, { token: bilal.token, body: { ids: [fresh], for: 'me' } });
    expect((await media(bilal, conv, 'links')).items.map(i => i.id)).toEqual([old]);
    await t.call('PUT', `/v1/users/${ayesha.id}/block`, { token: bilal.token });
    expect((await media(bilal, conv, 'links')).items).toEqual([]);
  });

  it('is only for people in the chat, and rejects a bad type', async () => {
    const conv = await dm(ayesha, bilal);
    expect((await t.call('GET', `/v1/chats/${conv}/media?type=media`, { token: cara.token })).status).toBe(404);
    expect((await t.call('GET', `/v1/chats/${conv}/media?type=videos`, { token: ayesha.token })).status).toBe(400);
    expect((await t.call('GET', `/v1/chats/${conv}/media`, { token: ayesha.token })).status).toBe(400);
  });
});

describe('who reacted', () => {
  it('lists the people behind each reaction, in the order they reacted', async () => {
    const conv = await group(ayesha, [bilal, cara]);
    const id = (await say(ayesha, conv, 'lunch?')).id as string;
    await t.call('PUT', `/v1/chats/${conv}/messages/${id}/reaction`, { token: bilal.token, body: { emoji: '👍' } });
    await t.call('PUT', `/v1/chats/${conv}/messages/${id}/reaction`, { token: cara.token, body: { emoji: '👍' } });
    await t.call('PUT', `/v1/chats/${conv}/messages/${id}/reaction`, { token: ayesha.token, body: { emoji: '❤️' } });

    const r = (await t.call('GET', `/v1/chats/${conv}/messages/${id}/reactions`, { token: ayesha.token })).body.reactions as any[];
    expect(r.map(x => x.emoji)).toEqual(['👍', '❤️']);
    expect(r[0].users.map((u: any) => u.name)).toEqual(['Bilal', 'Cara']);
    expect(r[1].users).toEqual([expect.objectContaining({ name: 'Ayesha', mine: true })]);
  });

  it('leaves out people who blocked me or whom I blocked, and needs access to the chat', async () => {
    const conv = await group(ayesha, [bilal, cara]);
    const id = (await say(ayesha, conv, 'hi')).id as string;
    await t.call('PUT', `/v1/chats/${conv}/messages/${id}/reaction`, { token: bilal.token, body: { emoji: '👍' } });
    await t.call('PUT', `/v1/chats/${conv}/messages/${id}/reaction`, { token: cara.token, body: { emoji: '👍' } });
    await t.call('PUT', `/v1/users/${cara.id}/block`, { token: bilal.token });
    const r = (await t.call('GET', `/v1/chats/${conv}/messages/${id}/reactions`, { token: bilal.token })).body.reactions as any[];
    expect(r[0].users.map((u: any) => u.name)).toEqual(['Bilal']);
    const outsider = await t.user({ email: 'dina@iac.test', name: 'Dina', uni: 'iac' });
    expect((await t.call('GET', `/v1/chats/${conv}/messages/${id}/reactions`, { token: outsider.token })).status).toBe(404);
  });
});
