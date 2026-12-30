// Keeping history short, and deleting an account, against the real cloud code.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';

import { openSync } from '../src/bun.js';
import { createLog, history } from '../src/core.js';
import { app, type Change } from './app.js';
import { all, localCloud, until, uuid } from './cloud.js';

const { url, temp, signIn, connect, device, start, end } = localCloud();
const add = (name: string): Change & { partId: string } => ({ id: uuid(), type: 'add', partId: uuid(), name, quantity: 0 });
const count = (part: { partId: string }, quantity: number): Change => ({ id: uuid(), type: 'count', partId: part.partId, quantity });
/** What a new device is sent, from a plain connection. */
async function sent(user: string, push: Change[] = []) {
  const ws = connect(signIn.tokenFor(user));
  const changes: { seq: number; change: Change }[] = [];
  let ready = false;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', protocol: 1, since: 0 }));
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(String(data));
    if (m.type === 'changes') changes.push(...m.changes);
    if (m.type === 'ready') ready = true;
  };
  await until(() => ready);
  const first = changes.length;
  if (push.length) {
    ws.send(JSON.stringify({ type: 'push', changes: push }));
    await until(() => changes.length >= first + push.length);
  }
  ws.close();
  return changes;
}

setDefaultTimeout(60_000);
beforeAll(() => start());
afterAll(end);

test('a new device gets only the last of the changes that replace each other', async () => {
  const [a, b] = [device<Change>('ivy'), device<Change>('ivy')];
  const [fan, led] = [add('Fan'), add('LED')];
  const old = count(fan, 1);
  for (const c of [fan, led, old, ...Array.from({ length: 300 }, (_, i) => count(fan, i + 2)), count(led, 7)]) a.change(c);
  a.start();
  b.start(); // hears some live and some from history
  await until(() => a.waiting() === 0 && b.counts().LED === 7);
  expect((await sent('ivy')).map((c) => c.change.type)).toEqual(['add', 'add', 'count', 'count']);

  // The first one again, as if its answer was lost: recognised, though it was replaced long ago.
  const again = (await sent('ivy', [old])).at(-1)!;
  expect(again.change).toEqual(old);
  expect(again.seq).toBeLessThan(301);
  const late = device<Change>('ivy');
  late.start();
  await until(() => late.status() === 'live');
  for (const d of [a, b, late]) {
    expect(d.counts()).toEqual({ Fan: 301, LED: 7 });
    d.stop();
  }
});

test('a history made before trimming keeps what it has', () => {
  const db = drizzle(new Database(':memory:'));
  db.run(sql`create table _sync_log (seq integer primary key autoincrement not null, id text not null unique, change text not null)`);
  db.run(sql`insert into _sync_log (id, change) values ('a', '{"id":"a"}')`);
  createLog(db);
  createLog(db); // and again at every start
  expect(history(db, 0, 10)).toEqual([{ seq: 1, change: { id: 'a' } }]);
});

test('deleting an account erases it everywhere, and failing to changes nothing', async () => {
  const vault = { saved: null as string | null };
  const mac = await openSync({
    definition: app,
    migrationsFolder: join(import.meta.dir, 'migrations'),
    database: join(temp, 'delete.db'),
    service: 'tidesync-test',
    config: { cloud: url, issuer: signIn.url, clientId: 'test' },
    open: (page) => void fetch(`${page}&as=jo`),
    vault: { load: async () => vault.saved, save: async (v) => void (vault.saved = v) },
  });
  await mac.signIn();
  await until(() => mac.state().email === 'jo@example.com'); // so people can see whose account they are deleting
  const [phone, other] = [device<Change>('jo'), device<Change>('kim')];
  phone.start();
  other.start();
  other.change(add('Theirs'));
  mac.change(add('Fan'));
  await until(() => phone.counts().Fan === 0 && other.waiting() === 0);

  signIn.down = true;
  await expect(mac.deleteAccount()).rejects.toThrow('Try again');
  signIn.down = false;
  expect(mac.read(all)).toHaveLength(1);
  expect(await sent('jo')).toHaveLength(1);

  await mac.deleteAccount();
  expect(mac.state()).toMatchObject({ signedIn: false, user: null, email: null });
  expect(mac.read(all)).toEqual([]);
  expect(vault.saved).toBeNull();
  await until(() => phone.status() === 'signed-out');
  await expect(mac.deleteAccount()).rejects.toThrow('Sign in first');
  expect(await sent('kim')).toHaveLength(1); // nobody else's
  expect((await fetch(url.replace('ws', 'http'), { method: 'DELETE', headers: { authorization: 'Bearer nonsense' } })).status).toBe(401);
  expect((await fetch(url.replace('ws', 'http'), { headers: { authorization: 'Bearer nonsense' } })).status).toBe(401);
  expect((await fetch(url.replace('ws', 'http'))).status).toBe(426);
  mac.close();
  phone.stop();
  other.stop();
});
