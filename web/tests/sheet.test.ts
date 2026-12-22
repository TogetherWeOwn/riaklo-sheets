import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildFormulas } from '../formulas-wasm.ts';
import { exportRows, sheetFromRows } from '../src/lib/csv.ts';
import { calculator } from '../src/lib/formulas.ts';
import { address, emptySheet, parseSheet, type Sheet } from '../src/lib/sheet.ts';
import { crateResults } from './crate-results.mjs';

const wasm = new WebAssembly.Module(readFileSync(buildFormulas()));

test('the grid shows what crates/formulas calculates, when loaded and after edits', () => {
  const inputs = ['', '7', ' -2.5 ', '007', '1,000', 'Café', 'true', '1e21', '0.0000001', '=1/0', '=A1', '="""\\"'];
  const operands = inputs.map((_, column) => address(0, column));
  const formulas = [
    ...['+', '-', '*', '/', '=', '<>', '<', '<=', '>', '>=']
      .flatMap((operator) => operands.flatMap((left) => operands.map((right) => `=${left}${operator}${right}`))),
    ...['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'AND', 'OR', 'CONCAT', 'ABS', 'ROUND', 'IF', 'MISSING']
      .flatMap((name) => ['', 'A1:L1', 'H1:B1,2', 'B1,1,2', ...operands, ...operands.map((key) => `${key},B1`)]
        .map((args) => `=${name}(${args})`)),
    '=A3000', '=AA0', '=A1:B1', '=(B1', '=B1B1', '=$A$1', '=SUM(A1:Z1000)'
  ];
  const { calculate } = calculator(wasm);
  for (const shift of [0, 1, 6]) {
    const cells = Object.fromEntries([
      ...operands.map((key, index) => [key, inputs[(index + shift) % inputs.length]]),
      ...formulas.map((formula, index) => [address(1 + Math.floor(index / 26), index % 26), formula])
    ].filter(([, input]) => input));
    assert.deepEqual(calculate({ rows: 10_000, columns: 26, cells }).results, crateResults(cells));
  }
});

test('a formula can use a new column as soon as the sheet has it', () => {
  const { calculate } = calculator(wasm);
  const sheet = { ...emptySheet(), cells: { A1: '=I1+1' } };
  assert.deepEqual(calculate(sheet).results.get('A1'), { error: '#REF!' });
  assert.equal(calculate({ ...sheet, columns: 9 }).results.get('A1'), '1');
});

test('a page of rows has its own results and knows about errors on other pages', () => {
  const { calculate } = calculator(wasm);
  const sheet = { ...emptySheet(), rows: 50, cells: { A1: '=1', A25: '=2', A26: '=3', A50: '=1/0' } };
  assert.deepEqual(calculate(sheet, 1, 25), { results: new Map([['A1', '1'], ['A25', '2']]), hasErrors: true });
  assert.deepEqual(calculate({ ...sheet, cells: { A26: '=3' } }, 26, 50), { results: new Map([['A26', '3']]), hasErrors: false });
});

test('bounds stored dimensions and validates cell addresses and types', () => {
  assert.deepEqual(parseSheet(JSON.stringify(emptySheet())), emptySheet());
  for (const cells of [{ A0: '1' }, { I1: '1' }, { A13: '1' }, { A1: 1 }, { A1: 'x'.repeat(4097) }, ['1']]) {
    assert.equal(parseSheet(JSON.stringify({ ...emptySheet(), cells })), null);
  }
  assert.equal(parseSheet(JSON.stringify({ ...emptySheet(), rows: 10001 })), null);
});

test('maps CSV records to editable addresses and exports the full draft grid', () => {
    const rows = Array.from({ length: 10_000 }, () => ['']);
    rows[0] = ['2', '4', '=SUM(A1:B1)', 'Café, "tea"'];
    rows[9999] = ['last', '=A10000'];
    const sheet = sheetFromRows(rows);
    assert.equal(sheet.cells.A10000, 'last');
    assert.equal(parseSheet(JSON.stringify(sheet))?.rows, 10_000);
    const draft = exportRows(sheet, calculator(wasm));
    assert.ok(draft);
    assert.equal(draft.length, 10_000);
    assert.deepEqual(draft[0], ['2', '4', '6', 'Café, "tea"', '', '', '', '']);
    assert.deepEqual(draft[9999], ['last', 'last', '', '', '', '', '', '']);
});

test('export saves a compact rectangular copy of calculated values', () => {
    const sheet = sheetFromRows([['2', '4', '=SUM(A1:B1)'], ['two\nlines']]);
    assert.deepEqual(exportRows(sheet, calculator(wasm), true), [['2', '4', '6'], ['two\nlines', '', '']]);
    assert.deepEqual(exportRows(emptySheet(), calculator(wasm), true), []);
});

test('an export too large for a CSV file stops before its results fill a Worker', (t) => {
    const { Instance } = WebAssembly;
    let memory: WebAssembly.Memory | undefined;
    t.mock.method(WebAssembly, 'Instance', function (module: WebAssembly.Module) {
      const engine = new Instance(module);
      memory = engine.exports.memory as WebAssembly.Memory;
      return engine;
    });
    const concat = (count: number): Sheet => ({
      rows: 80, columns: 26,
      cells: Object.fromEntries([
        ...[0, 1, 2, 3].map((row) => [address(row, 0), 'x'.repeat(4096)]),
        ...Array.from({ length: count }, (_, index) => [address(Math.floor(index / 25), 1 + index % 25), '=CONCAT(A1:A4)'])
      ])
    });
    const formulas = calculator(wasm);
    assert.equal(exportRows(concat(2000), formulas, true), null);
    assert.ok(memory && memory.buffer.byteLength < 32 * 1024 * 1024, `The engine used ${memory?.buffer.byteLength} bytes`);
    assert.equal(formulas.calculate(concat(2000), 80, 80).results.get('Z80'), 'x'.repeat(16_384), 'The editor still shows every result');
    assert.equal(exportRows(concat(2000), formulas), null, 'The draft export has the same limit');
    assert.equal(exportRows(concat(446), calculator(wasm), true)?.[17][21], 'x'.repeat(16_384), 'The API still names cells that are too long');
});
