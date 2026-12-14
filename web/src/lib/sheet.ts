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
type Operation = 'SUM' | 'AVERAGE' | 'MIN' | 'MAX' | 'COUNT';
type Node =
  | { kind: 'number'; value: number }
  | { kind: 'cell'; key: string }
  | { kind: 'negate'; operand: Node }
  | { kind: 'binary'; operator: '+' | '-' | '*' | '/'; left: Node; right: Node }
  | { kind: 'call'; operation: Operation; args: Argument[] };
// A range is only meaningful as a function argument.
type Argument = Node | { kind: 'range'; keys: string[] };
type Formula = { root: Node; references: Set<string>; size: number };
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const tokenPattern = /(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|[A-Z_][A-Z0-9_]*|[-+*/(),:]|\S/g;
const operations = new Set<string>(['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT']);
const maxNesting = 64;

function formula(source: string, sheet: Sheet, budget: number): Formula | CellError {
  const tokens = source.slice(1).toUpperCase().match(tokenPattern) ?? [];
  const references = new Set<string>();
  let at = 0;
  let size = 0;
  function fail(error: CellError): never {
    throw error;
  }
  const take = (expected?: string): string => {
    const token = tokens[at];
    if (token === undefined || (expected !== undefined && token !== expected)) fail('#FORMULA!');
    at++;
    return token;
  };
  const count = (terms: number) => {
    size += terms;
    if (size > budget) fail('#NUM!');
  };
  const reference = (name: string) => {
    if (!addressPattern.test(name)) fail('#FORMULA!');
    const cell = coordinates(name, sheet);
    return cell ?? fail('#REF!');
  };

  function sum(depth: number): Node {
    let left = product(depth);
    while (tokens[at] === '+' || tokens[at] === '-') {
      const operator = take() as '+' | '-';
      left = { kind: 'binary', operator, left, right: product(depth) };
    }
    return left;
  }
  function product(depth: number): Node {
    let left = unary(depth);
    while (tokens[at] === '*' || tokens[at] === '/') {
      const operator = take() as '*' | '/';
      left = { kind: 'binary', operator, left, right: unary(depth) };
    }
    return left;
  }
  function unary(depth: number): Node {
    if (depth > maxNesting) fail('#FORMULA!');
    if (tokens[at] === '-') { take(); return { kind: 'negate', operand: unary(depth + 1) }; }
    if (tokens[at] === '+') { take(); return unary(depth + 1); }
    return primary(depth);
  }
  function primary(depth: number): Node {
    const token = take();
    if (token === '(') {
      const inner = sum(depth + 1);
      take(')');
      return inner;
    }
    if (/^[\d.]/.test(token)) {
      const value = Number(token);
      if (!Number.isFinite(value)) fail('#NUM!');
      count(1);
      return { kind: 'number', value };
    }
    if (!/^[A-Z_]/.test(token)) fail('#FORMULA!');
    if (tokens[at] === '(') {
      if (!operations.has(token)) fail('#FORMULA!');
      take('(');
      const args = [argument(depth + 1)];
      while (tokens[at] === ',') { take(); args.push(argument(depth + 1)); }
      take(')');
      return { kind: 'call', operation: token as Operation, args };
    }
    reference(token);
    references.add(token);
    count(1);
    return { kind: 'cell', key: token };
  }
  function argument(depth: number): Argument {
    if (tokens[at + 1] !== ':') return sum(depth);
    const first = reference(take());
    take(':');
    const last = reference(take());
    count((Math.abs(first.row - last.row) + 1) * (Math.abs(first.column - last.column) + 1));
    const keys: string[] = [];
    for (let row = Math.min(first.row, last.row); row <= Math.max(first.row, last.row); row++) {
      for (let column = Math.min(first.column, last.column); column <= Math.max(first.column, last.column); column++) {
        keys.push(address(row, column));
        references.add(address(row, column));
      }
    }
    return { kind: 'range', keys };
  }

  try {
    const root = sum(0);
    if (at < tokens.length) fail('#FORMULA!');
    return { root, references, size };
  } catch (error) {
    if (typeof error === 'string') return error as CellError;
    throw error;
  }
}

function toNumber(value: Value | undefined): number | { error: CellError } {
  if (typeof value !== 'string') return value ?? 0;
  const text = value.trim();
  if (!text) return 0;
  const number = Number(text);
  return numeric.test(text) && Number.isFinite(number) ? number : { error: '#VALUE!' };
}

function aggregate(operation: Operation, args: Argument[], values: Map<string, Value>): number | { error: CellError } {
  const numbers: number[] = [];
  for (const arg of args) {
    const items = arg.kind === 'range' ? arg.keys.map((key) => values.get(key))
      : arg.kind === 'cell' ? [values.get(arg.key)] : [compute(arg, values)];
    for (const value of items) {
      if (typeof value === 'object') return value;
      if (typeof value === 'number') {
        numbers.push(value);
      } else if (value !== undefined && numeric.test(value.trim())) {
        const number = Number(value);
        if (Number.isFinite(number)) numbers.push(number);
      }
    }
  }
  const sum = () => numbers.reduce((total, value) => total + value, 0);
  switch (operation) {
    case 'COUNT': return numbers.length;
    case 'MIN': return numbers.reduce((min, value) => Math.min(min, value), numbers[0] ?? 0);
    case 'MAX': return numbers.reduce((max, value) => Math.max(max, value), numbers[0] ?? 0);
    case 'SUM': return sum();
    case 'AVERAGE': return numbers.length ? sum() / numbers.length : { error: '#DIV/0!' };
  }
}

function compute(node: Node, values: Map<string, Value>): number | { error: CellError } {
  let result: number;
  switch (node.kind) {
    case 'number': return node.value;
    case 'cell': return toNumber(values.get(node.key));
    case 'call': {
      const value = aggregate(node.operation, node.args, values);
      if (typeof value === 'object') return value;
      result = value;
      break;
    }
    case 'negate': {
      const value = compute(node.operand, values);
      if (typeof value === 'object') return value;
      result = -value;
      break;
    }
    case 'binary': {
      const left = compute(node.left, values);
      if (typeof left === 'object') return left;
      const right = compute(node.right, values);
      if (typeof right === 'object') return right;
      if (node.operator === '/' && right === 0) return { error: '#DIV/0!' };
      result = node.operator === '+' ? left + right : node.operator === '-' ? left - right
        : node.operator === '*' ? left * right : left / right;
      break;
    }
  }
  return Number.isFinite(result) ? result : { error: '#NUM!' };
}

// A formula that is a single reference shows the referenced cell as it is, text included.
function result(parsed: Formula, values: Map<string, Value>): Value {
  return parsed.root.kind === 'cell' ? values.get(parsed.root.key) ?? '' : compute(parsed.root, values);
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
    let dependencies: Set<string> | undefined;
    for (const arg of parsed.references) {
      if (!formulas.has(arg)) continue;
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
    values.set(key, result(formulas.get(key)!, values));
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
