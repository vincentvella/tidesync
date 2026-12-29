// A device's side of live sync. It works on its own database first and talks to the cloud when it can.
import { asc, inArray } from 'drizzle-orm';

import { CLOSED, createQueue, cursor, dropped, messages, pending, PING, PONG, PUSH_LIMIT, seen, setSeen, type FromCloud, type FromDevice, type SyncDb } from './core.js';
import type { Definition } from './index.js';
import { SignedOut } from './sign-in.js';

export type SyncStatus = 'offline' | 'connecting' | 'live' | 'outdated' | 'signed-out' | 'failed';
const GAVE_UP: Partial<Record<number, SyncStatus>> = { [CLOSED.outdated]: 'outdated', [CLOSED.signedOut]: 'signed-out', [CLOSED.malformed]: 'failed' };

type Options<C extends { id: string }> = {
  definition: Definition<C>;
  db: SyncDb;
  /** Opens a connection that says who this is. Throws SignedOut when that's over, anything else when offline. */
  open: () => Promise<WebSocket>;
  onUpdate?: () => void;
  /** The cloud wouldn't take these changes, so they were undone here too. */
  onRefused?: (ids: string[]) => void;
  /** Before the first new try, then twice as long each time up to 30 s. */
  retryMs?: number;
  /** How often to check that a quiet connection still works. */
  beatMs?: number;
};

/** Thrown to undo a transaction that was only for looking. */
const UNDO = Symbol('undo');

