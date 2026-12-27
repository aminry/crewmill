import { build } from 'esbuild-wasm';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
globalThis.process.chdir(import.meta.dirname);
const bundle = await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['app.jsx'],
  bundle: true,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  minify: true,
  write: false,
});
globalThis.console.log(bundle.outputFiles[0].contents.length, 'bytes');
const files = {
  __proto__: null,
  '/': ['text/html', readFileSync('index.html')],
  '/style.css': ['text/css', readFileSync('style.css')],
  '/app.js': ['application/javascript', bundle.outputFiles[0].contents],
};
createServer((req, res) => {
  if (!['GET', 'HEAD'].includes(req.method))
    return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
  const file = files[req.url];
  if (!file) return res.writeHead(404).end();
  res
    .writeHead(200, {
      'Content-Type': file[0] + '; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'",
    })
    .end(file[1]);
}).listen(4350, '127.0.0.1', () =>
  globalThis.console.log('http://127.0.0.1:4350'),
);
