/**
 * The page's script and style sheet, bundled in memory from `ui/` when the
 * server starts: the release ships the sources, so there is no built file to
 * go stale or to forget in a package. esbuild keeps only the Preact runtime,
 * the icons the components import and the components themselves.
 *
 * It is esbuild's WebAssembly build: the same bundler with no native binary
 * and no install script, so an install that runs no scripts (an installation's
 * `pnpm install --ignore-scripts`, or a package manager that refuses
 * dependencies' build scripts) has a working bundler on any platform.
 */
import { build } from 'esbuild-wasm';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export interface Bundle {
  js: Buffer;
  css: Buffer;
  /** A digest of both, so a new build is never served from a stale cache. */
  version: string;
}

const UI = join(import.meta.dirname, '..', 'ui');

/** Bundles `ui/main.tsx` and the CSS it imports. */
export async function bundleUi(): Promise<Bundle> {
  const result = await build({
    absWorkingDir: UI,
    entryPoints: ['main.tsx'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022', 'safari16'],
    jsx: 'automatic',
    jsxImportSource: 'preact',
    minify: true,
    legalComments: 'none',
    // The server serves the fonts; the style sheet only names them.
    external: ['/fonts/*'],
    outdir: 'out',
    write: false,
    logLevel: 'silent',
  });
  const output = (ext: string) => {
    const file = result.outputFiles.find((one) => one.path.endsWith(ext));
    if (!file) throw new Error(`the dashboard bundle has no ${ext} file`);
    return Buffer.from(file.contents);
  };
  const js = output('.js');
  const css = output('.css');
  return {
    js,
    css,
    version: createHash('sha256')
      .update(js)
      .update(css)
      .digest('hex')
      .slice(0, 12),
  };
}
