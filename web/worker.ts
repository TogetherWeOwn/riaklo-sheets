import { WorkerEntrypoint } from 'cloudflare:workers';
import errorPage from './src/error.html';
import { reportProblemHref } from './src/lib/support';
import type { WorkerEnv } from './src/lib/server/platform';
// @ts-expect-error The adapter writes this module at build time.
import app from './.svelte-kit/cloudflare/worker/index.js';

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
        const result = await app.fetch(new Request(request, { headers }), env) as Response;
        response = new Response(result.body, result);
      }
    } catch {
      response = failure(500);
    }
    if (response.status >= 400) {
      const log = ctx.exports?.RequestLog as unknown as Service<RequestLog> | undefined;
      const status = response.status;
      if (log) ctx.waitUntil(log.write(id, status).catch(() => {}));
      const contentType = response.headers.get('content-type');
      if (!contentType || contentType.startsWith('text/plain')) {
        if (request.headers.get('accept')?.includes('text/html')) {
          response.headers.set('content-type', 'text/html; charset=utf-8');
          response = new Response(errorPage, response);
        } else {
          const message = await response.text();
          response.headers.set('content-type', 'text/plain; charset=utf-8');
          response = new Response(`${message || 'Request failed.'}\nRequest ID ${id}`, response);
        }
        response.headers.delete('content-length');
      }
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
    }).on('[data-report-problem]', {
      element(element) { element.setAttribute('href', reportProblemHref(id)); }
    });
    const token = env.CF_WEB_ANALYTICS_TOKEN;
    if (token && /^[a-f\d]{32}$/i.test(token)) {
      rewriter.on('body', {
        element(element) {
          element.append(`<script defer fetchpriority="low" src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${token}"}'></script>`, { html: true });
        }
      });
    }
    response.headers.delete('content-length');
    return rewriter.transform(response);
  }
} satisfies ExportedHandler<WorkerEnv>;
