import type { RequestEvent } from '@sveltejs/kit';
import { sheetMember } from './account';
import { sheetHeaders, unavailableSheet } from './sheet';
import { failRequest, preview } from './platform';
import { readOnly, readOnlyMessage } from './release-controls';

export async function csvSubject(event: RequestEvent, permission: 'import' | 'draft' | 'saved') {
  if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
  const member = await sheetMember(event);
  if (!member) failRequest(event, 401, 'Sign in before importing or exporting CSV.');
  const allowed = permission === 'import'
    ? member.canEdit
    : member.canExport && (permission === 'saved' || member.canRead);
  if (!allowed) failRequest(event, 403, unavailableSheet);
  if (permission === 'import' && readOnly(event)) failRequest(event, 423, readOnlyMessage);
  return member.subject;
}

export async function convertCsv(
  event: RequestEvent, subject: string, operation: 'import' | 'export', body: BodyInit | null
) {
  const binding = event.locals.env.SHEETS;
  if (!binding) failRequest(event, 503, 'CSV tools are temporarily unavailable.');
  const response = await binding.fetch('https://sheets.internal/csv/' + operation, {
    method: 'POST', body,
    headers: sheetHeaders(event, subject)
  });
  if (response.status === 403) failRequest(event, 403, unavailableSheet);
  if (response.status === 400 || response.status === 413) {
    const detail = await response.text();
    const requestIdSuffix = '\nRequest ID ' + event.locals.requestId;
    failRequest(event, response.status,
      detail.endsWith(requestIdSuffix) ? detail.slice(0, -requestIdSuffix.length) : detail);
  }
  if (!response.ok) failRequest(event, 503, 'CSV conversion is temporarily unavailable.');
  return response;
}
