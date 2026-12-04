import { exportCsv } from '$lib/csv';
import { signedInSubject } from '$lib/server/account';
import { readSheet } from '$lib/server/sheet';
import { failRequest, preview } from '$lib/server/platform';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  if (!preview(event)) failRequest(event, 404, 'Page unavailable.');
  const subject = await signedInSubject(event);
  if (!subject) failRequest(event, 401, 'Sign in before exporting.');
  const saved = await readSheet(event, subject);
  if (!saved) failRequest(event, 404, 'Save a sheet before exporting.');
  return new Response(exportCsv(saved.sheet), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="sheet.csv"'
    }
  });
};
