// Connections and sign-ins that go wrong.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';

import { openSync } from '../src/bun.js';
import { syncClient } from '../src/client.js';
import { app, type Change } from './app.js';
import { all, localCloud, until, uuid } from './cloud.js';

const migrationsFolder = join(import.meta.dir, 'migrations');
const cloud = localCloud();
const { signIn } = cloud;
setDefaultTimeout(60_000);
beforeAll(() => cloud.start());
afterAll(cloud.end);

const add = (name: string): Change => ({ id: uuid(), type: 'add', partId: uuid(), name, quantity: 1 });
function client(options: Pick<Parameters<typeof syncClient<Change>>[0], 'open' | 'retryMs' | 'beatMs'>) {
  const db = drizzle(new Database(':memory:'));
  migrate(db, { migrationsFolder });
  return syncClient<Change>({ definition: app, db, ...options });
}

test('a connection that goes silent is replaced, and a quiet one that answers is kept', async () => {
  for (const answers of [false, true]) {
    let connections = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req, s) => (s.upgrade(req) ? undefined : new Response(null, { status: 400 })),
      websocket: {
        open: () => void connections++,
        message(ws, data) {
          if (data !== 'ping') ws.send('{"type":"ready"}');
          else if (answers) ws.send('pong');
        },
      },
    });
    const d = client({ open: async () => new WebSocket(`ws://127.0.0.1:${server.port}`), beatMs: 100 });
    d.start();
    await until(() => d.status() === 'live');
    await Bun.sleep(700);
    if (answers) expect(connections).toBe(1);
    else expect(connections).toBeGreaterThan(1);
    d.stop();
    await server.stop(true);
  }
});

test('waking tries again at once instead of waiting', async () => {
  let online = false;
  const token = signIn.tokenFor('lee');
  const d = client({
    open: async () => {
      if (!online) throw new Error('offline');
      return cloud.connect(token);
    },
    retryMs: 60_000,
  });
  d.start();
  await until(() => d.status() === 'offline');
  online = true;
  d.reconnect();
  await until(() => d.status() === 'live');
  d.stop();
});

test('stopping and starting while still connecting leaves one connection', async () => {
  const token = signIn.tokenFor('max');
  const sockets: WebSocket[] = [];
  const d = client({
    open: async () => {
      await Bun.sleep(100);
      sockets.push(cloud.connect(token));
      return sockets.at(-1)!;
    },
  });
  d.start();
  d.stop();
  d.start();
  await until(() => d.status() === 'live' && sockets.length === 2);
  await Bun.sleep(300); // long enough for both to have opened
  expect(sockets.filter((s) => s.readyState === WebSocket.OPEN).length).toBe(1);
  d.stop();
});

/** An app on a computer, with what its browser and keychain do. */
function desktop(name: string) {
  const it = {
    saved: null as string | null,
    save: async (v: string | null) => void (it.saved = v),
    browse: ((page) => void fetch(`${page}&as=${name}`)) as (page: string) => void,
    open: () =>
      openSync({
        definition: app,
        migrationsFolder,
        database: join(cloud.temp, `${name}.db`),
        service: 'tidesync-test',
        config: { cloud: cloud.url, issuer: signIn.url, clientId: 'test' },
        open: (page) => it.browse(page),
        vault: { load: async () => it.saved, save: (v) => it.save(v) },
      }),
  };
  return it;
}
const returnTo = (page: string, answer: Record<string, string>) => {
  const q = new URL(page).searchParams;
  return fetch(`${q.get('redirect_uri')}?${new URLSearchParams({ state: q.get('state')!, ...answer })}`);
};

