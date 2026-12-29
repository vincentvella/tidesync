// The cloud: one small database per account, and a live connection from each of its devices.
import { DurableObject } from 'cloudflare:workers';
import { and, eq, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

import { CLOSED, createLog, dropped, history, log, messages, PING, PONG, seen, setSeen, type FromCloud, type Logged } from './core.js';
import type { Definition } from './index.js';

const PAGE = 500;
type Migrations = Parameters<typeof migrate>[1];

/** The base class for an app's Durable Object: `export class Account extends syncObject(definition, migrations) {}`. */
export function syncObject<C extends { id: string }>(definition: Definition<C>, migrations: Migrations): new (ctx: DurableObjectState, env: any) => DurableObject {
  const { fromDevice } = messages(definition);
  return class SyncObject extends DurableObject {
    /** @internal */ db = drizzle(this.ctx.storage);
    /** @internal The tables are gone, so nothing may use them until this object starts afresh. */ erased = false;

    constructor(ctx: DurableObjectState, env: any) {
      super(ctx, env);
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
      void ctx.blockConcurrencyWhile(async () => {
        await migrate(this.db, migrations);
        createLog(this.db);
        this.rebuild();
      });
    }

    /** @internal Makes the tables again from history when `apply` has changed. Undone if any change no longer applies. */
    rebuild() {
      if (seen(this.db, definition.protocol) !== null) return;
      this.db.transaction((tx) => {
        for (const table of definition.tables) tx.delete(table).run();
        for (let since = 0; ; ) {
          const page = history(tx, since, PAGE);
          for (const { change } of page) definition.apply(tx, definition.change.parse(change));
          if (page.length < PAGE) break;
          since = page.at(-1)!.seq;
        }
        setSeen(tx, definition.protocol, 0);
      });
    }

    override async fetch(req: Request): Promise<Response> {
      if (req.method === 'DELETE') {
        this.erased = true;
        for (const ws of this.ctx.getWebSockets()) ws.close(CLOSED.signedOut, 'This account was deleted');
        await this.ctx.storage.deleteAll();
        return new Response(null, { status: 204 });
      }
      if (this.erased) return signedOut();
      const { 0: device, 1: mine } = new WebSocketPair();
      this.ctx.acceptWebSocket(mine); // lets this object sleep while devices stay connected
      return new Response(null, { status: 101, webSocket: device });
    }

    override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
      if (this.erased) return;
      let message;
      try {
        const raw = JSON.parse(String(data));
        message = fromDevice.parse(raw);
        if (dropped(raw, message)) throw new Error('This cloud is older than the device');
      } catch {
        return ws.close(CLOSED.malformed, 'Malformed message');
      }
      switch (message.type) {
        case 'hello': {
          if (message.protocol > definition.protocol) return ws.close(CLOSED.malformed, 'This cloud is older than the device');
          if (message.protocol < definition.protocol) return ws.close(CLOSED.outdated, 'Update the app to keep syncing');
          for (let since = message.since; ; ) {
            const page = history(this.db, since, PAGE);
            if (page.length) this.tell(ws, { type: 'changes', changes: page });
            if (page.length < PAGE) break;
            since = page.at(-1)!.seq;
          }
          ws.serializeAttachment({ ready: true }); // from here on it hears about everything
          return this.tell(ws, { type: 'ready' });
        }
        case 'push': {
          if (!ws.deserializeAttachment()?.ready) return ws.close(CLOSED.malformed, 'Say hello first');
          const { fresh, again, refused } = this.record(message.changes);
          if (again.length) this.tell(ws, { type: 'changes', changes: again });
          if (refused.length) this.tell(ws, { type: 'refused', ids: refused });
          if (fresh.length) for (const other of this.ctx.getWebSockets()) if (other.deserializeAttachment()?.ready) this.tell(other, { type: 'changes', changes: fresh });
          return;
        }
        default:
          return message satisfies never;
      }
    }

    /** @internal Saves the changes not seen before. */
    record(changes: C[]) {
      const fresh: Logged<C>[] = [];
      const again: Logged<C>[] = []; // told again, so the device knows they arrived
      const refused: string[] = [];
      for (const change of changes) {
        const known = this.db.select().from(log).where(eq(log.id, change.id)).get();
        if (known) {
          again.push({ seq: known.seq, change: known.change ?? change }); // null: replaced since
          continue;
        }
        try {
          this.db.transaction((tx) => {
            definition.apply(tx, change);
            const key = definition.replaces?.(change) ?? null;
            const { seq } = tx.insert(log).values({ id: change.id, change, key }).returning({ seq: log.seq }).get();
            if (key !== null) tx.update(log).set({ change: sql`'null'`, key: null }).where(and(eq(log.key, key), lt(log.seq, seq))).run();
            fresh.push({ seq, change });
          });
        } catch (e) {
          console.warn('Refused a change', e);
          refused.push(change.id);
        }
      }
      return { fresh, again, refused };
    }

    /** @internal */
    tell(ws: WebSocket, message: FromCloud<C>) {
      try {
        ws.send(JSON.stringify(message));
      } catch {
        // it just went away; it asks for what it missed when it is back
      }
    }

    override webSocketClose(ws: WebSocket) {
      ws.close();
    }
  };
}

