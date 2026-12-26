import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page, test as shared } from '../../files/e2e/fixtures.ts';

export * from '../../files/e2e/fixtures.ts';

// As in the apps' own tests.
export const APP_LOAD_TIMEOUT = 30_000;

const files = new URL('./app/', import.meta.url);

/** Serves the page in `app/` on a free port, and answers every unknown address with it. */
async function serveApp() {
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url!, 'http://localhost');
    const script = /^\/src\/[\w/]+\.js$/.test(pathname);
    const body = await readFile(new URL(script ? `.${pathname}` : 'index.html', files)).catch(
      () => undefined,
    );
    if (!body) return response.writeHead(404).end();
    response
      .writeHead(200, {
        'content-type': script ? 'text/javascript' : 'text/html',
        'cache-control': 'no-cache',
      })
      .end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

/** The shared fixture, with a small static page in place of an app. */
export const test = shared.extend<object, { appUrl: string }>({
  appUrl: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures it needs from here.
    async ({}, use) => {
      const app = await serveApp();
      await use(app.url);
      await app.close();
    },
    { scope: 'worker' },
  ],
  baseURL: ({ appUrl }, use) => use(appUrl),
});

/** Leaves the page on the running app, as signing up does in the apps' tests. */
export async function openApp(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Home' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
}
