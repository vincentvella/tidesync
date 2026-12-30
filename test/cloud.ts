// A local cloud and devices for tests, shared by every test file.
import { Database } from 'bun:sqlite';
import { mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';

import { syncClient } from '../src/client.js';
import type { SyncDb } from '../src/core.js';
import type { Definition } from '../src/index.js';
import { fakeSignIn } from '../src/testing.js';
import { app, parts } from './app.js';

export const uuid = () => crypto.randomUUID();
export async function until(ok: () => boolean | Promise<boolean>, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await ok()) return;
  throw new Error('waited too long');
}
export const all = (db: SyncDb) => db.select().from(parts).orderBy(asc(parts.name)).all();

/** Wrangler running test/<worker>.ts, keeping its data between restarts, even as another version. */
export function localCloud() {
  // Below the ports systems hand to outgoing connections (Linux: from 32768), which can't be listened on until a minute after they close.
  const port = 20000 + Math.floor(Math.random() * 12000);
  const temp = mkdtempSync(join(tmpdir(), 'tidesync-'));
  const log = join(temp, 'wrangler.log');
  const signIn = fakeSignIn();
  let running: ReturnType<typeof Bun.spawn>;
  const url = `ws://127.0.0.1:${port}/sync`;
  const start = async (worker = 'worker') => {
    const args = ['dev', join(import.meta.dir, `${worker}.ts`), '-c', join(import.meta.dir, 'wrangler.jsonc'), '--port', String(port), '--inspector-port', '0', '--persist-to', join(temp, 'cloud'), '--var', `ISSUER:${signIn.url}`];
    const out = openSync(log, 'a');
    running = Bun.spawn([join(import.meta.dir, '../node_modules/.bin/wrangler'), ...args], { stdout: out, stderr: out, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
    await until(() => fetch(`http://127.0.0.1:${port}/`).then((r) => r.status === 404, () => false), 30_000).catch(() => {
      throw new Error(`The local cloud never started:\n${readFileSync(log, 'utf8').slice(-3000)}`);
    });
  };
  const stop = async () => {
    running.kill();
    await running.exited;
  };
  const connect = (token: string) => new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
  return {
    url,
    temp,
    signIn,
    connect,
    start,
    stop,
    async end() {
      await stop();
      signIn.stop();
      rmSync(temp, { recursive: true, force: true });
    },
    /** `file` keeps the data, so opening it again is the app restarting, perhaps as a newer build. */
    device<C extends { id: string }>(user: string | null, { definition = app as unknown as Definition<C>, migrations = 'migrations', file = ':memory:', beatMs = 20_000 } = {}) {
      const token = user ? signIn.tokenFor(user) : 'nonsense';
      const db = drizzle(new Database(file, { create: true }));
      migrate(db, { migrationsFolder: join(import.meta.dir, migrations) });
      const refused: string[] = [];
      let socket: WebSocket | undefined;
      const client = syncClient({ definition, db, open: async () => (socket = connect(token)), onRefused: (ids) => refused.push(...ids), retryMs: 50, beatMs });
      return {
        ...client,
        refused,
        /** The network goes away without a goodbye. Bun doesn't even report it if the connection was still being made. */
        cut: () => (socket as unknown as { terminate: () => void } | undefined)?.terminate(),
        counts: () => Object.fromEntries(client.read(all).map((p) => [p.name, p.quantity])),
        stored: () => all(db).length,
      };
    },
  };
}
