#!/usr/bin/env node
// Turns drizzle-kit's migrations into one TypeScript module, because neither Metro nor Wrangler loads .sql files as they are.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [folder, out] = process.argv.slice(2);
if (!folder || !out) {
  console.error('Usage: tidesync-migrations <drizzle folder> <output.ts>');
  process.exit(1);
}
const journal = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8')) as { entries: { idx: number; tag: string }[] };
const migrations = Object.fromEntries(journal.entries.map(({ idx, tag }) => [`m${String(idx).padStart(4, '0')}`, readFileSync(join(folder, `${tag}.sql`), 'utf8')]));
writeFileSync(out, `// Made by tidesync-migrations. Don't edit.\nexport default ${JSON.stringify({ journal, migrations }, null, 2)};\n`);
