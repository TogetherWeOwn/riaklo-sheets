import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

export function crateResults(cells) {
  const output = execFileSync('cargo', [
    'run', '--quiet', '--locked', '--package', 'sheet-formulas', '--example', 'evaluate_sheets'
  ], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    input: Object.entries(cells).map(([key, input]) => ['sheet', key, input].join('\t')).join('\n')
  });
  const results = output.trimEnd().split('\n').map(line => line.split('\t'));
  return new Map(results
    .filter(([, key]) => cells[key].startsWith('='))
    .map(([, key, type, value]) => [key, type === 'error' ? { error: value } : value]));
}