export function syncClient<C extends { id: string }>({ definition, db, open, onUpdate = () => {}, onRefused = () => {}, retryMs = 1000, beatMs = 20_000 }: Options<C>) {
  createQueue(db);
  const { fromCloud } = messages(definition);
  let status: SyncStatus = 'offline';
  let socket: WebSocket | null = null;
  let running = false;
  let failures = 0;
  let connecting = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;

  const set = (next: SyncStatus) => {
    status = next;
    onUpdate();
  };
  const send = (message: FromDevice<C>) => socket?.send(JSON.stringify(message));
  const push = (changes: C[]) => {
    for (let i = 0; i < changes.length; i += PUSH_LIMIT) send({ type: 'push', changes: changes.slice(i, i + PUSH_LIMIT) });
  };
  const since = () => seen(db, definition.protocol) ?? 0;
  const clear = (tx: SyncDb) => {
    for (const table of [...definition.tables, cursor]) tx.delete(table).run();
  };
  /** Before the first thing the cloud says: what an older `apply` made is made again. Until then it stays, to be read offline. */
  const renew = (tx: SyncDb) => {
    if (seen(tx, definition.protocol) !== null) return;
    clear(tx);
    setSeen(tx, definition.protocol, 0);
  };
  const waiting = (): C[] => db.select().from(pending).orderBy(asc(pending.order)).all().map((p) => p.change);

  const settle = (tx: SyncDb, ids: string[]) => tx.delete(pending).where(inArray(pending.id, ids)).run();

  /** Runs `look` as if this device's own unconfirmed changes had been made, then undoes them. */
  function ahead<T>(look: (tx: SyncDb) => T): T {
    const changes = waiting();
    let result!: T;
    try {
      db.transaction((tx) => {
        for (const change of changes) {
          try {
            tx.transaction((one) => definition.apply(one, change));
          } catch {
            // no longer possible after what another device did; the cloud will refuse it too
          }
        }
        result = look(tx);
        throw UNDO;
      });
    } catch (e) {
      if (e !== UNDO) throw e;
    }
    return result;
  }

  function receive(message: FromCloud<C>) {
    switch (message.type) {
      case 'changes':
        db.transaction((tx) => {
          renew(tx);
          let last = since();
          for (const { seq, change } of message.changes) {
            if (seq <= last) continue; // sent again because we pushed it again
            definition.apply(tx, change);
            last = seq;
          }
          setSeen(tx, definition.protocol, last);
          settle(tx, message.changes.map((c) => c.change.id));
        });
        return onUpdate();
      case 'refused':
        settle(db, message.ids);
        onRefused(message.ids);
        return onUpdate();
      case 'ready': {
        db.transaction(renew);
        failures = 0;
        set('live');
        return push(waiting());
      }
      default:
        return message satisfies never;
    }
  }

  async function connect() {
    if (!running) return;
    connecting = true;
    const mine = ++attempt;
    if (!failures) set('connecting'); // later tries stay "offline", so the screen doesn't flicker
    let ws: WebSocket;
    try {
      ws = await open();
    } catch (e) {
      if (mine !== attempt) return; // stopped meanwhile
      connecting = false;
      return e instanceof SignedOut ? end('signed-out') : retry();
    }
    if (mine !== attempt) return ws.close();
    connecting = false;
    socket = ws;
    const hello = () => {
      if (socket === ws) send({ type: 'hello', protocol: definition.protocol, since: since() });
    };
    let heard = true;
    if (beat) clearInterval(beat);
    beat = setInterval(() => {
      if (!heard) return reconnect();
      heard = false;
      if (ws.readyState === 1) ws.send(PING);
    }, beatMs);
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return;
      heard = true;
      if (data === PONG) return;
      try {
        const raw = JSON.parse(String(data));
        const { success, data: message } = fromCloud.safeParse(raw);
        // Taking only the part this build understands would leave a hole that updating the app couldn't fill.
        if (!success || dropped(raw, message)) return end('outdated');
        receive(message as FromCloud<C>);
      } catch (e) {
        console.warn('Sync stopped on a message it could not use', e);
        end('failed'); // trying again at once would only get the same message
      }
    };
    ws.onclose = ({ code }) => {
      if (socket !== ws) return;
      socket = null;
      const final = GAVE_UP[code ?? 0];
      if (final) end(final);
      else retry();
    };
    ws.onerror = () => {}; // a close follows
    if (ws.readyState === 1) hello();
    else ws.onopen = hello;
  }

  function drop() {
    attempt++;
    connecting = false;
    if (timer) clearTimeout(timer);
    if (beat) clearInterval(beat);
    const ws = socket;
    socket = null;
    ws?.close();
  }

  /** Try again now: the connection looks dead, or the device just woke up. */
  function reconnect() {
    if (!running || connecting) return; // already asking for one
    drop();
    void connect();
  }

  function retry() {
    if (!running) return;
    if (beat) clearInterval(beat);
    set('offline');
    timer = setTimeout(connect, Math.min(30_000, retryMs * 2 ** failures++));
  }

  function end(as: SyncStatus) {
    running = false;
    drop();
    set(as);
  }

  return {
    status: () => status,
    /** Reads the tables with this device's own unconfirmed changes included. Only for reading: whatever it writes is undone. */
    read: <T>(query: (db: SyncDb) => T): T => (waiting().length ? ahead(query) : query(db)),
    waiting: () => waiting().length,
    /** Kept here first, so they survive being offline or closed. All of them or, if one isn't valid, none. */
    change(...inputs: C[]) {
      const known = new Set(waiting().map((w) => w.id)); // the same change again, after a crash
      const changes = inputs.map((input) => definition.change.parse(input)).filter((c) => !known.has(c.id));
      if (!changes.length) return;
      ahead((tx) => changes.forEach((c) => definition.apply(tx, c))); // throws here, where the person can be told, rather than later
      db.transaction((tx) => changes.forEach((change) => tx.insert(pending).values({ id: change.id, change }).run()));
      if (status === 'live') push(changes);
      onUpdate();
    },
    /** Empties this device, unsent changes included. */
    forget: () =>
      db.transaction((tx) => {
        clear(tx);
        tx.delete(pending).run();
      }),
    start() {
      if (running) return;
      running = true;
      failures = 0;
      void connect();
    },
    reconnect,
    stop: () => end('offline'),
  };
}
