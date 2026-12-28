// The cloud: one small database per account, and a live connection from each of its devices.
import { DurableObject } from 'cloudflare:workers';
import { asc, eq, gt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

import { CLOSED, createLog, dropped, log, messages, PING, PONG, seen, setSeen, type FromCloud, type Logged } from './core.js';
import type { Definition } from './index.js';

const PAGE = 500;
type Migrations = Parameters<typeof migrate>[1];

/** The base class for an app's Durable Object: `export class Account extends syncObject(definition, migrations) {}`. */
export function syncObject<C extends { id: string }>(definition: Definition<C>, migrations: Migrations): new (ctx: DurableObjectState, env: any) => DurableObject {
  const { fromDevice } = messages(definition);
  return class SyncObject extends DurableObject {
    /** @internal */ db = drizzle(this.ctx.storage);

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
          const page = tx.select().from(log).where(gt(log.seq, since)).orderBy(asc(log.seq)).limit(PAGE).all();
          for (const { change } of page) definition.apply(tx, definition.change.parse(change));
          if (page.length < PAGE) break;
          since = page.at(-1)!.seq;
        }
        setSeen(tx, definition.protocol, 0);
      });
    }

    override async fetch(_req: Request): Promise<Response> {
      const { 0: device, 1: mine } = new WebSocketPair();
      this.ctx.acceptWebSocket(mine); // lets this object sleep while devices stay connected
      return new Response(null, { status: 101, webSocket: device });
    }

    override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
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
            const page = this.db.select({ seq: log.seq, change: log.change }).from(log).where(gt(log.seq, since)).orderBy(asc(log.seq)).limit(PAGE).all();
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
          again.push({ seq: known.seq, change: known.change });
          continue;
        }
        try {
          this.db.transaction((tx) => {
            definition.apply(tx, change);
            const { seq } = tx.insert(log).values({ id: change.id, change }).returning({ seq: log.seq }).get();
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
};

/** Checks who is asking and connects them to their own account. Call it from a Worker's fetch, on whichever path the devices use. */
export async function syncRequest(req: Request, { issuer, accounts }: Options): Promise<Response> {
  if (req.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
  const user = await whoIs(req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '', issuer);
  if (user) return accounts.getByName(user).fetch(req);
  // A refused upgrade reaches the app as a plain failure, so accept it and say why.
  const { 0: device, 1: mine } = new WebSocketPair();
  mine.accept();
  mine.close(CLOSED.signedOut, 'Sign in again');
  return new Response(null, { status: 101, webSocket: device });
}