test('a sign-in that is refused, forged, abandoned or interrupted changes nothing, and the next one works', async () => {
  const mac = desktop('nia');
  const account = await mac.open();
  const works = mac.browse;
  mac.browse = (page) => void returnTo(page, { error: 'access_denied', error_description: 'You said no' });
  await expect(account.signIn()).rejects.toThrow('You said no');
  mac.browse = (page) => void returnTo(page, { code: 'stolen', state: 'someone else’s' });
  await expect(account.signIn()).rejects.toThrow('different sign-in');
  mac.browse = (page) => void returnTo(page, { code: 'made up' });
  await expect(account.signIn()).rejects.toThrow('no longer valid');
  signIn.down = true;
  mac.browse = works;
  await expect(account.signIn()).rejects.toThrow('503');
  signIn.down = false;
  expect(account.state().signedIn).toBe(false);
  expect(mac.saved).toBeNull();

  mac.browse = () => {}; // the tab is left open...
  const abandoned = account.signIn();
  await Bun.sleep(50);
  mac.browse = works;
  expect(await account.signIn()).toBe(true); // ...and they click again
  expect(await abandoned).toBe(false);
  await until(() => account.state().status === 'live');
  account.close();
});

test('losing access keeps unsent changes for when the same person signs in again', async () => {
  const mac = desktop('oli');
  const account = await mac.open();
  await account.signIn();
  await until(() => account.state().status === 'live');
  signIn.revoke();
  account.wake(); // reconnects, and is turned away
  await until(() => account.state().status === 'signed-out');
  account.change(add('Fan'));
  expect(account.state()).toMatchObject({ signedIn: true, waiting: 1 });
  await account.signIn();
  await until(() => account.state().status === 'live' && account.state().waiting === 0);
  expect(account.read(all).map((p) => p.name)).toEqual(['Fan']);
  account.close();
});

test('the sign-in service being down is not being signed out', async () => {
  const mac = desktop('pam');
  let account = await mac.open();
  signIn.lifetime = 1; // due for renewal at the next start
  await account.signIn();
  await until(() => account.state().status === 'live');
  account.close();
  signIn.down = true;
  account = await mac.open();
  await until(() => account.state().status === 'offline');
  signIn.down = false;
  await until(() => account.state().status === 'live');
  account.close();
  signIn.lifetime = 3600;
});

test('signing out while the session is being renewed stays signed out', async () => {
  const mac = desktop('ray');
  let account = await mac.open();
  signIn.lifetime = 1;
  await account.signIn();
  await until(() => account.state().status === 'live');
  account.close();
  signIn.delay = 300;
  account = await mac.open(); // starts renewing
  await Bun.sleep(100);
  await account.signOut();
  await Bun.sleep(500);
  expect(mac.saved).toBeNull();
  expect(account.state()).toMatchObject({ signedIn: false, status: 'offline' });
  signIn.delay = 0;
  signIn.lifetime = 3600;
});

test('looking up the email address never renews the login', async () => {
  const mac = desktop('eve');
  signIn.lifetime = 1; // always due for renewal
  const account = await mac.open();
  let atConnect: string | null = null;
  account.subscribe(() => void (account.state().status === 'live' && (atConnect ??= mac.saved)));
  await account.signIn();
  await until(() => account.state().email !== null);
  expect(atConnect).not.toBeNull();
  expect(mac.saved).toBe(atConnect!);
  account.close();
  signIn.lifetime = 3600;
});

test('signing in as someone else never shows the emptied tables as the last person’s', async () => {
  const mac = desktop('sam');
  const account = await mac.open();
  await account.signIn();
  await until(() => account.state().status === 'live');
  const sam = account.state().user;
  const fan = add('Fan');
  account.change(fan);
  account.change(fan); // the same change again is the same change
  expect(account.read(all)).toMatchObject([{ quantity: 1 }]);
  let wrong = false;
  account.subscribe(() => void Promise.resolve().then(() => (wrong ||= account.state().user === sam && !account.read(all).length)));
  const watch = setInterval(() => (wrong ||= account.state().user === sam && !account.read(all).length), 0);
  const save = mac.save;
  mac.save = async (v) => {
    await Bun.sleep(30); // a slow keychain
    await save(v);
  };
  mac.browse = (page) => void fetch(`${page}&as=tia`);
  await account.signIn();
  clearInterval(watch);
  expect(wrong).toBe(false);
  expect(account.state().user).not.toBe(sam);
  expect(account.read(all)).toEqual([]);
  account.close();
});
