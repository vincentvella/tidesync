// The Expo part, with stand-ins for the phone: real SQLite, a pretend browser and keychain.
import { afterAll, beforeAll, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';

import { app, type Change } from './app.js';
import { all, localCloud, until, uuid } from './cloud.js';
import migrations from './migrations.gen.js';

const cloud = localCloud();
const keychain = new Map<string, string>();
const files = new Map<string, Database>();
let person: string | null = null;
let appState = (_: string) => {};

mock.module('react-native', () => ({ AppState: { addEventListener: (_: string, listener: typeof appState) => (appState = listener) } }));
mock.module('expo-crypto', () => ({
  randomUUID: uuid,
  digestStringAsync: async (_: string, text: string, { encoding }: { encoding: 'base64' }) => new Bun.CryptoHasher('sha256').update(text).digest(encoding),
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { BASE64: 'base64' },
}));
mock.module('expo-secure-store', () => ({
  getItemAsync: async (key: string) => {
    if (!/^[\w.-]+$/.test(key)) throw new Error('Invalid key'); // as the real one does
    return keychain.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => void keychain.set(key, value),
  deleteItemAsync: async (key: string) => void keychain.delete(key),
}));
mock.module('expo-web-browser', () => ({
  openAuthSessionAsync: async (page: string, returnTo: string) => {
    if (!person) return { type: 'cancel' };
    const url = (await fetch(`${page}&as=${person}`, { redirect: 'manual' })).headers.get('location')!;
    return url.startsWith(returnTo) ? { type: 'success', url } : { type: 'cancel' };
  },
}));
mock.module('expo-sqlite', () => ({
  addDatabaseChangeListener: () => {},
  openDatabaseSync(name: string) {
    const db = files.get(name) ?? new Database(':memory:');
    files.set(name, db);
    return {
      prepareSync(text: string) {
        const statement = db.query(text);
        return {
          executeSync(params: any[]) {
            const { changes, lastInsertRowid } = /^\s*(select|with)|returning/i.test(text) ? { changes: 0, lastInsertRowid: 0 } : statement.run(...params);
            return { changes, lastInsertRowId: lastInsertRowid, getAllSync: () => statement.all(...params), getFirstSync: () => statement.get(...params) };
          },
          executeForRawResultSync: (params: any[]) => ({ getAllSync: () => statement.values(...params), getFirstSync: () => statement.values(...params)[0] }),
        };
      },
    };
  },
}));
// React Native takes headers as a third argument.
const Real = globalThis.WebSocket;
globalThis.WebSocket = class extends Real {
  constructor(url: string, protocols?: any, options?: any) {
    super(url, options ?? protocols);
  }
} as typeof WebSocket;

const { openSync, useSync } = await import('../src/expo.js');
const open = () => openSync({ definition: app, migrations, scheme: 'myapp', config: { cloud: cloud.url, issuer: cloud.signIn.url, clientId: 'test' } });

setDefaultTimeout(60_000);
beforeAll(() => cloud.start());
afterAll(async () => {
  globalThis.WebSocket = Real;
  await cloud.end();
});

test('a phone signs in, syncs, shows changes as they arrive and stays signed in', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let phone = await open();
  expect(await phone.signIn()).toBe(false); // closed the browser
  person = 'uma';
  expect(await phone.signIn()).toBe(true);
  await until(() => phone.state().status === 'live');

  const shown: string[] = [];
  function Screen() {
    const { data, status, waiting } = useSync(phone, all);
    shown.push(`${status} ${waiting} ${data.map((p) => `${p.name} ${p.quantity}`).join()}`);
    return null;
  }
  let screen!: ReturnType<typeof create>;
  await act(async () => void (screen = create(createElement(Screen))));
  expect(shown.at(-1)).toBe('live 0 ');
  const part = { id: uuid(), type: 'add' as const, partId: uuid(), name: 'Fan', quantity: 2 };
  await act(async () => phone.change(part));
  expect(shown.some((s) => s === 'live 1 Fan 2')).toBe(true); // before the cloud has it
  const mac = cloud.device<Change>('uma');
  mac.start();
  await until(() => mac.counts().Fan === 2);
  await act(async () => {
    mac.change({ id: uuid(), type: 'adjust', partId: part.partId, by: 3 });
    await until(() => phone.read(all)[0]?.quantity === 5);
  });
  expect(shown.at(-1)).toBe('live 0 Fan 5');
  await act(async () => screen.unmount());
  phone.close();

  phone = await open(); // the app restarts
  expect(phone.read(all)).toMatchObject([{ name: 'Fan', quantity: 5 }]);
  await until(() => phone.state().status === 'live');
  let dropped = false;
  phone.subscribe(() => (dropped ||= phone.state().status !== 'live'));
  appState('background');
  expect(dropped).toBe(false);
  appState('active'); // checks its connection when opened again
  expect(dropped).toBe(true);
  await until(() => phone.state().status === 'live');
  await phone.signOut();
  expect(keychain.size).toBe(0);
  expect(phone.read(all)).toEqual([]);
  mac.stop();
});
