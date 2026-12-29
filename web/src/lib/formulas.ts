import type { Sheet } from './sheet.ts';

export type Value = string | { error: string };

interface FormulasWasm {
  memory: WebAssembly.Memory;
  start(rows: number, columns: number): void;
  text(length: number): number;
  set(length: number): void;
  calculate(): number;
  value(length: number): number;
  max_export_json(): number;
}

export interface Calculator {
  // Results stay in the engine, which shares their text, until a caller reads
  // them. They are those of the last sheet it calculated.
  calculate(sheet: Sheet): { hasErrors: boolean; result(key: string): Value | undefined };
  maxExportBytes: number;
}

const encoder = new TextEncoder();
// Text in a cell can start with a byte order mark.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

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

  function result(key: string): Value | undefined {
    if (!loaded.get(key)?.startsWith('=')) return;
    const length = engine.value(encoder.encodeInto(key, text(key.length)).written);
    const shown = decoder.decode(text(Math.abs(length)));
    return length < 0 ? { error: shown } : shown;
  }

  return {
    calculate(sheet) {
      load(sheet);
      return { hasErrors: engine.calculate() !== 0, result };
    },
    maxExportBytes: engine.max_export_json()
  };
}

export function cellText(value: Value | undefined) {
  return typeof value === 'object' ? value.error : value ?? '';
}
