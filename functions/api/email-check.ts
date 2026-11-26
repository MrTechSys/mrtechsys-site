// functions/api/email-check.ts
// POST /api/email-check  { domain, dkimSelector?, turnstileToken }  → { id, report }
// GET  /api/email-check?id=<report id>                               → { id, report }
// The logic and its limits are in shared/emailCheckApi.ts.

import { dohResolver } from '../../shared/domain-health/index.ts';
import { handleRead, handleScan, randomId, workerScanner } from '../../shared/emailCheckApi.ts';
import { verifyTurnstile } from '../../shared/turnstile.ts';

interface Env {
  DB?: D1Database;
  TURNSTILE_SECRET_KEY?: string;
}

const edgeCache = (): Cache | undefined => (typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : undefined);
const now = () => Math.floor(Date.now() / 1000);

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const fetchFn: typeof fetch = (input, init) => fetch(input, init);
  return handleScan(request, {
    db: env.DB,
    verifyTurnstile: (token) => verifyTurnstile(env, request, token),
    scan: workerScanner(fetchFn, edgeCache(), dohResolver(fetchFn)),
    now,
    randomId,
  });
};

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => handleRead(request, { db: env.DB, now });
