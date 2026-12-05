import assert from 'node:assert/strict';
import test from 'node:test';
import { exportCsv, importCsv } from '../src/lib/csv.ts';
import { cellText, emptySheet, evaluate, parseSheet } from '../src/lib/sheet.ts';

test('evaluates ranges, mixed arguments and references in dependency order', () => {
  const values = evaluate({ ...emptySheet(), cells: {
    A1: '2', A2: '4', A3: 'text',
    B1: '=SUM(A3:A1, 1, C1)', B2: '=AVERAGE(A1:A3)', B3: '=min(A1, A2)',
    B4: '=MAX(A1:A2)', B5: '=COUNT(A1:A3, 5)', C1: '=A2', C2: '=B1'
  } });
  assert.deepEqual(['B1', 'B2', 'B3', 'B4', 'B5', 'C1', 'C2'].map((key) => cellText(values.get(key))),
    ['11', '3', '2', '4', '3', '4', '11']);
});

test('reports invalid, circular and nonfinite expressions without executing text', () => {
  const values = evaluate({ ...emptySheet(), cells: {
    A1: '=A2', A2: '=SUM(A1)', A3: '=A1', B1: '=Z99', B2: '=UNKNOWN(1)',
    B3: '=AVERAGE(C1:C3)', B4: '=SUM(1e309)'
  } });
  assert.deepEqual(['A1', 'A2', 'A3', 'B1', 'B2', 'B3', 'B4'].map((key) => cellText(values.get(key))),
    ['#CYCLE!', '#CYCLE!', '#CYCLE!', '#REF!', '#FORMULA!', '#DIV/0!', '#NUM!']);
});

test('resolves repeated dependencies once and counts each argument in aggregates', () => {
  const values = evaluate({ ...emptySheet(), cells: {
    A1: ' 2 ', A2: '=A1', A3: '=SUM(A2:A1,A2,3)',
    A4: '=COUNT(A2,A2,B1)', A5: '=B1', A6: '=SUM(B2,B3)', B2: '=Z99', B3: '=NOPE()'
  } });
  assert.deepEqual(['A3', 'A4', 'A5', 'A6'].map((key) => cellText(values.get(key))),
    ['9', '2', '', '#REF!']);
});

test('bounds stored dimensions and validates cell addresses and types', () => {
  assert.deepEqual(parseSheet(JSON.stringify(emptySheet())), emptySheet());
  for (const cells of [{ A0: '1' }, { I1: '1' }, { A13: '1' }, { A1: 1 }, { A1: 'x'.repeat(4097) }, ['1']]) {
    assert.equal(parseSheet(JSON.stringify({ ...emptySheet(), cells })), null);
  }
  assert.equal(parseSheet(JSON.stringify({ ...emptySheet(), rows: 101 })), null);
});

test('imports quoted UTF-8 CSV and exports calculated values with safe literal text', () => {
  const sheet = importCsv('\uFEFF2,4,=SUM(A1:B1),"Café, ""tea"""\r\n"two\nlines",+1,-2,@note\r\n');
  assert.equal(sheet.cells.D1, 'Café, "tea"');
  assert.equal(sheet.cells.A2, 'two\nlines');
  assert.equal(exportCsv(sheet), '2,4,6,"Café, ""tea"""\r\n"two\nlines",+1,-2,\'@note\r\n');
});

test('rejects malformed or oversized CSV and handles final delimiters', () => {
  for (const source of ['"unclosed', '"closed"tail', 'un"quoted', 'x,'.repeat(26), 'x\n'.repeat(101)]) {
    assert.throws(() => importCsv(source), /CSV/);
  }
  assert.equal(importCsv('x,\r\n\r\ny').cells.A3, 'y');
  assert.equal(importCsv('q,').cells.B1, undefined);
});
