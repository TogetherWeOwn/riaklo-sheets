import type { RequestEvent } from '@sveltejs/kit';
import { parseSheet } from '#lib/sheet.ts';
import { failRequest } from './platform';

export const sheetUuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export const unavailableSheet = 'You do not have access to this sheet.';

export function sheetHeaders(event: RequestEvent, subject: string) {
  const headers = new Headers({
    'x-sheet-subject': subject,
    'x-request-id': event.locals.requestId
  });
  const targets = event.url.searchParams.getAll('sheet');
  if (targets.length) {
    if (targets.length !== 1 || !sheetUuid.test(targets[0])) failRequest(event, 403, unavailableSheet);
    headers.set('x-sheet-id', targets[0]);
  }
  return headers;
}

export async function sheetRequest(event: RequestEvent, headers: Headers, write?: { body: string; revision: string; checkedAt: number } | { remove: string; checkedAt: number }
  | { versions: true } | { versions: true; restore: string; revision: string; checkedAt: number }) {
  const binding = event.locals.env.SHEETS;
  if (!binding) failRequest(event, 503, 'The editor is temporarily unavailable.');
  const save = write && 'body' in write ? write : undefined;
  const remove = write && 'remove' in write ? write.remove : undefined;
  const versions = write && 'versions' in write;
  const restore = write && 'restore' in write ? write : undefined;
  if (write && 'checkedAt' in write) headers.set('x-write-checked-at', String(write.checkedAt));
  const revision = remove ?? save?.revision ?? restore?.revision;
  if (restore) headers.set('x-restore-revision', restore.restore);
  if (revision) headers.set('if-match', revision);
  return binding.fetch(versions ? 'https://sheets.internal/versions' : 'https://sheets.internal/sheet', {
    headers, method: restore ? 'POST' : remove ? 'DELETE' : save ? 'PUT' : 'GET', body: save?.body
  });
}

export async function readSheet(event: RequestEvent, subject: string) {
  const headers = sheetHeaders(event, subject);
  const response = await sheetRequest(event, headers).catch(() => {
    failRequest(event, 503, 'Could not open the saved sheet. Try again.', 'open');
  });
  if (response.status === 403) failRequest(event, 403, unavailableSheet);
  if (!response.ok) failRequest(event, 503, 'Could not open the saved sheet. Try again.', 'open');
  const stored = await response.json().catch(() => {
    failRequest(event, 503, 'Could not read the saved sheet.', 'open');
  }) as { id: string; body: string; revision: string } | null;
  if (!stored) return null;
  const sheet = parseSheet(stored.body);
  if (!sheet || !sheetUuid.test(stored.id)) failRequest(event, 503, 'Could not read the saved sheet.', 'open');
  return { sheet, id: stored.id, revision: stored.revision, canViewVersions: response.headers.get('x-version-history') === 'true' };
}
