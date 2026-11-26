// functions/api/email-check-send.ts
// POST /api/email-check-send  { id, email, followUp?, turnstileToken }  → { sent: true, followUp }
// Emails a saved email & domain check report. The logic and its limits are in shared/emailCheckApi.ts (handleSend).

import { handleSend, resendSender } from '../../shared/emailCheckApi.ts';
import { verifyTurnstile } from '../../shared/turnstile.ts';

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
});
