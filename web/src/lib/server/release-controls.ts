import type { RequestEvent } from '@sveltejs/kit';
import { failRequest } from './platform';

export function readOnly(event: RequestEvent) {
  return event.locals.env.SHEETS_READ_ONLY === 'true';
}

export const readOnlyMessage = 'The editor is temporarily read-only. You can still open and export saved work.';

export async function admitMember(event: RequestEvent, subject: string, canEnroll: boolean) {
  const paused = event.locals.env.SHEETS_ENROLLMENT_PAUSED === 'true';
  if (!paused && !canEnroll) return true;
  const response = await event.locals.env.SHEETS?.fetch('https://sheets.internal/admission', {
    method: paused ? 'GET' : 'POST',
    headers: { 'x-sheet-subject': subject, 'x-request-id': event.locals.requestId }
  }).catch(() => undefined);
  if (response?.status === 204) return true;
  if (paused && response?.status === 403) return false;
  if (response?.status === 409) failRequest(event, 409, 'Account is closing.');
  failRequest(event, 503, 'Could not check admission to the editor.');
}
