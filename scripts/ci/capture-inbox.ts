import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { writeFixture } from '../factory/dashboard/fixture.ts';
import { bundleUi } from '../factory/dashboard/src/bundle.ts';
import { createDashboard } from '../factory/dashboard/src/http.ts';
import { Store } from '../factory/dashboard/src/store.ts';
import { NOW } from '../factory/dashboard/test/fixtures/tonight.ts';

const dir = join(process.env.FACTORY_SCRATCH!, 'tonight');
mkdirSync(dir, { recursive: true });
writeFixture(dir, false, 'tonight');
const dashboard = createDashboard({
  store: new Store({
    statePath: join(dir, 'state.json'),
    logPath: join(dir, 'events.jsonl'),
    timeZone: 'America/Los_Angeles',
    now: () => NOW,
  }),
  access: { localPort: 0 },
  publicDir: join(import.meta.dirname, '../factory/dashboard/public'),
  // The server imports shared helpers from its own ui/ in Node.
  // Only the browser bundler may read the untrusted sibling tree.
  bundle: await bundleUi(
    join(import.meta.dirname, '../factory/dashboard/candidate-ui'),
  ),
  pollMs: 100,
});
const browser = await chromium.launch();
try {
  const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
  const origin = 'http://127.0.0.1:' + local;
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    locale: 'en-US',
    timezoneId: 'America/Los_Angeles',
    serviceWorkers: 'block',
  });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + '/#inbox', { waitUntil: 'domcontentloaded' });
  const ask = page.locator('main article.ask').first();
  const visible = await ask.waitFor({ state: 'visible', timeout: 5000 }).then(
    () => true,
    () => false,
  );
  const png = await page.screenshot({ animations: 'disabled', timeout: 10000 });
  process.stdout.write(
    JSON.stringify({ visible, png: png.toString('base64') }),
  );
} finally {
  await browser.close();
  await dashboard.close();
}
