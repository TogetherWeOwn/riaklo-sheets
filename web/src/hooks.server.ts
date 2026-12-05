import { env } from 'cloudflare:workers';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.env = env;
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  return resolve(event);
};

export const handleError: HandleServerError = ({ kind, error, event }) => ({
  message: kind === 'app' ? error.message : 'The request could not be completed.',
  requestId: event.locals.requestId
});
