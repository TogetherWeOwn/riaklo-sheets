import wasm from '#formulas.wasm';
import type { RequestEvent } from '@sveltejs/kit';
import { csvTooLarge, exportRows } from '#lib/csv.ts';
import { calculator } from '#lib/formulas.ts';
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
  const format = event.url.searchParams.get('format') ?? 'csv';
  if (format === 'json') {
    return new Response(JSON.stringify(saved.sheet), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="sheet.json"',
        'cache-control': 'no-store'
      }
    });
  }
  if (format !== 'csv') failRequest(event, 400, 'Choose CSV or JSON for export.');
  const rows = exportRows(saved.sheet, calculator(wasm), true);
  if (!rows) failRequest(event, 413, csvTooLarge);
  return download(event, subject, JSON.stringify(rows));
};

export const POST: RequestHandler = async (event) => {
  const subject = await csvSubject(event, 'draft');
  return download(event, subject, event.request.body);
};
