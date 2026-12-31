# tidesync

Live, offline-first sync between one person's devices, with sign-in through the browser or your own screens.

Every device keeps its own SQLite database and works on it first. When it's online, changes go to a small database in the cloud, one per account, and straight on to the person's other devices. Runs on [Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/), with [Drizzle](https://orm.drizzle.team) tables and [Zod](https://zod.dev) checking every message.

![Each device keeps its own tables, the changes it hasn't sent yet and the last number it has seen. The cloud numbers every change and sends it to all of that person's devices. A sign-in service says whose each device is.](https://raw.githubusercontent.com/vincentvella/tidesync/main/docs/architecture.svg)

1. A change is saved on the device and shown at once, online or not.
2. The cloud gives it the next number in that person's history.
3. Every device applies the numbered changes in order, so they all end up the same.
4. A device that was away says the last number it saw and gets everything after it.

[How tidesync works](https://vincentvella.github.io/tidesync/) goes deeper, with a working model to play with.

> **Early.** Its tests use a local cloud and a stand-in sign-in service. Real Clerk sign-in (a development instance) and a deployed Worker have been checked by hand from two iOS simulators, not yet in a released app.

It works in Expo apps (development builds) and Bun processes, such as a desktop app's local server. It doesn't work in web pages, because browsers can't send the sign-in header it uses.

## Install

```sh
bun add tidesync drizzle-orm zod
bun add -d drizzle-kit wrangler @cloudflare/workers-types
bunx expo install expo-sqlite expo-crypto expo-secure-store expo-web-browser # Expo only
```

## 1. Say what syncs

One file, shared by your apps and your cloud:

```ts
// sync/definition.ts
import { eq, sql } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { defineSync } from 'tidesync';
import { z } from 'zod';

export const parts = sqliteTable('parts', { id: text().primaryKey(), name: text().notNull(), quantity: integer().notNull() });

const change = z.discriminatedUnion('type', [
  z.object({ id: z.uuid(), type: z.literal('add'), partId: z.uuid(), name: z.string().min(1), quantity: z.int().min(0) }),
  z.object({ id: z.uuid(), type: z.literal('adjust'), partId: z.uuid(), by: z.int() }),
]);
export type Change = z.infer<typeof change>;

export const definition = defineSync<Change>({
  protocol: 1,
  change,
  tables: [parts],
  apply(db, c) {
    switch (c.type) {
      case 'add':
        return void db.insert(parts).values({ id: c.partId, name: c.name, quantity: c.quantity }).run();
      case 'adjust':
        return void db.update(parts).set({ quantity: sql`max(0, ${parts.quantity} + ${c.by})` }).where(eq(parts.id, c.partId)).run();
      default:
        return c satisfies never; // a new kind of change that isn't handled doesn't compile
    }
  },
});
```

Rules that keep every device the same:

- **Send changes, not totals.** `by: -2`, not `quantity: 18`, or one device's edit overwrites another's.
- **Make ids on the device**, with a UUID for each change and each row. Never use autoincrement.
- **`apply` depends only on its arguments.** No clock and no random values. Put them in the change.
- **Ignore what's already gone.** Another device may have deleted the row. Throwing refuses the change.

Some changes only matter until the next one, like a reading position. Name them with `replaces`, and the cloud drops each one when a newer one has the same name. A new device then has far less to replay:

```ts
replaces: (c) => (c.type === 'position' ? `position ${c.bookId}` : null),
```

Only do this for changes that set something outright: applying the last alone must leave the same tables as applying them all.

Then make the migrations, again after every table change:

```sh
drizzle-kit generate --dialect sqlite --schema sync/definition.ts --out sync/migrations
tidesync-migrations sync/migrations sync/migrations.gen.ts
```

## 2. The cloud

```ts
import { syncObject, syncRequest } from 'tidesync/cloudflare';
import { definition } from '../sync/definition';
import migrations from '../sync/migrations.gen';

export class Account extends syncObject(definition, migrations) {}

export default {
  fetch: (req, env) => syncRequest(req, { issuer: env.ISSUER, accounts: env.ACCOUNTS }),
} satisfies ExportedHandler<{ ACCOUNTS: DurableObjectNamespace<Account>; ISSUER: string }>;
```

```jsonc
// wrangler.jsonc
"durable_objects": { "bindings": [{ "name": "ACCOUNTS", "class_name": "Account" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Account"] }],
"vars": { "ISSUER": "https://clerk.example.com" }
```

To let people delete their account, which Apple requires of apps that create them, also pass `deleteUser`. Pass `emailOf` too, so they can see which account they are deleting. Both need a Clerk secret key, kept as a Worker secret:

```ts
import { clerkEmail, deleteClerkUser, syncRequest } from 'tidesync/cloudflare';

syncRequest(req, {
  issuer: env.ISSUER,
  accounts: env.ACCOUNTS,
  deleteUser: (user) => deleteClerkUser(user, env.CLERK_SECRET_KEY),
  emailOf: (user) => clerkEmail(user, env.CLERK_SECRET_KEY),
});
```

## 3. The devices

```tsx
// Expo
import { openSync, useSync } from 'tidesync/expo';

const account = await openSync({ definition, migrations, scheme: 'myapp', config: { cloud, issuer, clientId } });

const allParts = (db: SyncDb) => db.select().from(parts).all(); // SyncDb is a type from 'tidesync'
const { signedIn, status, waiting, data } = useSync(account, allParts);
account.change({ id: Crypto.randomUUID(), type: 'adjust', partId, by: -2 });
```

```ts
// Bun
import { openSync } from 'tidesync/bun';

const account = await openSync({ definition, migrationsFolder, database: 'sync.db', service: 'com.example.app', config });
```

Both give you `signIn()`, `signInWith(token)`, `signOut()`, `signOutOthers()`, `deleteAccount()`, `state()`, `read(query)`, `change(change)`, `subscribe(listener)`, `wake()` and `close()`. `state()` says who is signed in (`user`, and `email` once the cloud has answered `emailOf`) and how it's going: `status` is `live`, `connecting`, `offline`, `signed-out`, `outdated` or `failed`.

`change` takes several changes at once, all or none, which is much faster than one at a time for a first upload.

Read through `read` or `useSync`, not the database directly: they include changes that haven't reached the cloud yet. Signing out empties the device, so warn people first if `waiting` isn't 0. `deleteAccount()` also erases the person and their data from the cloud and Clerk, and signs out their other devices. If it throws, this device is unchanged.

## Sign-in

There are two ways. Both need a separate Clerk app for each project, so their users stay apart.

### Through the browser: `signIn()`

Uses OAuth with PKCE through the system browser, so there is no secret in your app. It's written for [Clerk](https://clerk.com), and needs a service with `/oauth/authorize`, `/oauth/token` and `/oauth/userinfo` that gives refresh tokens.

In Clerk, add an OAuth application with **Public** and **Require PKCE** on, and these redirect addresses:

- Expo: `<your scheme>://signed-in`
- Bun: `http://127.0.0.1/callback`

`issuer` is the Frontend API address and `clientId` is the OAuth application's client ID.

### With your own screens: `signInWith(token)`

Sign the person in with Clerk's own library, such as `@clerk/expo`, then hand over its session token once:

```ts
await account.signInWith(await session.getToken());
```

The cloud checks the token and gives the device a login of its own, so Clerk isn't needed again and its session limit (7 days on the free plan) doesn't sign anyone out. `config` then needs only `cloud`. Turn on the Native API in Clerk, and pass a long random Worker secret:

```ts
syncRequest(req, { issuer: env.ISSUER, accounts: env.ACCOUNTS, loginSecret: env.LOGIN_SECRET });
```

A device login lasts until that device signs out, another calls `signOutOthers()`, or the account is deleted. Changing `loginSecret` signs everyone out. Removing or banning someone in Clerk's dashboard doesn't end it. Signing out while offline only forgets it on that device; `signOutOthers()` from another one ends it for good.

Give people a "Sign out other devices" button that calls `signOutOthers()`, for when someone else has got into their email. It doesn't reach devices signed in through the browser: end those sessions in Clerk. Both need the cloud on 0.5.0 or later; an older one leaves the login valid.

For tests and local runs, `fakeSignIn()` from `tidesync/testing` stands in for Clerk. Its `sessionFor(user)` gives a session token.

## Changing it later

People keep using old builds, and the cloud keeps every change ever made. So:

- **Deploy the cloud first**, then release the apps. A device that is newer than its cloud shows `failed`, keeps its changes, and sends them the next time the app starts after the cloud is updated.
- **Keep accepting old changes.** Make a new field optional, and never remove a kind of change or tighten its rules. New devices replay all of them.
- **Adding a kind of change or a field needs nothing else.** An older build works normally until it meets one, then shows `outdated` and stops there. After updating, it carries on from the same place and misses nothing.
- **Raise `protocol` when `apply` would treat an old change differently.** Older builds show `outdated` until updated. Updated devices, and the cloud, rebuild their tables from history. Every old change must still apply, or the rebuild is undone.

## Limits

- Each account's history is kept, apart from changes that were replaced, and a new device replays all of it.
- A connected device stays connected after its access is revoked, until it next reconnects.
