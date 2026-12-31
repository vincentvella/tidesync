// One device: who is signed in, and their synced data.
import { z } from 'zod';

import { syncClient, type SyncStatus } from './client.js';
import type { SyncDb } from './core.js';
import type { Definition } from './index.js';
import { deviceSession, refreshed, request, sessionSchema, signIn, SignedOut, type Device, type Session, type SignInConfig } from './sign-in.js';

/** None of these are secret. */
export type SyncConfig = {
  /** The Worker's address, e.g. wss://sync.example.com. */
  cloud: string;
  /** For `signIn`: the sign-in service, e.g. Clerk's Frontend API address, without a trailing slash. */
  issuer?: string;
  /** For `signIn`. */
  clientId?: string;
};
export type SyncState = { signedIn: boolean; /** Whose data this is: the sign-in service's id for them. */ user: string | null; /** Their email address, to show whose account this is. Null until the cloud has said, and if it isn't set up to. */ email: string | null; status: SyncStatus; /** Changes not sent yet. */ waiting: number };

export type AccountOptions<C extends { id: string }> = {
  definition: Definition<C>;
  config: SyncConfig;
  onRefused?: (ids: string[]) => void;
};
type Options<C extends { id: string }> = AccountOptions<C> & {
  db: SyncDb;
  device: Device;
  /** A WebSocket that sends this header; how to ask for one differs by platform. */
  connect: (url: string, headers: { authorization: string }) => WebSocket;
};

export async function syncAccount<C extends { id: string }>({ definition, db, config, device, connect, onRefused }: Options<C>) {
  const browser = (): SignInConfig => {
    const { issuer, clientId } = config;
    if (!issuer || !clientId) throw new Error('Signing in through the browser needs an issuer and a clientId.');
    return { issuer, clientId };
  };
  const listeners = new Set<() => void>();
  let session: Session | null = null;
  const stored = await device.load();
  if (stored) session = sessionSchema.safeParse(JSON.parse(stored)).data ?? null;

  const keep = async (next: Session | null) => {
    await device.save(next && JSON.stringify(next));
    session = next;
  };
  // A refresh token works once: only one renewal runs at a time, and the new token is kept before anything uses it.
  let renewing: Promise<void> | undefined;
  const renew = (from: Session) =>
    (renewing ??= (async () => {
      const next = await refreshed(browser(), from);
      if (session === from) await keep(next); // unless they signed out meanwhile
    })().finally(() => (renewing = undefined)));
  const bearer = async () => {
    if (session && session.expires < Date.now() + 60_000) await renew(session);
    if (!session) throw new SignedOut('Sign in first.');
    return `Bearer ${session.access}`;
  };
  let email: { of: string; address: string | null } | null = null;
  let wasLive = false;
  const changed = () => {
    const live = client.status() === 'live';
    if (live && !wasLive) void learnEmail();
    wasLive = live;
    listeners.forEach((l) => l());
  };
  const cloudOverHttp = config.cloud.replace(/^ws/, 'http');
  /** Asked at each connection until answered. Only for showing, so failing is fine, and it never renews the login: that could outlive a sign-out. */
  async function learnEmail() {
    if (!session || email?.of === session.user) return;
    const { user: who, access } = session;
    try {
      const res = await request(cloudOverHttp, { headers: { authorization: `Bearer ${access}` } });
      if (!res.ok) return; // an older cloud, or one without `emailOf`
      const { email: address } = z.object({ email: z.string().nullable() }).parse(await res.json());
      if (session?.user !== who) return;
      email = { of: who, address };
      changed();
    } catch {
      // the next connection asks again
    }
  }
  const client = syncClient<C>({
    definition,
    db,
    onRefused,
    onUpdate: changed,
    open: async () => {
      return connect(config.cloud, { authorization: await bearer() });
    },
  });
  if (session) client.start();
  const leave = async () => {
    client.stop();
    await keep(null);
    client.forget();
    changed();
  };

  /** Ends device logins in the cloud. Browser sessions belong to the sign-in service, so `this` does nothing for them. */
  const endLogins = (which: 'this' | 'others', authorization: string) => request(cloudOverHttp, { method: 'PATCH', headers: { authorization, 'tidesync-end': which } });
  /** Best effort: offline, the login is gone from this device but the cloud still has it. */
  const retire = async (old: Session | null) => {
    if (old?.access.startsWith('tide.')) await endLogins('this', `Bearer ${old.access}`).catch(() => {});
  };

  const enter = async (next: Session) => {
    const old = session;
    client.stop();
    if (session?.user !== next.user) {
      await keep(null); // so nobody can read the emptied tables as still being the last person's
      client.forget(); // never mix two people's data
    }
    await keep(next);
    client.start();
    void retire(old);
  };

  return {
    state: (): SyncState => ({ signedIn: !!session, user: session?.user ?? null, email: session && email?.of === session.user ? email.address : null, status: client.status(), waiting: client.waiting() }),
    read: client.read,
    /** Makes changes here at once, and sends them when possible. Throws if one isn't valid, and then makes none. Give many together: one at a time is slow. */
    change(...changes: C[]) {
      if (!session) throw new Error('Sign in first.');
      client.change(...changes);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Call when the device wakes, instead of waiting for the next try. */
    wake: () => {
      if (session) client.reconnect();
    },
    /** False when the person closed the browser. */
    async signIn(): Promise<boolean> {
      const next = await signIn(browser(), device);
      if (!next) return false;
      await enter(next);
      return true;
    },
    /** For an app with its own sign-in screens: takes a Clerk session token, which is only needed this once. The cloud needs a `loginSecret`. */
    async signInWith(token: string): Promise<void> {
      await enter(await deviceSession(config.cloud, token));
    },
    /** Stops syncing until the app opens it again. Nothing is lost. */
    close: () => client.stop(),
    /** Empties this device, then ends its login in the cloud if it can be reached. Check `state().waiting` first: unsent changes are lost. */
    async signOut() {
      const old = session;
      await leave();
      await retire(old);
    },
    /** Signs out every other device that used `signInWith`, for when someone else may have got in. Throws if the cloud couldn't be reached. */
    async signOutOthers() {
      const res = await endLogins('others', await bearer());
      if (res.status === 401) throw new SignedOut('That sign-in is no longer valid. Sign in again.');
      if (!res.ok) throw new Error(`The other devices could not be signed out (${res.status}). Try again.`);
    },
    /** Erases the account and its data in the cloud, for good, then signs out. If it throws, nothing changed here. */
    async deleteAccount() {
      const res = await request(cloudOverHttp, { method: 'DELETE', headers: { authorization: await bearer() } });
      if (res.status === 401) throw new SignedOut('That sign-in is no longer valid. Sign in again.');
      if (!res.ok) throw new Error(`The account could not be deleted (${res.status}). Try again.`);
      await leave();
    },
  };
}
export type SyncAccount<C extends { id: string }> = Awaited<ReturnType<typeof syncAccount<C>>>;
