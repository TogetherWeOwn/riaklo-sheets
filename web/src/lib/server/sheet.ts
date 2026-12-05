import type { RequestEvent } from '@sveltejs/kit';
import { parseSheet } from '#lib/sheet.ts';
import { failRequest } from './platform';

export async function sheetRequest(event: RequestEvent, subject: string, save?: { body: string; revision: string }) {
  const binding = event.locals.env.SHEETS;
  if (!binding) failRequest(event, 503, 'The editor is temporarily unavailable.');
  const headers = new Headers({
    'x-sheet-subject': subject,
    'x-request-id': event.locals.requestId
  });
  if (save?.revision) headers.set('if-match', save.revision);
  return binding.fetch('https://sheets.internal/sheet', {
    headers, method: save ? 'PUT' : 'GET', body: save?.body
  });
}

export async function readSheet(event: RequestEvent, subject: string) {
  const response = await sheetRequest(event, subject);
  if (!response.ok) failRequest(event, 503, 'Could not open the saved sheet. Try again.');
  const stored = await response.json() as { body: string; revision: string } | null;
  if (!stored) return null;
  const sheet = parseSheet(stored.body);
  if (!sheet) failRequest(event, 503, 'Could not read the saved sheet.');
  return { sheet, revision: stored.revision };
}
