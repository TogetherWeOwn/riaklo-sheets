import { WorkerEntrypoint } from 'cloudflare:workers';
import errorPage from './src/error.html';
import { secureResponse } from 'suite-web-shell/edge-security';
import { cleanSupportUrl } from 'suite-web-shell/support-navigation';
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
    const cleanup = cleanSupportUrl(request, id);
    if (cleanup) {
      secureResponse(cleanup.headers);
      return cleanup;
    }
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
    response.headers.set('x-robots-tag', 'noindex, nofollow');
    if (env.GIT_SHA) response.headers.set('x-app-revision', env.GIT_SHA);
    const url = new URL(request.url);
    const html = response.headers.get('content-type')?.toLowerCase().startsWith('text/html');
    const attachment = response.headers.has('content-disposition');
    // Web Analytics needs an origin referrer without document paths or queries.
    if (html && !attachment) response.headers.set('referrer-policy', 'strict-origin');
    // A native sign-in form can redirect only to the configured issuer.
    const formRedirectOrigins = url.pathname === '/' && env.SHEETS_TEST_ENABLED === 'true'
      && env.SHEETS_ORIGIN === url.origin && env.CORE_ISSUER ? [env.CORE_ISSUER] : [];
    const nonce = secureResponse(response.headers, formRedirectOrigins);
    if (!nonce || !response.body || attachment || request.method === 'HEAD') return response;
    const rewriter = new HTMLRewriter().on('[data-request-id]', {
      element(element) { element.setInnerContent(id); }
    });
    const token = env.CF_WEB_ANALYTICS_TOKEN;
    if (token && /^[a-f\d]{32}$/i.test(token)) {
      rewriter.on('body', {
        element(element) {
          element.append(`<script nonce="${nonce}" defer fetchpriority="low" src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${token}"}'></script>`, { html: true });
        }
      });
    }
    response.headers.delete('content-length');
    return rewriter.transform(response);
  }
} satisfies ExportedHandler<WorkerEnv>;
