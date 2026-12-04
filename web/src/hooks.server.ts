import { error, type Handle, type HandleServerError } from '@sveltejs/kit';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  if (event.request.method === 'POST' && event.request.headers.get('origin') !== event.url.origin) {
    error(403, { message: 'Submit this form from the editor.', requestId: event.locals.requestId });
  }
  return resolve(event);
};

export const handleError: HandleServerError = ({ event }) => ({
  message: 'The request could not be completed.',
  requestId: event.locals.requestId
});
