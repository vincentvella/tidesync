// The same app a few months later: parts have notes, and can be renamed.
import { eq } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';

import { defineSync } from '../src/index.js';
import { app } from './app.js';

export const parts = sqliteTable('parts', { id: text().primaryKey(), name: text().notNull().unique(), quantity: integer().notNull(), note: text() });

const add = z.object({ id: z.uuid(), type: z.literal('add'), partId: z.uuid(), name: z.string().min(1), quantity: z.int().min(0), note: z.string().optional() });
const change = z.discriminatedUnion('type', [
  add,
  z.object({ id: z.uuid(), type: z.literal('adjust'), partId: z.uuid(), by: z.int() }),
  z.object({ id: z.uuid(), type: z.literal('remove'), partId: z.uuid() }),
  z.object({ id: z.uuid(), type: z.literal('rename'), partId: z.uuid(), name: z.string().min(1) }),
]);
export type Change2 = z.infer<typeof change>;

export const app2 = defineSync<Change2>({
  protocol: 1,
  change,
  tables: [parts],
  apply(db, c) {
    if (c.type === 'add') return void db.insert(parts).values({ id: c.partId, name: c.name, quantity: c.quantity, note: c.note }).run();
    if (c.type === 'rename') return void db.update(parts).set({ name: c.name }).where(eq(parts.id, c.partId)).run();
    app.apply(db, c);
  },
});

/** Later still, names are kept in capitals. That changes what old changes do, so the protocol goes up. */
export const app3 = defineSync<Change2>({ ...app2, protocol: 2, apply: (db, c) => app2.apply(db, 'name' in c ? { ...c, name: c.name.toUpperCase() } : c) });
