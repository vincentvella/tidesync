// Sync in an Expo app: its own database file, the system browser and the keychain. Needs a development build.
import { drizzle } from 'drizzle-orm/expo-sqlite';
import { migrate } from 'drizzle-orm/expo-sqlite/migrator';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { openDatabaseSync } from 'expo-sqlite';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { syncAccount, type AccountOptions, type SyncAccount, type SyncState } from './account.js';
import type { SyncDb } from './core.js';

export type { SyncAccount, SyncConfig, SyncState } from './account.js';

type Options<C extends { id: string }> = AccountOptions<C> & {
  /** What `tidesync-migrations` wrote. */
  migrations: Parameters<typeof migrate>[1];
  /** The app's URL scheme. Register `<scheme>://signed-in` with the sign-in service. */
  scheme: string;
  /** The file holding the synced tables. */
  database?: string;
};

/** Call once and keep the result for the app's life. */
export async function openSync<C extends { id: string }>({ migrations, scheme, database = 'sync.db', ...options }: Options<C>) {
  const db = drizzle(openDatabaseSync(database));
  await migrate(db, migrations);
  const key = `${database}.session`;
  const returnTo = `${scheme}://signed-in`;
  const account = await syncAccount<C>({
    ...options,
    db,
    // React Native takes headers as a third argument, which the DOM types don't know.
    connect: (url, headers) => new (WebSocket as unknown as new (u: string, p: undefined, o: { headers: object }) => WebSocket)(url, undefined, { headers }),
    device: {
      uuid: Crypto.randomUUID,
      sha256: (text) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text, { encoding: Crypto.CryptoEncoding.BASE64 }),
      browse: async (page) => {
        // A private session, or signing out would leave the browser signed in for whoever is next.
        const result = await WebBrowser.openAuthSessionAsync(page(returnTo), returnTo, { preferEphemeralSession: true });
        return result.type === 'success' ? { returnTo, url: result.url } : null;
      },
      load: () => SecureStore.getItemAsync(key),
      // Renewals can happen while the phone is locked, and a login copied to a new phone by a backup would sign one of the two out.
      save: (value) => (value ? SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY }) : SecureStore.deleteItemAsync(key)),
    },
  });
  AppState.addEventListener('change', (state) => {
    if (state === 'active') account.wake(); // the system drops connections in the background
  });
  return account;
}

/** The sync state and the result of `query`, kept current. Define `query` outside the component, or memoize it. */
export function useSync<C extends { id: string }, T>(account: SyncAccount<C>, query: (db: SyncDb) => T): SyncState & { data: T } {
  const [view, setView] = useState(() => ({ ...account.state(), data: account.read(query) }));
  useEffect(() => {
    const show = () => setView({ ...account.state(), data: account.read(query) });
    show();
    return account.subscribe(show);
  }, [account, query]);
  return view;
}
