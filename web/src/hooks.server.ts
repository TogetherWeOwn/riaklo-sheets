import { env } from 'cloudflare:workers';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.env = env;
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  const response = await resolve(event);
  const { env: bindings, verifiedSession, dataFailureStatus } = event.locals;
  if (bindings.RELIABILITY_SIGNALS_ENABLED === 'true' && verifiedSession && !event.isSubRequest) {
    try {
      // SvelteKit can serialize a failed page load in a successful data response.
      const status = response.ok ? dataFailureStatus ?? response.status : response.status;
      bindings.RELIABILITY_REQUESTS?.writeDataPoint({ indexes: ['signed_in'], doubles: [status] });
    } catch {
      // Analytics delivery must not change the application's response.
    }
  }
  return response;
};

export const handleError: HandleServerError = ({ error, event, kind }) => {
  if (event.isDataRequest) {
    if (kind === 'unknown') event.locals.dataFailureStatus = 500;
    if (kind === 'framework' && error.status >= 500) event.locals.dataFailureStatus = error.status;
  }
  return {
    message: kind === 'app' ? error.message : 'The request could not be completed.',
    requestId: event.locals.requestId
  };
};
