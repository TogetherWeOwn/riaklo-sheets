import type { Handle, HandleServerError } from '@sveltejs/kit';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  return resolve(event);
};

export const handleError: HandleServerError = ({ event }) => ({
  message: 'The request could not be completed.',
  requestId: event.locals.requestId
});
