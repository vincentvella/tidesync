// The cloud: one small database per account, and a live connection from each of its devices.
import { DurableObject } from 'cloudflare:workers';
import { and, eq, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';

import { CLOSED, createLog, dropped, history, log, messages, PING, PONG, seen, setSeen, type FromCloud, type Logged } from './core.js';
import type { Definition } from './index.js';

const PAGE = 500;
/** From the Worker to an account: which device login is asking. */
const LOGIN = 'tidesync-login';
/** Which device logins to end: `this` one, or the `others`. */
const END = 'tidesync-end';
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
        this.db.run(sql`create table if not exists _sync_logins (id text primary key not null, made integer not null)`);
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
      const login = req.headers.get(LOGIN);
      if (req.method === 'POST') {
        if (this.erased) return new Response('Try again', { status: 503 });
        this.db.run(sql`insert into _sync_logins (id, made) values (${login}, ${Date.now()})`);
        return new Response(null, { status: 204 });
      }
      // Logins go with the account, so one from before it was deleted is refused.
      const known = login === null || (!this.erased && this.db.all(sql`select 1 from _sync_logins where id = ${login}`).length > 0);
      if (req.method === 'GET' && !req.headers.has('upgrade')) return new Response(null, { status: known ? 204 : 401 });
      if (req.method === 'PATCH') {
        if (!known) return new Response(null, { status: 401 });
        if (!this.erased) this.endLogins(login, req.headers.get(END) === 'others');
        return new Response(null, { status: 204 });
      }
      if (!known) return signedOut();
      if (req.method === 'DELETE') {
        this.erased = true;
        for (const ws of this.ctx.getWebSockets()) ws.close(CLOSED.signedOut, 'This account was deleted');
        await this.ctx.storage.deleteAll();
        return new Response(null, { status: 204 });
      }
      if (this.erased) return signedOut();
      const { 0: device, 1: mine } = new WebSocketPair();
      this.ctx.acceptWebSocket(mine); // lets this object sleep while devices stay connected
      mine.serializeAttachment({ login });
      return new Response(null, { status: 101, webSocket: device });
    }

    /** @internal Ends this login, or every other one, and disconnects the devices that used them. */
    endLogins(login: string | null, others: boolean) {
      const gone = new Set(this.db.all<{ id: string }>(sql`select id from _sync_logins`).map(({ id }) => id).filter((id) => (id === login) !== others));
      for (const id of gone) this.db.run(sql`delete from _sync_logins where id = ${id}`);
      for (const ws of this.ctx.getWebSockets()) if (gone.has(ws.deserializeAttachment()?.login)) ws.close(CLOSED.signedOut, 'Signed out');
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
          ws.serializeAttachment({ ...ws.deserializeAttachment(), ready: true }); // from here on it hears about everything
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

const base64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const unbase64url = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

const claims = z.object({ iss: z.string(), sub: z.string().min(1), sid: z.string().min(1), exp: z.number(), nbf: z.number().optional(), sts: z.string().optional() });
/** Whose Clerk session token this is; null when it isn't valid. Only session tokens have `sid`, so an OAuth token can't pass for one. */
async function whoseSession(token: string, issuer: string): Promise<string | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, claimed;
  try {
    const read = (part: string) => JSON.parse(new TextDecoder().decode(unbase64url(part)));
    header = z.object({ alg: z.literal('RS256'), kid: z.string() }).parse(read(parts[0]!));
    claimed = claims.parse(read(parts[1]!));
    unbase64url(parts[2]!);
  } catch {
    return null;
  }
  const now = Date.now() / 1000;
  const slack = 10; // seconds the two clocks may differ
  if (claimed.iss !== issuer || claimed.exp < now - slack || (claimed.nbf ?? 0) > now + slack || claimed.sts === 'pending') return null;
  const res = await fetch(`${issuer}/.well-known/jwks.json`);
  if (!res.ok) throw new Error(`The sign-in service answered ${res.status}`);
  const { keys } = await res.json<{ keys: (JsonWebKey & { kid?: string })[] }>();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify']);
  const genuine = await crypto.subtle.verify(algorithm.name, key, unbase64url(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  return genuine ? claimed.sub : null;
}

// A device login is `tide.<user>.<id>.<signature>`. The signature is checked first, so a made-up login never creates an account's database.
const loginKey = (secret: string) => crypto.subtle.importKey('raw', new TextEncoder().encode(`tidesync device login ${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const signed = (user: string, id: string) => new TextEncoder().encode(JSON.stringify([user, id]));
async function deviceLogin(token: string, secret: string): Promise<{ user: string; id: string } | null> {
  const [, name, id, signature, ...more] = token.split('.');
  if (!name || !id || !signature || more.length) return null;
  try {
    const user = new TextDecoder().decode(unbase64url(name));
    return (await crypto.subtle.verify('HMAC', await loginKey(secret), unbase64url(signature), signed(user, id))) ? { user, id } : null;
  } catch {
    return null;
  }
}

/** Swaps a Clerk session token, which lasts a minute, for a login that lasts until it's signed out or the account is deleted. */
async function giveLogin(token: string, { issuer, accounts, loginSecret }: Options): Promise<Response> {
  if (!loginSecret) return new Response('Device logins are not set up', { status: 501 });
  const user = await whoseSession(token, issuer);
  if (!user) return new Response('Sign in again', { status: 401 });
  const id = crypto.randomUUID();
  const saved = await accounts.getByName(user).fetch(new Request('https://account/', { method: 'POST', headers: { [LOGIN]: id } }));
  if (!saved.ok) return saved;
  const signature = await crypto.subtle.sign('HMAC', await loginKey(loginSecret), signed(user, id));
  const login = `tide.${base64url(new TextEncoder().encode(user).buffer as ArrayBuffer)}.${id}.${base64url(signature)}`;
  return Response.json({ user, login });
}

type Options = {
  /** The sign-in service, e.g. https://clerk.example.com. Its users own the data, so never point a deployment at another one. */
  issuer: string;
  /** The app's Durable Object binding. */
  accounts: { getByName: (user: string) => { fetch: (req: Request) => Promise<Response> } };
  /** Lets people delete their account: removes this person from the sign-in service, or throws. Their data here goes too. See `deleteClerkUser`. */
  deleteUser?: (user: string) => Promise<void>;
  /** Lets a signed-in device show whose account it is: this person's email address, or null. See `clerkEmail`. */
  emailOf?: (user: string) => Promise<string | null>;
  /** For `signInWith`: any long random Worker secret. Changing it signs everyone out. */
  loginSecret?: string;
};

/** For `deleteUser`. The secret key belongs in a Worker secret, never in an app. */
export async function deleteClerkUser(user: string, secretKey: string, api = 'https://api.clerk.com'): Promise<void> {
  const res = await fetch(`${api}/v1/users/${encodeURIComponent(user)}`, { method: 'DELETE', headers: { authorization: `Bearer ${secretKey}` } });
  if (!res.ok && res.status !== 404) throw new Error(`Clerk answered ${res.status}`);
}

const clerkUser = z.object({ primary_email_address_id: z.string().nullish(), email_addresses: z.array(z.object({ id: z.string(), email_address: z.string() })) });
/** For `emailOf`. The secret key belongs in a Worker secret, never in an app. */
export async function clerkEmail(user: string, secretKey: string, api = 'https://api.clerk.com'): Promise<string | null> {
  const res = await fetch(`${api}/v1/users/${encodeURIComponent(user)}`, { headers: { authorization: `Bearer ${secretKey}` } });
  if (!res.ok) throw new Error(`Clerk answered ${res.status}`);
  const { primary_email_address_id: primary, email_addresses: all } = clerkUser.parse(await res.json());
  return all.find((e) => e.id === primary)?.email_address ?? null;
}

async function tellEmail(user: string, emailOf: (user: string) => Promise<string | null>): Promise<Response> {
  try {
    return Response.json({ email: await emailOf(user) }, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    console.error('Could not look up an email address', e);
    return new Response('Try again', { status: 502 });
  }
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
  if (req.method === 'POST') return giveLogin(token, options);
  const deleting = req.method === 'DELETE';
  // Not DELETE: a cloud from before 0.5.0 would take that as deleting the account. It refuses this.
  const ending = req.method === 'PATCH';
  const connecting = !deleting && !ending && req.headers.get('upgrade') === 'websocket';
  if (!deleting && !ending && !connecting && !(req.method === 'GET' && token && options.emailOf)) return new Response('Expected a WebSocket', { status: 426 });

  const headers = new Headers(req.headers);
  headers.delete(LOGIN); // only this Worker may say it
  let user: string | null;
  if (token.startsWith('tide.')) {
    const login = options.loginSecret ? await deviceLogin(token, options.loginSecret) : null;
    user = login?.user ?? null;
    if (login) headers.set(LOGIN, login.id);
  } else user = await whoIs(token, options.issuer);

  if (ending && user) return options.accounts.getByName(user).fetch(new Request('https://account/', { method: 'PATCH', headers }));
  if (connecting) return user ? options.accounts.getByName(user).fetch(new Request(req, { headers })) : signedOut();
  const login = headers.get(LOGIN);
  if (user && login && !(await options.accounts.getByName(user).fetch(new Request('https://account/', { headers: { [LOGIN]: login } }))).ok) user = null;
  if (!user) return new Response('Sign in again', { status: 401 });
  return deleting ? deleteAccount(req, user, options) : tellEmail(user, options.emailOf!);
}
