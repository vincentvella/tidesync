// Shared by devices and the cloud, so a message handled on only one side doesn't compile.
import { and, asc, gt, sql } from 'drizzle-orm';
import { integer, sqliteTable, text, type BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';

import type { Definition } from './index.js';

/** Any of Drizzle's synchronous SQLite databases: expo-sqlite, bun:sqlite or a Durable Object's. What a write returns differs between them. */
export type SyncDb = BaseSQLiteDatabase<'sync', any>;

const id = z.string().min(1).max(100);
export const PUSH_LIMIT = 200;

export function messages<C extends { id: string }>({ change }: Definition<C>) {
  return {
    fromDevice: z.discriminatedUnion('type', [
      /** First on every connection: send me everything after `since`, then keep going. */
      z.object({ type: z.literal('hello'), protocol: z.int(), since: z.int().min(0) }),
      z.object({ type: z.literal('push'), changes: z.array(change).min(1).max(PUSH_LIMIT) }),
    ]),
    fromCloud: z.discriminatedUnion('type', [
      z.object({ type: z.literal('changes'), changes: z.array(z.object({ seq: z.int().positive(), change })) }),
      /** Caught up: the device can send what it has waiting. */
      z.object({ type: z.literal('ready') }),
      /** `apply` refused these. */
      z.object({ type: z.literal('refused'), ids: z.array(id) }),
    ]),
  };
}
/** A change in the place the cloud gave it. */
export type Logged<C> = { seq: number; change: C };
export type FromDevice<C> = { type: 'hello'; protocol: number; since: number } | { type: 'push'; changes: C[] };
export type FromCloud<C> = { type: 'changes'; changes: Logged<C>[] } | { type: 'ready' } | { type: 'refused'; ids: string[] };

/** Sent now and then to notice a connection that died without closing. The cloud answers without waking the account's object. */
export const PING = 'ping';
export const PONG = 'pong';

/** Why the cloud hung up for good. Any other close is worth another try. */
export const CLOSED = { outdated: 4001, malformed: 4002, signedOut: 4003 } as const;

/**
 * Cloud only: every change, in order. One that was replaced keeps its row, with null for the change, so sending it again is still recognised.
 * shortcut: those rows (about 100 bytes) stay for good; drop old ones if an account's database gets large.
 */
export const log = sqliteTable('_sync_log', {
  seq: integer().primaryKey({ autoIncrement: true }),
  id: text().notNull().unique(),
  change: text({ mode: 'json' }).$type<any>().notNull(),
  key: text(),
});
/** Devices only: made here and not yet confirmed by the cloud. */
export const pending = sqliteTable('_sync_pending', {
  order: integer().primaryKey({ autoIncrement: true }),
  id: text().notNull().unique(),
  change: text({ mode: 'json' }).$type<any>().notNull(),
});
/** Row SEEN is the last change in the tables here, and row BUILT the protocol whose `apply` made them. */
export const cursor = sqliteTable('_sync_cursor', { id: integer().primaryKey(), seq: integer().notNull() });

const [SEEN, BUILT] = [1, 2];

/** What the tables here were made from; null when nothing has been put in them, or not by this protocol, so they must be made again. */
export const seen = (db: SyncDb, protocol: number): number | null => {
  const rows = new Map(db.select().from(cursor).all().map((r) => [r.id, r.seq]));
  return rows.get(BUILT) === protocol ? (rows.get(SEEN) ?? 0) : null;
};
export function setSeen(db: SyncDb, protocol: number, seq: number) {
  for (const row of [{ id: SEEN, seq }, { id: BUILT, seq: protocol }]) db.insert(cursor).values(row).onConflictDoUpdate({ target: cursor.id, set: row }).run();
}

/** True when parsing dropped something, which means the sender is a newer build and what it said would be only partly understood. */
export function dropped(raw: unknown, parsed: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false;
  if (parsed === null || typeof parsed !== 'object') return true;
  return Object.entries(raw).some(([key, value]) => !(key in parsed) || dropped(value, (parsed as Record<string, unknown>)[key]));
}

export function createLog(db: SyncDb) {
  db.run(sql`create table if not exists _sync_log (seq integer primary key autoincrement not null, id text not null unique, change text not null, key text)`);
  // Made before 0.2, without the key. Changes already there are kept, not trimmed.
  if (!db.all<{ name: string }>(sql`pragma table_info(_sync_log)`).some((c) => c.name === 'key')) db.run(sql`alter table _sync_log add column key text`);
  db.run(sql`create index if not exists _sync_log_key on _sync_log (key)`);
  createCursor(db);
}
/** The changes after `since` that haven't been replaced. */
export const history = (db: SyncDb, since: number, limit: number): Logged<any>[] =>
  db.select({ seq: log.seq, change: log.change }).from(log).where(and(gt(log.seq, since), sql`${log.change} <> 'null'`)).orderBy(asc(log.seq)).limit(limit).all();
export function createQueue(db: SyncDb) {
  db.run(sql`create table if not exists _sync_pending ("order" integer primary key autoincrement not null, id text not null unique, change text not null)`);
  createCursor(db);
}
function createCursor(db: SyncDb) {
  db.run(sql`create table if not exists _sync_cursor (id integer primary key not null, seq integer not null)`);
}
