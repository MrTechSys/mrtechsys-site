// functions/api/site-check/send.ts
// POST /api/site-check/send  { id, email, contactMe?, turnstileToken }  → { sent: true, contactSaved }
// Emails a finished website check report; with contactMe, saves the visitor as a lead. Logic: shared/siteCheckApi.ts.

import { randomId, resendSender } from '../../../shared/emailCheckApi.ts';
import { handleSend } from '../../../shared/siteCheckApi.ts';
import { verifyTurnstile } from '../../../shared/turnstile.ts';

interface Env {
  DB?: D1Database;
  TURNSTILE_SECRET_KEY?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  OWNER_ALERT_EMAIL?: string;
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => handleSend(request, {
  db: env.DB,
  verifyTurnstile: (token) => verifyTurnstile(env, request, token),
  sendEmail: resendSender(env.RESEND_API_KEY, env.RESEND_FROM_EMAIL, (input, init) => fetch(input, init)),
  ownerEmail: env.OWNER_ALERT_EMAIL,
  now: () => Math.floor(Date.now() / 1000),
  randomId,
});