/** Whose token this is, asked of the sign-in service; null when it isn't valid. */
async function whoIs(token: string, issuer: string): Promise<string | null> {
  if (!token) return null;
  const res = await fetch(`${issuer}/oauth/userinfo`, { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`The sign-in service answered ${res.status}`);
  const { sub } = await res.json<{ sub?: unknown }>();
  return typeof sub === 'string' && sub ? sub : null;
}

type Options = {
  /** The sign-in service, e.g. https://clerk.example.com. Its users own the data, so never point a deployment at another one. */
  issuer: string;
  /** The app's Durable Object binding. */
  accounts: { getByName: (user: string) => { fetch: (req: Request) => Promise<Response> } };
  /** Lets people delete their account: removes this person from the sign-in service, or throws. Their data here goes too. See `deleteClerkUser`. */
  deleteUser?: (user: string) => Promise<void>;
};

/** For `deleteUser`. The secret key belongs in a Worker secret, never in an app. */
export async function deleteClerkUser(user: string, secretKey: string, api = 'https://api.clerk.com'): Promise<void> {
  const res = await fetch(`${api}/v1/users/${encodeURIComponent(user)}`, { method: 'DELETE', headers: { authorization: `Bearer ${secretKey}` } });
  if (!res.ok && res.status !== 404) throw new Error(`Clerk answered ${res.status}`);
}

/** The person first: if that fails nothing is lost, and once it's done no device of theirs can put data back. */
async function deleteAccount(req: Request, user: string, { accounts, deleteUser }: Options): Promise<Response> {
  if (!deleteUser) return new Response('Deleting accounts is not set up', { status: 501 });
  try {
    await deleteUser(user);
  } catch (e) {
    console.error('Could not delete a person from the sign-in service', e);
    return new Response('Try again', { status: 502 });
  }
  for (let tries = 1; ; tries++) {
    try {
      return await accounts.getByName(user).fetch(new Request(req.url, { method: 'DELETE' }));
    } catch (e) {
      if (tries < 3) continue;
      console.error(`The person ${user} is deleted but their data is not. Erase it by hand.`, e);
      return new Response('The data could not be erased', { status: 500 });
    }
  }
}

/** A refused upgrade reaches the app as a plain failure, so accept it and say why. */
function signedOut(): Response {
  const { 0: device, 1: mine } = new WebSocketPair();
  mine.accept();
  mine.close(CLOSED.signedOut, 'Sign in again');
  return new Response(null, { status: 101, webSocket: device });
}

/** Checks who is asking and connects them to their own account. Call it from a Worker's fetch, on whichever path the devices use. */
export async function syncRequest(req: Request, options: Options): Promise<Response> {
  const token = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  if (req.method === 'DELETE') {
    const user = await whoIs(token, options.issuer);
    return user ? deleteAccount(req, user, options) : new Response('Sign in again', { status: 401 });
  }
  if (req.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
  const user = await whoIs(token, options.issuer);
  return user ? options.accounts.getByName(user).fetch(req) : signedOut();
}
