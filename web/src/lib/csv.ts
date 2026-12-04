import { address, cellText, emptySheet, evaluate, maxCellLength, maxColumns, maxRows, parseSheet, type Sheet } from './sheet.ts';

export function importCsv(source: string): Sheet {
  const text = source.replace(/^\uFEFF/, '');
  const sheet = emptySheet();
  if (text === '') return sheet;

  let row = 0;
  let column = 0;
  let field = '';
  let state: 'start' | 'unquoted' | 'quoted' | 'closed' = 'start';
  const finishField = () => {
    if (row >= maxRows || column >= maxColumns || field.length > maxCellLength) {
      throw new Error('CSV exceeds 100 rows, 26 columns, or 4,096 characters per cell.');
    }
    if (field) sheet.cells[address(row, column)] = field;
    sheet.rows = Math.max(sheet.rows, row + 1);
    sheet.columns = Math.max(sheet.columns, column + 1);
    column++;
    field = '';
    state = 'start';
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (state === 'quoted') {
      if (char !== '"') field += char;
      else if (text[index + 1] === '"') {
        field += '"';
        index++;
      } else state = 'closed';
      continue;
    }
    if (char === ',' || char === '\n' || char === '\r') {
      finishField();
      if (char !== ',') {
        if (char === '\r' && text[index + 1] === '\n') index++;
        row++;
        column = 0;
      }
    } else if (state === 'start' && char === '"') state = 'quoted';
    else {
      if (state === 'closed' || char === '"') throw new Error('CSV contains an invalid quoted field.');
      field += char;
      state = 'unquoted';
    }
  }
  if (state === 'quoted') throw new Error('CSV contains an unclosed quoted field.');
  if (column || state !== 'start') finishField();
  if (!parseSheet(JSON.stringify(sheet))) throw new Error('The imported sheet exceeds 128 KiB.');
  return sheet;
}

export function exportCsv(sheet: Sheet): string {
  const values = evaluate(sheet);
  let rows = 0;
  let columns = 0;
  for (const key of Object.keys(sheet.cells)) {
    rows = Math.max(rows, Number(key.slice(1)));
    columns = Math.max(columns, key.charCodeAt(0) - 64);
  }
  return Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, column) => {
      const value = values.get(address(row, column));
      let field = cellText(value);
      // Spreadsheet programs may execute formula-like text even when CSV-quoted.
      if (typeof value === 'string' && /^[\s\uFEFF]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(field)
        && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(field)) field = "'" + field;
      return /[",\r\n]/.test(field) ? '"' + field.replaceAll('"', '""') + '"' : field;
    }).join(',') + '\r\n'
  ).join('');
}
