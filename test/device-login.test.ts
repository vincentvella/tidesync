// Apps with their own sign-in screens: a Clerk session token is swapped for a login that belongs to the device.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { join } from 'node:path';

import { openSync } from '../src/bun.js';
import { SignedOut } from '../src/sign-in.js';
import { app, type Change } from './app.js';
import { all, localCloud, until, uuid } from './cloud.js';

const cloud = localCloud();
const { signIn } = cloud;
const http = cloud.url.replace('ws', 'http');
setDefaultTimeout(60_000);
beforeAll(() => cloud.start());
afterAll(cloud.end);

const add = (name: string): Change => ({ id: uuid(), type: 'add', partId: uuid(), name, quantity: 1 });
const names = (a: { read: (q: typeof all) => { name: string }[] }) => a.read(all).map((p) => p.name);
async function device(saved: { value: string | null } = { value: null }, database = ':memory:') {
  const vault = { load: async () => saved.value, save: async (value: string | null) => void (saved.value = value) };
  const account = await openSync<Change>({ definition: app, config: { cloud: cloud.url }, database, migrationsFolder: join(import.meta.dir, 'migrations'), service: 'test', vault });
  return Object.assign(account, { saved });
}
const ask = (method: string, token: string, headers = {}) => fetch(http, { method, headers: { authorization: `Bearer ${token}`, ...headers } }).then((r) => r.status);
const loginOf = (d: { saved: { value: string | null } }): string => JSON.parse(d.saved.value!).access;

test('two devices sync, and stay signed in without the sign-in service', async () => {
  const [a, b] = [await device(), await device({ value: null }, join(cloud.temp, 'b.db'))];
  await a.signInWith(await signIn.sessionFor('vera'));
  await b.signInWith(await signIn.sessionFor('vera'));
  expect(a.state().user).toBe('vera');
  expect(loginOf(a)).not.toBe(loginOf(b));
  a.change(add('belt'));
  await until(() => names(b).includes('belt'));

  signIn.down = true;
  b.close();
  const again = await device(b.saved, join(cloud.temp, 'b.db')); // the app opened again
  await until(() => again.state().status === 'live');
  a.change(add('hose'));
  await until(() => names(again).includes('hose'));
  signIn.down = false;
  a.close();
  again.close();
});

test('only a genuine session token gets a login', async () => {
  const good = await signIn.sessionFor('sam');
  const [head, body, signature] = good.split('.') as [string, string, string];
  const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), sub: 'vera' })).toString('base64url');
  const none = Buffer.from(JSON.stringify({ alg: 'none', kid: 'fake' })).toString('base64url');
  const bad = [
    '', 'nonsense', 'a.b.c',
    `${head}.${other}.${signature}`, // someone else's name on it
    `${none}.${body}.`,
    await signIn.sessionFor('sam', { exp: Date.now() / 1000 - 60 }),
    await signIn.sessionFor('sam', { nbf: Date.now() / 1000 + 60 }),
    await signIn.sessionFor('sam', { iss: 'https://clerk.example.com' }),
    await signIn.sessionFor('sam', { sid: undefined }), // an OAuth token
    await signIn.sessionFor('sam', { sts: 'pending' }),
    signIn.tokenFor('sam'),
  ];
  for (const token of bad) expect([token, await ask('POST', token)]).toEqual([token, 401]);
  expect(await ask('POST', good)).toBe(200);
  await expect((await device()).signInWith('nonsense')).rejects.toBeInstanceOf(SignedOut);
});

test('a changed login is refused, and a header cannot stand in for one', async () => {
  const a = await device();
  await a.signInWith(await signIn.sessionFor('lee'));
  const [, , id, signature] = loginOf(a).split('.') as [string, string, string, string];
  const vera = Buffer.from('vera').toString('base64url');
  for (const token of [`tide.${vera}.${id}.${signature}`, `tide.${vera}.${id}.`, `tide.${vera}`, 'tide.%.%.%', `${loginOf(a)}.x`]) {
    expect(await ask('DELETE', token)).toBe(401);
    expect(await ask('DELETE', token, { 'tidesync-login': id })).toBe(401);
  }
  a.change(add('still here'));
  await until(() => a.state().waiting === 0 && a.state().status === 'live');
  a.close();
});

test('signing out ends that login only, in the cloud too', async () => {
  const [a, b] = [await device(), await device()];
  await a.signInWith(await signIn.sessionFor('ida'));
  await b.signInWith(await signIn.sessionFor('ida'));
  await until(() => a.state().status === 'live' && b.state().status === 'live');
  const [mine, theirs] = [loginOf(a), loginOf(b)];
  await a.signOut();
  expect(a.state().signedIn).toBe(false);
  expect(await ask('GET', mine)).toBe(401);
  expect(await ask('GET', theirs)).toBe(200);
  b.change(add('still syncing'));
  await until(() => b.state().waiting === 0);
  expect(b.state().status).toBe('live');

  await b.signInWith(await signIn.sessionFor('ida')); // signing in again replaces the login
  await until(async () => (await ask('GET', theirs)) === 401);
  await until(() => b.state().status === 'live');
  b.close();
});

test('signing out the others ends their logins and connections, and nobody else’s', async () => {
  const [a, b, other] = [await device(), await device(), await device()];
  await a.signInWith(await signIn.sessionFor('zoe'));
  await b.signInWith(await signIn.sessionFor('zoe'));
  await other.signInWith(await signIn.sessionFor('ned'));
  await until(() => [a, b, other].every((d) => d.state().status === 'live'));
  const stolen = loginOf(b);
  await a.signOutOthers();
  await until(() => b.state().status === 'signed-out');
  expect(await ask('GET', stolen)).toBe(401);
  expect(await ask('PATCH', stolen, { 'tidesync-end': 'others' })).toBe(401); // it can't sign anyone else out
  a.change(add('mine'));
  await until(() => a.state().waiting === 0);
  expect(a.state().status).toBe('live');
  expect(other.state().status).toBe('live');
  for (const d of [a, b, other]) d.close();
});

test('signing out works offline', async () => {
  const a = await device();
  await a.signInWith(await signIn.sessionFor('kit'));
  await until(() => a.state().status === 'live');
  await cloud.stop();
  await a.signOut();
  expect(a.state().signedIn).toBe(false);
  await cloud.start();
});

test('deleting the account ends every login, for good', async () => {
  const [a, b] = [await device(), await device()];
  await a.signInWith(await signIn.sessionFor('max'));
  await b.signInWith(await signIn.sessionFor('max'));
  await until(() => b.state().status === 'live');
  const old = loginOf(b);
  await until(() => a.state().email === `${a.state().user}@example.com`);
  await a.deleteAccount();
  expect(a.state().signedIn).toBe(false);
  await until(() => b.state().status === 'signed-out');
  expect(await ask('DELETE', old)).toBe(401);
  expect(await ask('GET', old)).toBe(401); // nor can it still ask whose account it was
  await cloud.stop(); // the account's object starts afresh
  await cloud.start();
  expect(await ask('DELETE', old)).toBe(401);
  b.wake();
  await until(() => b.state().status === 'signed-out');
});
