import type { RequestEvent } from '@sveltejs/kit';
import { exportRows } from '#lib/csv.ts';
import { convertCsv, csvSubject } from '#lib/server/csv.ts';
import { readSheet } from '#lib/server/sheet.ts';
import { failRequest } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

async function download(event: RequestEvent, subject: string, body: BodyInit | null) {
  const result = await convertCsv(event, subject, 'export', body);
  return new Response(result.body, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="sheet.csv"'
    }
  });
}

export const GET: RequestHandler = async (event) => {
  const subject = await csvSubject(event, 'saved');
  const saved = await readSheet(event, subject);
  if (!saved) failRequest(event, 404, 'Save a sheet before exporting.');
  return download(event, subject, JSON.stringify(exportRows(saved.sheet, true)));
};

export const POST: RequestHandler = async (event) => {
  const subject = await csvSubject(event, 'draft');
  return download(event, subject, event.request.body);
};
