import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const folder = root + 'target/wasm32-unknown-unknown/grid/';

export function buildFormulas() {
  execFileSync('cargo', [
    'build', '--quiet', '--locked', '--package', 'sheet-formulas-wasm', '--profile', 'grid',
    '--target', 'wasm32-unknown-unknown', '--target-dir', 'target'
  ], { cwd: root, stdio: 'inherit' });
  return folder + 'sheet_formulas_wasm.wasm';
}

// List this after sveltekit(). Its adapter has to see the Worker's import first.
export function formulasWasm(): Plugin {
  let file: string | undefined;
  return {
    name: 'formulas-wasm',
    enforce: 'pre',
    config: () => ({ server: { fs: { allow: [folder] } } }),
    resolveId: {
      filter: { id: /^#formulas\.wasm(\?url)?$/ },
      handler(id) {
        file ??= buildFormulas();
        if (id.endsWith('?url')) return file + '?url';
        // A Worker imports a .wasm file as a module. A browser has to download and compile it.
        return this.environment.config.consumer === 'client' ? file + '?source' : file;
      }
    }
  };
}
