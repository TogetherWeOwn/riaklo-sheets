import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const types = { '.html': 'Text', '.wasm': 'CompiledWasm' };

export async function webWorkerModules(bundle) {
  const imported = (await readdir(bundle)).flatMap(name => {
    const type = types[name.slice(name.lastIndexOf('.'))];
    return type ? [{ type, path: resolve(bundle, name) }] : [];
  });
  return [{ type: 'ESModule', path: resolve(bundle, 'worker.js') }, ...imported];
}
