import { clerkEmail, deleteClerkUser, syncObject, syncRequest } from '../src/cloudflare.js';
import { app } from './app.js';
import migrations from './migrations.gen.js';

export class Account extends syncObject(app, migrations) {}

type Env = { ACCOUNTS: DurableObjectNamespace<Account>; ISSUER: string };
export default {
  fetch: (req, env) => (new URL(req.url).pathname === '/sync' ? syncRequest(req, { issuer: env.ISSUER, accounts: env.ACCOUNTS, loginSecret: 'a secret for tests', deleteUser: (user) => deleteClerkUser(user, 'secret', env.ISSUER), emailOf: (user) => clerkEmail(user, 'secret', env.ISSUER) }) : new Response('Not found', { status: 404 })),
} satisfies ExportedHandler<Env>;
