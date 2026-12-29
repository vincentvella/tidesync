// What an app defines once and shares between its devices and its cloud.
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { ZodType } from 'zod';

import type { SyncDb } from './core.js';

export type { SyncAccount, SyncConfig, SyncState } from './account.js';
export type { SyncDb } from './core.js';

export type Definition<C extends { id: string }> = {
  /** Raise it when `apply` would treat an old change differently. Older builds are asked to update, and every copy is rebuilt from history. */
  protocol: number;
  /** Every kind of change, usually a discriminated union. `id` is a UUID made on the device, so sending a change twice is harmless. */
  change: ZodType<C>;
  /** The app's synced tables. Signing out, or signing in as someone else, empties them on the device. */
  tables: SQLiteTable[];
  /**
   * Makes one change to the tables. Every device and the cloud run it in the same order, so it must depend only on its arguments:
   * no clock, no random values. Throwing refuses the change. Something another device may have deleted should be ignored, not thrown.
   */
  apply: (db: SyncDb, change: C) => void;
  /**
   * Keeps history short. When two changes give the same name here, the cloud drops the older one, so a new device never hears of it.
   * Only for changes that set something outright, like a position: applying the last alone must leave the same tables as applying them all.
   */
  replaces?: (change: C) => string | null;
};

export const defineSync = <C extends { id: string }>(definition: Definition<C>) => definition;
