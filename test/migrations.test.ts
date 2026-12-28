import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = (...args: string[]) => Bun.spawnSync(['node', '--experimental-strip-types', join(import.meta.dir, '../src/migrations.ts'), ...args]);

test('the migrations command writes a module with every migration, and explains itself', async () => {
  const out = join(tmpdir(), `tidesync-${crypto.randomUUID()}.ts`);
  expect(run(join(import.meta.dir, 'migrations2'), out).exitCode).toBe(0);
  const { default: made } = await import(out);
  rmSync(out);
  expect(made.journal.entries).toHaveLength(2);
  expect(Object.keys(made.migrations)).toEqual(['m0000', 'm0001']);
  expect(made.migrations.m0001).toContain('note');
  const wrong = run();
  expect(wrong.exitCode).toBe(1);
  expect(wrong.stderr.toString()).toContain('Usage');
});
