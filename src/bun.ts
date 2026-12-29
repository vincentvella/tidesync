// Sync in a Bun process on someone's computer, such as a desktop app's local server.
import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';

import { syncAccount, type AccountOptions } from './account.js';
import type { Device } from './sign-in.js';

export type { SyncAccount, SyncConfig, SyncState } from './account.js';

const SIGN_IN_MS = 5 * 60_000;
const COMMAND = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler'] : ['xdg-open'];

/** Opens the browser and waits for it to come back to a one-off address on this computer. */
function browser(open: (url: string) => void): Device['browse'] {
  let giveUp = () => {};
  return (build) => {
    giveUp(); // a second click starts over
    return new Promise((resolve) => {
      const done = (result: { returnTo: string; url: string } | null) => {
        clearTimeout(timer);
        void listener.stop();
        resolve(result);
      };
      const listener = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          if (new URL(req.url).pathname !== '/callback') return new Response(null, { status: 404 });
          setTimeout(done, 0, { returnTo, url: req.url });
          return new Response('<!doctype html><meta charset="utf-8"><title>Signed in</title><body style="font:16px system-ui;margin:20vh auto;max-width:24em">You can close this tab and go back to the app.', { headers: { 'content-type': 'text/html' } });
        },
      });
      const returnTo = `http://127.0.0.1:${listener.port}/callback`; // register http://127.0.0.1/callback; the port may vary
      const timer = setTimeout(done, SIGN_IN_MS, null);
      giveUp = () => done(null);
      open(build(returnTo));
    });
  };
}

type Options<C extends { id: string }> = AccountOptions<C> & {
  /** The database file holding the synced tables. */
  database: string;
  /** drizzle-kit's output folder. */
  migrationsFolder: string;
  /** Names the app in the system keychain, e.g. com.example.app. */
  service: string;
  open?: (url: string) => void;
  /** Where the session is kept; the system keychain unless you say otherwise. */
  vault?: Pick<Device, 'load' | 'save'>;
};

export async function openSync<C extends { id: string }>({ database, migrationsFolder, service, open = (url) => void Bun.spawn([...COMMAND, url]), vault, ...options }: Options<C>) {
  const db = drizzle(new Database(database, { create: true }));
  migrate(db, { migrationsFolder });
  const secret = { service, name: `${options.config.issuer ?? options.config.cloud} ${database}` };
  const account = await syncAccount<C>({
    ...options,
    db,
    connect: (url, headers) => new WebSocket(url, { headers } as unknown as string[]), // Bun's own option, which the DOM types don't know
    device: {
      uuid: () => crypto.randomUUID(),
      sha256: async (text) => new Bun.CryptoHasher('sha256').update(text).digest('base64'),
      browse: browser(open),
      load: () => Bun.secrets.get(secret),
      save: async (value) => {
        if (value) await Bun.secrets.set({ ...secret, value });
        else await Bun.secrets.delete(secret);
      },
      ...vault,
    },
  });
  let version = 1;
  account.subscribe(() => version++);
  return {
    ...account,
    /** Goes up with every update. */
    version: () => version,
    /** Resolves once there is something newer than `seen`, or after `ms`. For passing updates on to a window by long polling. */
    async updated(seen: number, ms = 25_000) {
      if (seen !== version) return;
      await new Promise<void>((resolve) => {
        const end = () => {
          clearTimeout(timer);
          stop();
          resolve();
        };
        const timer = setTimeout(end, ms);
        const stop = account.subscribe(end);
      });
    },
  };
}
