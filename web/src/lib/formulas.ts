import type { Sheet } from './sheet.ts';

export type Value = string | { error: string };

interface FormulasWasm {
  memory: WebAssembly.Memory;
  start(rows: number, columns: number): void;
  text(length: number): number;
  set(length: number): void;
  calculate(firstRow: number, lastRow: number): number;
  calculate_export(): number;
}

interface Calculated {
  results: Map<string, Value>;
  hasErrors: boolean;
}

export interface Calculator {
  calculate(sheet: Sheet, firstRow?: number, lastRow?: number): Calculated;
  // Null when the results alone are too large for a CSV export.
  calculateExport(sheet: Sheet): Calculated | null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function calculator(wasm: WebAssembly.Module): Calculator {
  const engine = new WebAssembly.Instance(wasm).exports as unknown as FormulasWasm;
  const loaded = new Map<string, string>();
  let rows = 0;
  let columns = 0;

  function text(length: number) {
    // Making room can grow the memory, which replaces its buffer.
    const start = engine.text(length);
    return new Uint8Array(engine.memory.buffer, start, length);
  }

  function edit(key: string, input: string) {
    const change = key + '\n' + input;
    engine.set(encoder.encodeInto(change, text(change.length * 3)).written);
    if (input) loaded.set(key, input);
    else loaded.delete(key);
  }

  function load(sheet: Sheet) {
    if (sheet.rows !== rows || sheet.columns !== columns) {
      ({ rows, columns } = sheet);
      engine.start(rows, columns);
      loaded.clear();
    }
    const cells = Object.entries(sheet.cells);
    for (const [key, input] of cells) if (loaded.get(key) !== input) edit(key, input);
    if (loaded.size > cells.length) {
      for (const key of loaded.keys()) if (!Object.hasOwn(sheet.cells, key)) edit(key, '');
    }
  }

  function calculated(length: number): Calculated {
    const { results, hasErrors } = JSON.parse(decoder.decode(text(length)));
    return { results: new Map(results), hasErrors };
  }

  return {
    calculate(sheet, firstRow = 1, lastRow = sheet.rows) {
      load(sheet);
      return calculated(engine.calculate(firstRow, lastRow));
    },
    calculateExport(sheet) {
      load(sheet);
      const length = engine.calculate_export();
      return length ? calculated(length) : null;
    }
  };
}

export function cellText(value: Value | undefined) {
  return typeof value === 'object' ? value.error : value ?? '';
}
