import { cellText, type Calculator } from './formulas.ts';
import { address, emptySheet, type Sheet } from './sheet.ts';

export const maxCsvBytes = 1024 * 1024;
export const csvTooLarge = 'CSV files can be up to 1 MiB.';

export function sheetFromRows(rows: string[][]): Sheet {
  const sheet = emptySheet();
  sheet.rows = Math.max(sheet.rows, rows.length);
  for (const [row, fields] of rows.entries()) {
    sheet.columns = Math.max(sheet.columns, fields.length);
    for (const [column, field] of fields.entries()) {
      if (field) sheet.cells[address(row, column)] = field;
    }
  }
  return sheet;
}

export function exportRows(sheet: Sheet, calculator: Calculator, trim = false): string[][] | null {
  const calculated = calculator.calculateExport(sheet);
  if (!calculated) return null;
  let rows = trim ? 0 : sheet.rows;
  let columns = trim ? 0 : sheet.columns;
  if (trim) {
    for (const key of Object.keys(sheet.cells)) {
      rows = Math.max(rows, Number(key.slice(1)));
      columns = Math.max(columns, key.charCodeAt(0) - 64);
    }
  }
  return Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, column) => {
      const key = address(row, column);
      return cellText(calculated.results.get(key) ?? sheet.cells[key]);
    })
  );
}

// The editor loads the rest of this module only when it imports or exports a CSV.
export type CsvError = { message: string; requestId: string };

export async function convert(path: string, body: BodyInit, requestId: string): Promise<Response | CsvError> {
  const response = await fetch(path, { method: 'POST', headers: { accept: 'application/json' }, body });
  if (response.ok) return response;
  // A problem body may be any JSON value; only string fields are shown.
  const problem = await response.json().catch(() => null) as Record<string, unknown> | null;
  const field = (name: string) => {
    const value = problem?.[name];
    return typeof value === 'string' ? value : undefined;
  };
  return {
    message: field('message') ?? 'CSV conversion failed. Try again.',
    requestId: response.headers.get('x-request-id') ?? field('requestId') ?? requestId
  };
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
