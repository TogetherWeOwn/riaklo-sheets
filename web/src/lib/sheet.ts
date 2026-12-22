export const maxRows = 10_000;
export const maxColumns = 26;
export const maxCellLength = 4096;
export const maxSheetBytes = 128 * 1024;
const encoder = new TextEncoder();
const addressPattern = /^([A-Z])([1-9]\d{0,4})$/;

export interface Sheet {
  rows: number;
  columns: number;
  cells: Record<string, string>;
}

export function emptySheet(): Sheet {
  return { rows: 12, columns: 8, cells: {} };
}

export function address(row: number, column: number) {
  return String.fromCharCode(65 + column) + (row + 1);
}

function hasCell({ rows, columns }: Sheet, key: string) {
  const match = addressPattern.exec(key);
  return !!match && match[1].charCodeAt(0) - 64 <= columns && Number(match[2]) <= rows;
}

export function parseSheet(body: string): Sheet | null {
  if (encoder.encode(body).length > maxSheetBytes) return null;
  try {
    const { rows, columns, cells } = JSON.parse(body);
    if (!Number.isInteger(rows) || rows < 1 || rows > maxRows
      || !Number.isInteger(columns) || columns < 1 || columns > maxColumns
      || !cells || typeof cells !== 'object' || Array.isArray(cells)) return null;
    const sheet: Sheet = { rows, columns, cells: {} };
    for (const [key, value] of Object.entries(cells)) {
      if (!hasCell(sheet, key)
        || typeof value !== 'string' || value.length > maxCellLength) return null;
      if (value !== '') sheet.cells[key] = value;
    }
    return sheet;
  } catch {
    return null;
  }
}
