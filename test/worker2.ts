import { syncObject, syncRequest } from '../src/cloudflare.js';
import { app2 as app } from './app2.js';
import migrations from './migrations2.gen.js';

export class Account extends syncObject(app, migrations) {}

type Env = { ACCOUNTS: DurableObjectNamespace<Account>; ISSUER: string };
export default {
  fetch: (req, env) => (new URL(req.url).pathname === '/sync' ? syncRequest(req, { issuer: env.ISSUER, accounts: env.ACCOUNTS }) : new Response('Not found', { status: 404 })),
} satisfies ExportedHandler<Env>;
