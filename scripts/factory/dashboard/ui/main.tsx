/**
 * The page's entry: it reads the boot block the server rendered into the page
 * (the page's settings and the first views), applies the theme before the
 * first paint, and starts the app.
 */
import { render } from 'preact';
import { App, savedTheme } from './app.tsx';
import { setProject } from './api.ts';
import type { Boot } from './data.ts';
import './style.css';
import './tasks.css';

const boot = JSON.parse(document.getElementById('boot')!.textContent!) as Boot;
setProject(boot.config.project);
document.documentElement.dataset.theme = savedTheme();
render(<App boot={boot} />, document.getElementById('app')!);
