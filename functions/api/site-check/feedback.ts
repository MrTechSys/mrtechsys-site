// functions/api/site-check/feedback.ts
// POST /api/site-check/feedback  { id, accurate, comment? }  → { saved: true }
// "Was this accurate?" during the beta. Logic: shared/siteCheckApi.ts.

import { randomId } from '../../../shared/emailCheckApi.ts';
import { handleFeedback } from '../../../shared/siteCheckApi.ts';

interface Env { DB?: D1Database }

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => handleFeedback(request, {
  db: env.DB,
  now: () => Math.floor(Date.now() / 1000),
  randomId,
});
