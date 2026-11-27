// functions/api/site-check/index.ts
// POST /api/site-check  { url, turnstileToken }  → 202 { id, status }
// GET  /api/site-check?id=<report id>            → { id, status, position?, report?, error? }
// The logic and its limits are in shared/siteCheckApi.ts.

import { randomId } from '../../../shared/emailCheckApi.ts';
import { handleCreate, handleStatus } from '../../../shared/siteCheckApi.ts';
import { verifyTurnstile } from '../../../shared/turnstile.ts';

interface Env {
  DB?: D1Database;
  TURNSTILE_SECRET_KEY?: string;
}

const now = () => Math.floor(Date.now() / 1000);

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => handleCreate(request, {
  db: env.DB,
  verifyTurnstile: (token) => verifyTurnstile(env, request, token),
  now,
  randomId,
});

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => handleStatus(request, { db: env.DB, now });
