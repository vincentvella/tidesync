// A small app to test with: parts and how many there are.
import { eq, sql } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';

import { defineSync } from '../src/index.js';

export const parts = sqliteTable('parts', { id: text().primaryKey(), name: text().notNull().unique(), quantity: integer().notNull() });

const change = z.discriminatedUnion('type', [
  z.object({ id: z.uuid(), type: z.literal('add'), partId: z.uuid(), name: z.string().min(1), quantity: z.int().min(0) }),
  z.object({ id: z.uuid(), type: z.literal('adjust'), partId: z.uuid(), by: z.int() }),
  z.object({ id: z.uuid(), type: z.literal('remove'), partId: z.uuid() }),
  z.object({ id: z.uuid(), type: z.literal('count'), partId: z.uuid(), quantity: z.int().min(0) }),
]);
export type Change = z.infer<typeof change>;

export const app = defineSync<Change>({
  protocol: 1,
  change,
  tables: [parts],
  replaces: (c) => (c.type === 'count' ? `count ${c.partId}` : null),
  apply(db, c) {
    switch (c.type) {
      case 'add':
        return void db.insert(parts).values({ id: c.partId, name: c.name, quantity: c.quantity }).run();
      case 'adjust':
        return void db.update(parts).set({ quantity: sql`max(0, ${parts.quantity} + ${c.by})` }).where(eq(parts.id, c.partId)).run();
      case 'remove':
        return void db.delete(parts).where(eq(parts.id, c.partId)).run();
      case 'count':
        return void db.update(parts).set({ quantity: c.quantity }).where(eq(parts.id, c.partId)).run();
      default:
        return c satisfies never;
    }
  },
});
