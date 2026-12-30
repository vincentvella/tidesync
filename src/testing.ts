// A stand-in for the sign-in service, for tests and local runs: the same endpoints, made-up people and no passwords. Needs Bun.
// Never make it reachable from outside this computer: anyone can sign in as anyone.
export function fakeSignIn(port = 0, people = ['vera', 'sam']) {
  const codes = new Map<string, { user: string; challenge: string; returnTo: string }>();
  const access = new Map<string, string>();
  const refresh = new Map<string, string>();
  const issue = (user: string): { access_token: string; refresh_token: string; expires_in: number; token_type: string } => {
    const [a, r] = [crypto.randomUUID(), crypto.randomUUID()];
    access.set(a, user);
    refresh.set(r, user);
    return { access_token: a, refresh_token: r, expires_in: server.lifetime, token_type: 'bearer' };
  };
  const keys = crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port,
    routes: {
      '/oauth/authorize': (req) => {
        const q = new URL(req.url).searchParams;
        const returnTo = q.get('redirect_uri') ?? '';
        const user = q.get('as');
        if (q.get('code_challenge_method') !== 'S256' || !/^(?!https?:|javascript:|data:)[a-z][a-z0-9+.-]*:\/\/|^http:\/\/127\.0\.0\.1:\d+\//.test(returnTo)) return new Response('Bad request', { status: 400 });
        if (!user) {
          const link = (name: string) => `<p><a href="?${new URLSearchParams([...q, ['as', name]]).toString().replaceAll('&', '&amp;')}">Continue as ${name}</a></p>`;
          return new Response(`<!doctype html><meta name="viewport" content="width=device-width"><title>Test sign-in</title><h1>Test sign-in</h1>${people.map(link).join('')}`, { headers: { 'content-type': 'text/html' } });
        }
        const code = crypto.randomUUID();
        codes.set(code, { user, challenge: q.get('code_challenge') ?? '', returnTo });
        return new Response(null, { status: 302, headers: { location: `${returnTo}?${new URLSearchParams({ code, state: q.get('state') ?? '' })}` } });
      },
      '/oauth/token': async (req) => {
        if (server.down) return new Response(null, { status: 503 });
        await Bun.sleep(server.delay);
        const form = new URLSearchParams(await req.text());
        if (form.get('grant_type') === 'refresh_token') {
          const token = form.get('refresh_token') ?? '';
          const user = refresh.get(token);
          refresh.delete(token); // each works once, like Clerk's
          return user ? Response.json(issue(user)) : Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        const code = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        const challenge = new Bun.CryptoHasher('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        return code && code.challenge === challenge && code.returnTo === form.get('redirect_uri') ? Response.json(issue(code.user)) : Response.json({ error: 'invalid_grant' }, { status: 400 });
      },
      '/v1/users/:id': {
        GET: (req): Response => (server.down ? new Response(null, { status: 503 }) : Response.json({ primary_email_address_id: 'b', email_addresses: [{ id: 'a', email_address: 'old@example.com' }, { id: 'b', email_address: `${req.params.id}@example.com` }] })),
        DELETE: (req) => {
          if (server.down) return new Response(null, { status: 503 });
          for (const tokens of [access, refresh]) for (const [token, user] of tokens) if (user === req.params.id) tokens.delete(token);
          return Response.json({ deleted: true });
        },
      },
      '/.well-known/jwks.json': async () => {
        if (server.down) return new Response(null, { status: 503 });
        return Response.json({ keys: [{ ...(await crypto.subtle.exportKey('jwk', (await keys).publicKey)), kid: 'fake' }] });
      },
      '/oauth/userinfo': (req) => {
        if (server.down) return new Response(null, { status: 503 });
        const user = access.get(req.headers.get('authorization')?.replace('Bearer ', '') ?? '');
        return user ? Response.json({ sub: user }) : new Response(null, { status: 401 });
      },
    },
  });
  const server = { /** Give this as the issuer. */ url: `http://127.0.0.1:${http.port}`, lifetime: 3600, /** Answers 503 to everything but the sign-in page. */ down: false, /** Waits this long before giving out tokens. */ delay: 0, tokenFor: (user: string) => issue(user).access_token, /** A session token like the one Clerk's own SDKs give, for `signInWith`. */ sessionFor: async (user: string, claims: object = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const text = `${part({ alg: 'RS256', kid: 'fake', typ: 'JWT' })}.${part({ iss: server.url, sub: user, sid: 'sess_fake', iat: now, nbf: now - 10, exp: now + 60, ...claims })}`;
    return `${text}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', (await keys).privateKey, new TextEncoder().encode(text))).toString('base64url')}`;
  }, revoke: () => (access.clear(), refresh.clear()), stop: () => http.stop(true) };
  return server;
}

