// Shared by devices and the cloud, so a message handled on only one side doesn't compile.
import { sql } from 'drizzle-orm';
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

/** Cloud only: every change, in order. shortcut: grows for good; fold old ones into a snapshot once a log is slow to replay. */
export const log = sqliteTable('_sync_log', {
  seq: integer().primaryKey({ autoIncrement: true }),
  id: text().notNull().unique(),
  change: text({ mode: 'json' }).$type<any>().notNull(),
});
/** Devices only: made here and not yet confirmed by the cloud. */
export const pending = sqliteTable('_sync_pending', {
  order: integer().primaryKey({ autoIncrement: true }),
  id: text().notNull().unique(),
  change: text({ mode: 'json' }).$type<any>().notNull(),
});
/** Devices only: one row, the last change taken from the cloud. */
export const cursor = sqliteTable('_sync_cursor', { id: integer().primaryKey(), seq: integer().notNull() });

export function createLog(db: SyncDb) {
  db.run(sql`create table if not exists _sync_log (seq integer primary key autoincrement not null, id text not null unique, change text not null)`);
}
export function createQueue(db: SyncDb) {
  db.run(sql`create table if not exists _sync_pending ("order" integer primary key autoincrement not null, id text not null unique, change text not null)`);
  db.run(sql`create table if not exists _sync_cursor (id integer primary key not null, seq integer not null)`);
}
