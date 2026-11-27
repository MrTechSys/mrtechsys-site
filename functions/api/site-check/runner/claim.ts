// functions/api/site-check/runner/claim.ts
// POST /api/site-check/runner/claim  (scan runner only)  → 200 { job } | 204
// Job source for the scan runner; see shared/siteCheckRunnerApi.ts and site-scan docs/JOB-PROTOCOL.md.

import { handleClaim, randomToken } from '../../../../shared/siteCheckRunnerApi.ts';

interface Env { DB?: D1Database; SITE_CHECK_RUNNER_TOKEN?: string }

export const onRequest: PagesFunction<Env> = async ({ request, env }) => handleClaim(request, {
  db: env.DB, token: env.SITE_CHECK_RUNNER_TOKEN, now: () => Math.floor(Date.now() / 1000), randomToken,
});
