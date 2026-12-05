export const maxRows = 10_000;
export const maxColumns = 26;
export const maxCellLength = 4096;
export const maxSheetBytes = 128 * 1024;
const encoder = new TextEncoder();
const addressPattern = /^([A-Z])([1-9]\d{0,4})$/i;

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

function coordinates(reference: string, sheet: Sheet) {
  const match = addressPattern.exec(reference);
  if (!match) return null;
  const row = Number(match[2]) - 1;
  const column = match[1].toUpperCase().charCodeAt(0) - 65;
  return row < sheet.rows && column < sheet.columns ? { row, column } : null;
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
      if (key !== key.toUpperCase() || !coordinates(key, sheet)
        || typeof value !== 'string' || value.length > maxCellLength) return null;
      if (value !== '') sheet.cells[key] = value;
    }
    return sheet;
  } catch {
    return null;
  }
}

type CellError = '#FORMULA!' | '#REF!' | '#DIV/0!' | '#CYCLE!' | '#NUM!';
type Value = string | number | { error: CellError };
type Operation = 'SUM' | 'AVERAGE' | 'MIN' | 'MAX' | 'COUNT';
type Argument = number | string;
type Formula = { operation?: Operation; arguments: Argument[] };
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function formula(source: string, sheet: Sheet, budget: number): Formula | CellError {
  const expression = source.slice(1).trim().toUpperCase();
  if (addressPattern.test(expression)) {
    if (!coordinates(expression, sheet)) return '#REF!';
    return budget ? { arguments: [expression] } : '#NUM!';
  }
  const call = /^(SUM|AVERAGE|MIN|MAX|COUNT)\s*\(([^()]*)\)$/.exec(expression);
  if (!call) return '#FORMULA!';
  const args: Argument[] = [];
  for (const argument of call[2].split(',')) {
    if (args.length >= budget) return '#NUM!';
    const token = argument.trim();
    if (numeric.test(token)) {
      const value = Number(token);
      if (!Number.isFinite(value)) return '#NUM!';
      args.push(value);
      continue;
    }
    const bounds = token.split(':').map((part) => part.trim());
    if (bounds.length > 2 || bounds.some((part) => !addressPattern.test(part))) return '#FORMULA!';
    const first = coordinates(bounds[0], sheet);
    const last = coordinates(bounds.at(-1)!, sheet);
    if (!first || !last) return '#REF!';
    const size = (Math.abs(first.row - last.row) + 1) * (Math.abs(first.column - last.column) + 1);
    if (args.length + size > budget) return '#NUM!';
    for (let row = Math.min(first.row, last.row); row <= Math.max(first.row, last.row); row++) {
      for (let column = Math.min(first.column, last.column); column <= Math.max(first.column, last.column); column++) {
        args.push(address(row, column));
      }
    }
  }
  return { operation: call[1] as Operation, arguments: args };
}

function compute(parsed: Formula, values: Map<string, Value>): Value {
  if (!parsed.operation) {
    const arg = parsed.arguments[0];
    return typeof arg === 'number' ? arg : values.get(arg) ?? '';
  }
  const numbers: number[] = [];
  for (const arg of parsed.arguments) {
    const value = typeof arg === 'number' ? arg : values.get(arg);
    if (typeof value === 'object') return value;
    if (typeof value === 'number') {
      numbers.push(value);
    } else if (value !== undefined && numeric.test(value.trim())) {
      const number = Number(value);
      if (Number.isFinite(number)) numbers.push(number);
    }
  }
  const sum = () => numbers.reduce((total, value) => total + value, 0);
  let result: number;
  switch (parsed.operation) {
    case 'COUNT': result = numbers.length; break;
    case 'MIN': result = numbers.reduce((min, value) => Math.min(min, value), numbers[0] ?? 0); break;
    case 'MAX': result = numbers.reduce((max, value) => Math.max(max, value), numbers[0] ?? 0); break;
    case 'SUM': result = sum(); break;
    case 'AVERAGE':
      if (!numbers.length) return { error: '#DIV/0!' };
      result = sum() / numbers.length;
      break;
  }
  return Number.isFinite(result) ? result : { error: '#NUM!' };
}

export function evaluate(sheet: Sheet) {
  const values = new Map<string, Value>();
  const formulas = new Map<string, Formula>();
  let argumentBudget = 100_000;
  for (const key of Object.keys(sheet.cells).sort()) {
    const raw = sheet.cells[key];
    if (!raw.startsWith('=')) {
      values.set(key, raw);
      continue;
    }
    const parsed = formula(raw, sheet, Math.min(argumentBudget, maxRows * maxColumns));
    if (typeof parsed === 'string') values.set(key, { error: parsed });
    else {
      argumentBudget -= parsed.arguments.length;
      formulas.set(key, parsed);
    }
  }

  // Resolve each formula after its dependencies. The unresolved graph consists
  // of cycles and formulas that depend on a cycle.
  const dependents = new Map<string, string[]>();
  const pending = new Map<string, number>();
  const ready: string[] = [];
  for (const [key, parsed] of formulas) {
    let dependencies: Set<string> | undefined;
    for (const arg of parsed.arguments) {
      if (typeof arg !== 'string' || !formulas.has(arg)) continue;
      dependencies ??= new Set();
      if (dependencies.has(arg)) continue;
      dependencies.add(arg);
      const followers = dependents.get(arg);
      if (followers) followers.push(key);
      else dependents.set(arg, [key]);
    }
    if (dependencies) pending.set(key, dependencies.size);
    else ready.push(key);
  }
  for (const key of ready) {
    values.set(key, compute(formulas.get(key)!, values));
    for (const follower of dependents.get(key) ?? []) {
      const remaining = pending.get(follower)! - 1;
      pending.set(follower, remaining);
      if (!remaining) ready.push(follower);
    }
  }
  for (const key of formulas.keys()) {
    if (!values.has(key)) values.set(key, { error: '#CYCLE!' });
  }
  return values;
}

export function cellText(value: Value | undefined): string {
  return typeof value === 'object' ? value.error : String(value ?? '');
}
