// Real devices (their own databases) against the real cloud code, run locally by Wrangler.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';

import { openSync } from '../src/bun.js';
import { syncClient } from '../src/client.js';
import { CLOSED, type SyncDb } from '../src/core.js';
import { fakeSignIn } from '../src/testing.js';
import { app, parts, type Change } from './app.js';

const migrationsFolder = join(import.meta.dir, 'migrations');
const port = 40000 + Math.floor(Math.random() * 20000);
const url = `ws://127.0.0.1:${port}/sync`;
const temp = mkdtempSync(join(tmpdir(), 'tidesync-'));
const signIn = fakeSignIn();
let cloud: ReturnType<typeof Bun.spawn>;
const startCloud = async () => {
  cloud = Bun.spawn([join(import.meta.dir, '../node_modules/.bin/wrangler'), 'dev', '-c', join(import.meta.dir, 'wrangler.jsonc'), '--port', String(port), '--persist-to', join(temp, 'cloud'), '--var', `ISSUER:${signIn.url}`], {
    stdout: 'ignore',
    stderr: 'ignore',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  await until(() => fetch(`http://127.0.0.1:${port}/`).then((r) => r.status === 404, () => false), 30_000);
};
const stopCloud = async () => {
  cloud.kill();
  await cloud.exited;
};

async function until(ok: () => boolean | Promise<boolean>, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await ok()) return;
  throw new Error('waited too long');
}
const connect = (token: string) => new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
const all = (db: SyncDb) => db.select().from(parts).orderBy(asc(parts.name)).all();
function device(user: string | null, definition = app) {
  const token = user ? signIn.tokenFor(user) : 'nonsense';
  const db = drizzle(new Database(':memory:'));
  migrate(db, { migrationsFolder });
  const refused: string[] = [];
  const client = syncClient({ definition, db, open: async () => connect(token), onRefused: (ids) => refused.push(...ids), retryMs: 50 });
  return { ...client, refused, counts: () => Object.fromEntries(client.read(all).map((p) => [p.name, p.quantity])), stored: () => all(db).length };
}
const uuid = () => crypto.randomUUID();
const add = (name: string, quantity: number) => ({ id: uuid(), type: 'add' as const, partId: uuid(), name, quantity });
const adjust = (part: { partId: string }, by: number): Change => ({ id: uuid(), type: 'adjust', partId: part.partId, by });

setDefaultTimeout(60_000);
beforeAll(startCloud);
afterAll(async () => {
  await stopCloud();
  signIn.stop();
  rmSync(temp, { recursive: true, force: true });
});

test('a change on one device shows on the other, and on no other account', async () => {
  const [a, b, stranger] = [device('ann'), device('ann'), device('bob')];
  for (const d of [a, b, stranger]) d.start();
  await until(() => [a, b, stranger].every((d) => d.status() === 'live'));
  const part = add('Resistor', 20);
  a.change(part);
  await until(() => b.counts().Resistor === 20);
  b.change(adjust(part, 5));
  await until(() => a.counts().Resistor === 25 && a.waiting() + b.waiting() === 0);
  expect(stranger.counts()).toEqual({});
  for (const d of [a, b, stranger]) d.stop();
});

test('offline changes on both devices all count, and a removed part stays removed', async () => {
  const [a, b] = [device('cat'), device('cat')];
  const [led, fuse] = [add('LED', 100), add('Fuse', 3)];
  a.change(led);
  a.change(fuse);
  expect(a.counts()).toEqual({ Fuse: 3, LED: 100 }); // seen at once...
  expect(a.stored()).toBe(0); // ...without being written before the cloud has ordered it
  a.start();
  b.start();
  await until(() => b.counts().Fuse === 3 && a.waiting() === 0);
  a.stop();
  b.stop();
  a.change(adjust(led, -2));
  a.change(adjust(fuse, 1));
  b.change(adjust(led, 10));
  b.change({ id: uuid(), type: 'remove', partId: fuse.partId });
  expect(a.counts()).toEqual({ LED: 98, Fuse: 4 });
  b.start();
  await until(() => b.status() === 'live' && b.waiting() === 0);
  a.start();
  await until(() => a.waiting() === 0 && b.counts().LED === 108);
  expect(a.counts()).toEqual({ LED: 108 });
  expect(b.counts()).toEqual({ LED: 108 });
  a.stop();
  b.stop();
});

test('a change sent twice counts once, and a long history arrives whole', async () => {
  const a = device('dan');
  const part = add('Screw', 0);
  a.change(part);
  for (let i = 0; i < 1100; i++) a.change(adjust(part, 1));
  const twice = adjust(part, 1);
  const raw = connect(signIn.tokenFor('dan'));
  await until(() => raw.readyState === 1);
  for (const m of [{ type: 'hello', protocol: 1, since: 0 }, { type: 'push', changes: [part] }, { type: 'push', changes: [twice] }, { type: 'push', changes: [twice] }]) raw.send(JSON.stringify(m));
  a.start();
  await until(() => a.status() === 'live' && a.waiting() === 0, 20_000);
  const b = device('dan');
  b.start();
  await until(() => b.status() === 'live');
  expect(b.counts()).toEqual({ Screw: 1101 });
  expect(a.counts()).toEqual({ Screw: 1101 });
  a.stop();
  b.stop();
  raw.close();
});

test('an impossible change is refused without blocking the ones after it', async () => {
  const [a, b] = [device('eve'), device('eve')];
  a.change(add('Fan', 1));
  expect(() => a.change(add('Fan', 2))).toThrow(); // names are unique, and this device can tell
  expect(() => a.change({ ...adjust({ partId: 'nope' }, 1) })).toThrow();
  expect(a.waiting()).toBe(1);
  const clash = add('Fan', 9); // the other device can't know yet
  b.change(clash);
  b.change(add('Belt', 2));
  a.start();
  await until(() => a.waiting() === 0 && a.status() === 'live');
  b.start();
  await until(() => b.waiting() === 0 && b.status() === 'live');
  await until(() => a.counts().Belt === 2);
  expect(b.refused).toEqual([clash.id]);
  expect(b.counts()).toEqual({ Belt: 2, Fan: 1 });
  expect(a.counts()).toEqual({ Belt: 2, Fan: 1 });
  a.stop();
  b.stop();
});

test('strangers, old builds and nonsense are turned away for good', async () => {
  const code = (token: string, message?: object) =>
    new Promise<number | undefined>((resolve) => {
      const ws = connect(token);
      ws.onclose = (e) => resolve(e.code);
      ws.onopen = () => {
        if (message) ws.send(JSON.stringify(message));
      };
    });
  expect(await code('nonsense')).toBe(CLOSED.signedOut);
  expect(await code(signIn.tokenFor('x'), { type: 'push', changes: [add('Early', 1)] })).toBe(CLOSED.malformed);
  expect(await code(signIn.tokenFor('x'), { type: 'push', changes: [{ type: 'adjust', by: 'lots' }] })).toBe(CLOSED.malformed);
  const [nobody, old] = [device(null), device('x', { ...app, protocol: 0 })];
  nobody.start();
  old.start();
  await until(() => nobody.status() === 'signed-out' && old.status() === 'outdated');
});

test('devices reconnect by themselves when the cloud comes back', async () => {
  const [a, b] = [device('fay'), device('fay')];
  a.start();
  b.start();
  a.change(add('Fan', 1));
  await until(() => b.counts().Fan === 1);
  await stopCloud();
  await until(() => a.status() === 'offline');
  a.change(add('Servo', 2));
  await startCloud();
  await until(() => b.counts().Servo === 2, 20_000);
  a.stop();
  b.stop();
});

test('browser sign-in lasts across restarts, renews itself, and keeps two people apart', async () => {
  let saved: string | null = null;
  let as = 'gus';
  const openApp = () =>
    openSync({
      definition: app,
      migrationsFolder,
      database: join(temp, 'device.db'),
      service: 'tidesync-test',
      config: { cloud: url, issuer: signIn.url, clientId: 'test' },
      open: (page) => void fetch(`${page}&as=${as}`), // the person clicking through
      vault: { load: async () => saved, save: async (v) => void (saved = v) },
    });
  let mac = await openApp();
  expect(() => mac.change(add('Relay', 4))).toThrow('Sign in first');
  signIn.lifetime = 1; // already due for renewal, so the next start has to renew
  expect(await mac.signIn()).toBe(true);
  await until(() => mac.state().status === 'live');
  const part = add('Relay', 4);
  mac.change(part);
  await until(() => mac.state().waiting === 0);
  mac.close();

  const before = saved;
  mac = await openApp();
  await until(() => mac.state().status === 'live');
  expect(saved).not.toBe(before);
  const phone = device('gus');
  phone.start();
  await until(() => phone.status() === 'live');
  const update = mac.updated(mac.version());
  phone.change(adjust(part, 3));
  await update;
  expect(mac.read(all)[0]?.quantity).toBe(7);

  as = 'hal';
  await mac.signIn();
  await until(() => mac.state().status === 'live');
  expect(mac.read(all)).toEqual([]);
  await mac.signOut();
  expect(mac.state()).toMatchObject({ signedIn: false, waiting: 0 });
  expect(saved).toBeNull();
  mac.close();
  phone.stop();
});
