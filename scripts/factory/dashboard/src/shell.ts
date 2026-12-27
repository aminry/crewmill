/**
 * The page's HTML: the app's shell, with the page's settings and the first
 * views' data in a JSON block, so the first paint needs no second request.
 * The app (`ui/`) renders everything else.
 */
import type { Boot } from '../ui/data.ts';

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const esc = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]!);

/**
 * JSON that is safe inside a `<script>` element: nothing in it can close the
 * element or start a comment, and the line separators JavaScript once read as
 * line ends are escaped too.
 */
export function scriptJson(value: unknown) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderShell(boot: Boot, assetVersion: string) {
  const v = esc(assetVersion);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1b1e29" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="referrer" content="no-referrer">
<title>${esc(boot.config.name)}</title>
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/assets/icon-180.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="apple-mobile-web-app-title" content="Factory">
<link rel="preload" href="/fonts/display.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/inter-tight.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/app.css?v=${v}">
<script type="module" src="/assets/app.js?v=${v}"></script>
</head>
<body>
<script type="application/json" id="boot">${scriptJson(boot)}</script>
<div id="app"></div>
<noscript><p>The dashboard needs JavaScript.</p></noscript>
</body>
</html>
`;
}
