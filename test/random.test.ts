// Random edits, disconnects and restarts on three devices at once. Whatever happens, they must end up the same and count everything once.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { join } from 'node:path';

import { app, type Change } from './app.js';
import { all, localCloud, until, uuid } from './cloud.js';

const cloud = localCloud();
setDefaultTimeout(60_000);
beforeAll(() => cloud.start());
afterAll(cloud.end);

/** The same seed gives the same choices, so a failure can be run again with SEED=<n>. */
function random(seed: number) {
  return (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const first = Number(process.env.SEED ?? Math.floor(Math.random() * 1e9));
const seeds = process.env.SEED ? [first] : Array.from({ length: 12 }, (_, i) => first + i);
test.concurrent.each(seeds)('seed %i', async (seed) => {
  const pick = random(seed);
  const user = `random-${seed}`;
  const open = (i: number) => cloud.device<Change>(user, { definition: app, beatMs: 1000, file: join(cloud.temp, `${seed}-${i}.db`) });
  const devices = [0, 1, 2].map(open);
  const total = new Map<string, number>(); // what every part should come to
  const removed = new Set<string>();
  let names = 0;
  for (let step = 0; step < 250; step++) {
    const i = pick(3);
    const d = devices[i]!;
    const everything = d.read(all);
    const seen = everything.filter((p) => !p.name.startsWith('set'));
    const sets = everything.filter((p) => p.name.startsWith('set'));
    const part = seen[pick(seen.length || 1)];
    const what = pick(26);
    if (what < 3 || !part) {
      const partId = uuid();
      total.set(partId, 1_000_000); // far from zero, where taking away stops
      d.change({ id: uuid(), type: 'add', partId, name: `part ${names++}`, quantity: 1_000_000 });
    } else if (what < 13) {
      const by = pick(41) - 20;
      total.set(part.id, total.get(part.id)! + by);
      d.change({ id: uuid(), type: 'adjust', partId: part.id, by });
    } else if (what === 13) {
      removed.add(part.id);
      d.change({ id: uuid(), type: 'remove', partId: part.id });
    } else if (what >= 20) {
      // Set outright, so the cloud forgets all but the last. Which one is last depends on timing; that everyone agrees doesn't.
      const set = sets[pick(3)];
      if (set) d.change({ id: uuid(), type: 'count', partId: set.id, quantity: pick(1000) });
      else d.change({ id: uuid(), type: 'add', partId: uuid(), name: `set ${names++}`, quantity: 0 });
    } else if (what === 14) d.stop();
    else if (what === 15) d.cut();
    else if (what === 16) d.reconnect();
    else if (what === 17) {
      d.stop();
      devices[i] = open(i); // the app restarts
      if (pick(2)) devices[i]!.start();
    } else d.start();
    if (pick(3) === 0) await Bun.sleep(pick(12));
  }
  devices.push(cloud.device<Change>(user)); // and a brand new one
  for (const d of devices) d.start();
  await until(() => devices.every((d) => d.status() === 'live' && d.waiting() === 0), 20_000).catch(() => {
    throw new Error(`Stuck: ${devices.map((d) => `${d.status()} with ${d.waiting()} waiting`).join(', ')}`);
  });
  const expected = [...total].filter(([id]) => !removed.has(id)).sort();
  const got = (set = false) => devices.map((d) => d.read(all).filter((p) => p.name.startsWith('set') === set).map((p) => [p.id, p.quantity]).sort());
  const agreed = () => got(true).every((g, _, [one]) => Bun.deepEquals(g, one));
  await until(() => agreed() && got().every((g) => Bun.deepEquals(g, expected)), 5000).catch(() => {});
  for (const g of got(true)) expect(g).toEqual(got(true)[0]!);
  for (const g of got()) expect(g).toEqual(expected);
  for (const d of devices) {
    expect(d.refused).toEqual([]);
    d.stop();
  }
});
