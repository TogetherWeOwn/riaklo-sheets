import { WorkerEntrypoint } from 'cloudflare:workers';
import errorPage from './src/error.html';
import type { WorkerEnv } from './src/lib/server/platform';
// @ts-expect-error The adapter writes this module at build time.
import app from './.svelte-kit/cloudflare-tmp/sveltekit.js';

export class RequestLog extends WorkerEntrypoint {
  write(requestId: string, status: number) {
    console.error({ event: 'sheet_request_failed', requestId, status });
  }
}

function failure(status: number) {
  return new Response(errorPage, {
    status, headers: { 'content-type': 'text/html; charset=utf-8' }
  });
}

export default {
  async fetch(request, env, ctx) {
    const id = crypto.randomUUID();
    const headers = new Headers(request.headers);
    headers.set('x-request-id', id);
    let response: Response;
    try {
      if (request.method === 'POST' && headers.get('origin') !== new URL(request.url).origin) {
        response = failure(403);
      } else {
        const result = await app.fetch(new Request(request, { headers }), env, ctx) as Response;
        response = new Response(result.body, result);
      }
    } catch {
      response = failure(500);
    }
    if (response.status >= 400) {
      const log = ctx.exports?.RequestLog as unknown as Service<RequestLog> | undefined;
      if (log) ctx.waitUntil(log.write(id, response.status).catch(() => {}));
    }
    response.headers.set('x-request-id', id);
    response.headers.set('cache-control', 'private, no-store');
    // Keep Origin on native same-origin form POSTs. OIDC redirects still
    // omit referrers when navigating to the separate core issuer.
    response.headers.set('referrer-policy', 'same-origin');
    response.headers.set('x-content-type-options', 'nosniff');
    response.headers.set('x-robots-tag', 'noindex, nofollow');
    if (env.GIT_SHA) response.headers.set('x-app-revision', env.GIT_SHA);
    if (!response.body || !response.headers.get('content-type')?.startsWith('text/html')) return response;
    const rewriter = new HTMLRewriter().on('[data-request-id]', {
      element(element) { element.setInnerContent(id); }
    });
    const token = env.CF_WEB_ANALYTICS_TOKEN;
    if (token && /^[a-f\d]{32}$/i.test(token)) {
      rewriter.on('body', {
        element(element) {
          element.append(`<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${token}"}'></script>`, { html: true });
        }
      });
    }
    response.headers.delete('content-length');
    return rewriter.transform(response);
  }
} satisfies ExportedHandler<WorkerEnv>;
