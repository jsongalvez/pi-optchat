// The test loader: Node's built-in type stripping for every .ts file (in-process, no transpiler
// service to start per file process), with esbuild only for files whose syntax stripping cannot
// erase (parameter properties). tsx's loader checked the whole module graph in every one of the
// suite's per-file processes, which cost more CPU than the tests in small files; this hook leaves
// .js (and node_modules) to Node untouched. esbuild is already in the tree as tsx's transpiler, so
// it is required lazily, only when a file actually needs it.
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module';

const require = createRequire(import.meta.url);
let transformSync: ((code: string, options: { loader: 'ts'; format: 'esm'; target: 'esnext' }) => { code: string }) | undefined;

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.ts') || url.includes('node_modules')) return nextLoad(url, context);
    const loaded = nextLoad(url, context);
    const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
    try {
      return { ...loaded, source: stripTypeScriptTypes(source) };
    } catch {
      const transform = transformSync ??= require('esbuild').transformSync;
      return { ...loaded, source: transform(source, { loader: 'ts', format: 'esm', target: 'esnext' }).code };
    }
  },
});
