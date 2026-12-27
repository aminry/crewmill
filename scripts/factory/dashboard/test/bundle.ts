// The app's bundle, built once per test file that serves the dashboard.
import { bundleUi } from '../src/bundle.ts';

export const bundle = await bundleUi();
