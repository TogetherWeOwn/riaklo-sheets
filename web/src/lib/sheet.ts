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

type CellError = '#FORMULA!' | '#REF!' | '#DIV/0!' | '#CYCLE!' | '#NUM!' | '#VALUE!';
type Value = string | number | { error: CellError };
type Values = Map<string, Value>;
// A compiled expression throws a CellError. `key` marks a bare cell reference.
type Run = ((values: Values) => number) & { key?: string };
type Formula = { run: (values: Values) => Value; references: Set<string>; size: number };
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
// Numbers, names, then any other single character: operators, or text that fails to parse.
const tokenPattern = /(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|[A-Z_]\w*|\S/g;
const maxNesting = 64;
const total = (numbers: number[]) => numbers.reduce((sum, value) => sum + value, 0);
const extreme = (pick: (left: number, right: number) => number) => (numbers: number[]) =>
  numbers.reduce((best, value) => pick(best, value), numbers[0] ?? 0);
const operations: Record<string, (numbers: number[]) => number> = {
  SUM: total,
  AVERAGE: (numbers) => numbers.length ? total(numbers) / numbers.length : fail('#DIV/0!'),
  MIN: extreme(Math.min),
  MAX: extreme(Math.max),
  COUNT: (numbers) => numbers.length
};
const arithmetic: Record<string, (left: number, right: number) => number> = {
  '+': (left, right) => left + right,
  '-': (left, right) => left - right,
  '*': (left, right) => left * right,
  '/': (left, right) => right ? left / right : fail('#DIV/0!')
};

function fail(error: CellError): never {
  throw error;
}

function attempt<T>(action: () => T): T | { error: CellError } {
  try {
    return action();
  } catch (error) {
    if (typeof error === 'string') return { error: error as CellError };
    throw error;
  }
}

function finite(value: number) {
  return Number.isFinite(value) ? value : fail('#NUM!');
}

// Functions skip blank and text cells. Arithmetic reads blank as 0 and fails on text.
function numbers(value: Value | undefined, arithmetic?: boolean): number[] {
  if (typeof value === 'object') fail(value.error);
  const text = String(value ?? '').trim();
  const number = Number(text);
  if (typeof value === 'number' || (numeric.test(text) && Number.isFinite(number))) return [number];
  return !arithmetic ? [] : text ? fail('#VALUE!') : [0];
}

function formula(source: string, sheet: Sheet, budget: number): Formula {
  const tokens = source.slice(1).toUpperCase().match(tokenPattern) ?? [];
  const references = new Set<string>();
  let at = 0;
  let size = 0;
  const take = (expected?: string) => {
    const token = tokens[at++];
    return token === undefined || (expected && token !== expected) ? fail('#FORMULA!') : token;
  };
  const count = (terms: number) => {
    if ((size += terms) > budget) fail('#NUM!');
  };
  const reference = (name: string) => addressPattern.test(name)
    ? coordinates(name, sheet) ?? fail('#REF!') : fail('#FORMULA!');

  // Level 0 adds and subtracts, level 1 multiplies and divides; both associate left.
  function sum(depth: number, level = 0): Run {
    const next = () => level ? primary(depth) : sum(depth, 1);
    let left = next();
    while ((level ? '*/' : '+-').includes(tokens[at])) {
      const apply = arithmetic[take()];
      const prior = left;
      const right = next();
      left = (values) => finite(apply(prior(values), right(values)));
    }
    return left;
  }
  function primary(depth: number): Run {
    if (depth > maxNesting) fail('#FORMULA!');
    const token = take();
    if (token === '+') return primary(depth + 1);
    if (token === '-') {
      const operand = primary(depth + 1);
      return (values) => -operand(values);
    }
    if (token === '(') {
      const inner = sum(depth + 1);
      take(')');
      return inner;
    }
    if (/^[\d.]/.test(token)) {
      const value = finite(Number(token));
      count(1);
      return () => value;
    }
    if (!/^[A-Z_]/.test(token)) fail('#FORMULA!');
    if (tokens[at] === '(') {
      const operation = Object.hasOwn(operations, token) ? operations[token] : fail('#FORMULA!');
      const args: ((values: Values) => number[])[] = [];
      do {
        at++;
        args.push(argument(depth + 1));
      } while (tokens[at] === ',');
      take(')');
      return (values) => finite(operation(args.flatMap((arg) => arg(values))));
    }
    reference(token);
    references.add(token);
    count(1);
    return Object.assign((values: Values) => numbers(values.get(token), true)[0], { key: token });
  }
  // A range is only meaningful as a function argument.
  function argument(depth: number): (values: Values) => number[] {
    if (tokens[at + 1] !== ':') {
      const run = sum(depth);
      const key = run.key;
      return key ? (values) => numbers(values.get(key)) : (values) => [run(values)];
    }
    const first = reference(take());
    take(':');
    const last = reference(take());
    const span = (from: number, to: number) =>
      Array.from({ length: Math.abs(to - from) + 1 }, (_, index) => Math.min(from, to) + index);
    const rows = span(first.row, last.row);
    const columns = span(first.column, last.column);
    count(rows.length * columns.length);
    const keys = rows.flatMap((row) => columns.map((column) => address(row, column)));
    for (const key of keys) references.add(key);
    return (values) => keys.flatMap((key) => numbers(values.get(key)));
  }

  const root = sum(0);
  if (at < tokens.length) fail('#FORMULA!');
  const key = root.key;
  // A formula that is a single reference shows the referenced cell as it is, text included.
  return { run: key ? (values) => values.get(key) ?? '' : root, references, size };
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
    const parsed = attempt(() => formula(raw, sheet, Math.min(argumentBudget, maxRows * maxColumns)));
    if ('error' in parsed) values.set(key, parsed);
    else {
      argumentBudget -= parsed.size;
      formulas.set(key, parsed);
    }
  }

  // Resolve each formula after its dependencies. The unresolved graph consists
  // of cycles and formulas that depend on a cycle.
  const dependents = new Map<string, string[]>();
  const pending = new Map<string, number>();
  const ready: string[] = [];
  for (const [key, parsed] of formulas) {
    let dependencies = 0;
    for (const reference of parsed.references) {
      if (!formulas.has(reference)) continue;
      dependencies++;
      const followers = dependents.get(reference);
      if (followers) followers.push(key);
      else dependents.set(reference, [key]);
    }
    if (dependencies) pending.set(key, dependencies);
    else ready.push(key);
  }
  for (const key of ready) {
    const parsed = formulas.get(key)!;
    values.set(key, attempt(() => parsed.run(values)));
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
