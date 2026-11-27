// functions/api/site-check/runner/jobs/[id]/result.ts
// POST /api/site-check/runner/jobs/:id/result  { leaseToken, result }  (scan runner only)  → 200 | 400 | 409
import { handleResult, randomToken } from '../../../../../../shared/siteCheckRunnerApi.ts';

interface Env { DB?: D1Database; SITE_CHECK_RUNNER_TOKEN?: string }

export const onRequest: PagesFunction<Env, 'id'> = async ({ request, env, params }) => handleResult(request, String(params.id), {
  db: env.DB, token: env.SITE_CHECK_RUNNER_TOKEN, now: () => Math.floor(Date.now() / 1000), randomToken,
});
