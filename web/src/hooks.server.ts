import { env } from 'cloudflare:workers';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.env = env;
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  const response = await resolve(event);
  const { env: bindings, verifiedSession } = event.locals;
  if (bindings.RELIABILITY_SIGNALS_ENABLED === 'true' && verifiedSession && !event.isSubRequest) {
    try {
      bindings.RELIABILITY_REQUESTS?.writeDataPoint({ indexes: ['signed_in'], doubles: [response.status] });
    } catch {
      // Analytics delivery must not change the application's response.
    }
  }
  return response;
};

export const handleError: HandleServerError = ({ kind, error, event }) => ({
  message: kind === 'app' ? error.message : 'The request could not be completed.',
  requestId: event.locals.requestId
});
