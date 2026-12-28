// Old and new builds of an app, and of its cloud, against the same data.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { join } from 'node:path';
import { asc } from 'drizzle-orm';

import type { SyncDb } from '../src/core.js';
import type { Change } from './app.js';
import { app2, app3, parts, type Change2 } from './app2.js';
import { localCloud, until, uuid } from './cloud.js';

const cloud = localCloud();
setDefaultTimeout(60_000);
beforeAll(() => cloud.start());
afterAll(cloud.end);

const old = (user: string, file?: string) => cloud.device<Change>(user, { file });
const newer = (user: string, file?: string, definition = app2) => cloud.device<Change2>(user, { definition, migrations: 'migrations2', file });
const rows = (db: SyncDb) => db.select({ name: parts.name, quantity: parts.quantity, note: parts.note }).from(parts).orderBy(asc(parts.name)).all();
const add = (name: string, quantity: number) => ({ id: uuid(), type: 'add' as const, partId: uuid(), name, quantity });

test('a new build waits for the cloud to be updated, without losing what an old cloud would drop', async () => {
  const file = join(cloud.temp, 'early.db');
  let phone = newer('ivy', file);
  phone.change({ ...add('Fan', 1), note: 'noisy' });
  phone.start();
  await until(() => phone.status() === 'failed');
  expect(phone.waiting()).toBe(1);
  phone.stop();
  await cloud.stop();
  await cloud.start('worker2');
  phone = newer('ivy', file);
  phone.start();
  await until(() => phone.waiting() === 0);
  const other = newer('ivy');
  other.start();
  await until(() => other.status() === 'live');
  expect(other.read(rows)).toEqual([{ name: 'Fan', quantity: 1, note: 'noisy' }]);
  phone.stop();
  other.stop();
});

test('an old build stops at what it cannot read, and misses nothing once updated', async () => {
  const file = join(cloud.temp, 'late.db');
  let late = old('jon', file);
  const [led, relay] = [add('LED', 5), { ...add('Relay', 1), note: '12 V' }];
  late.change(led);
  late.start();
  await until(() => late.waiting() === 0 && late.status() === 'live');
  const updated = newer('jon');
  updated.start();
  await until(() => updated.status() === 'live');
  updated.change({ id: uuid(), type: 'adjust', partId: led.partId, by: 1 });
  await until(() => late.counts().LED === 6); // still in step while nothing new is used
  updated.change(relay);
  await until(() => late.status() === 'outdated');
  updated.change({ id: uuid(), type: 'rename', partId: led.partId, name: 'Red LED' });
  late.change({ id: uuid(), type: 'adjust', partId: led.partId, by: 10 });
  late.stop();

  late = newer('jon', file) as unknown as typeof late;
  late.start();
  await until(() => late.status() === 'live' && late.waiting() === 0);
  await until(() => updated.read(rows)[0]?.quantity === 16);
  const expected = [
    { name: 'Red LED', quantity: 16, note: null },
    { name: 'Relay', quantity: 1, note: '12 V' },
  ];
  expect(updated.read(rows)).toEqual(expected);
  expect(late.read(rows)).toEqual(expected);
  late.stop();
  updated.stop();
});

test('raising the protocol rebuilds every device and the cloud from history', async () => {
  const file = join(cloud.temp, 'rebuilt.db');
  let phone = newer('kay', file);
  phone.change(add('Fan', 1));
  phone.start();
  await until(() => phone.status() === 'live' && phone.waiting() === 0);
  phone.stop();
  await cloud.stop();
  await cloud.start('worker3');
  const behind = newer('kay');
  behind.start();
  await until(() => behind.status() === 'outdated');

  phone = newer('kay', file, app3);
  expect(phone.read(rows)).toEqual([{ name: 'Fan', quantity: 1, note: null }]); // offline, it still shows what it had
  const fresh = newer('kay', undefined, app3);
  const clash = add('fan', 7);
  fresh.change(clash);
  phone.start();
  fresh.start();
  await until(() => [phone, fresh].every((d) => d.status() === 'live' && d.waiting() === 0));
  expect(fresh.refused).toEqual([clash.id]); // the cloud's own copy says FAN too
  expect(phone.read(rows)).toEqual([{ name: 'FAN', quantity: 1, note: null }]);
  expect(fresh.read(rows)).toEqual(phone.read(rows));
  phone.stop();
  fresh.stop();
});
