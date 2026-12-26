import { build } from 'esbuild';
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
  '/': ['text/html', readFileSync('index.html')],
  '/style.css': ['text/css', readFileSync('style.css')],
  '/app.js': ['application/javascript', bundle.outputFiles[0].contents],
};
createServer((req, res) => {
  const file = files[req.url];
  if (!file) return res.writeHead(404).end();
  res
    .writeHead(200, {
      'Content-Type': file[0] + '; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'",
    })
    .end(file[1]);
}).listen(4350, '127.0.0.1', () =>
  globalThis.console.log('http://127.0.0.1:4350'),
);
