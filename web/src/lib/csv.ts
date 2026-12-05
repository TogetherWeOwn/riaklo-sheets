import { address, cellText, emptySheet, evaluate, type Sheet } from './sheet.ts';

export const maxCsvBytes = 1024 * 1024;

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

export function exportRows(sheet: Sheet, trim = false): string[][] {
  const values = evaluate(sheet);
  let rows = trim ? 0 : sheet.rows;
  let columns = trim ? 0 : sheet.columns;
  if (trim) {
    for (const key of values.keys()) {
      rows = Math.max(rows, Number(key.slice(1)));
      columns = Math.max(columns, key.charCodeAt(0) - 64);
    }
  }
  return Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, column) => cellText(values.get(address(row, column))))
  );
}
