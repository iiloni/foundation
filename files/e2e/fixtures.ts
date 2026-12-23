import {
  type BrowserContext,
  test as base,
  type Page,
  type Request,
  type Response,
} from '@playwright/test';

export type * from '@playwright/test';
export { expect } from '@playwright/test';

// The app retries its own data requests.
const dataRequests = new Set(['fetch', 'xhr', 'eventsource', 'websocket']);

type Load = { dropped?: 'document' | 'asset' };

// Long enough for Chromium to commit its error page on a busy host, short enough that a
// recovery waiting on one that never comes still beats the test's own wait.
const SETTLE_MS = 10_000;

/**
 * Docker adding or removing another stack's network changes the host's addresses.
 * Chromium drops in-flight requests together. A lost document rejects goto, but a
 * lost module lets it resolve with a blank page: even the error UI needs those imports.
 */
function recoverLoads(page: Page) {
  // Each load under way, the test's and a recovery's, has its own state, so neither
  // finishing clears the other's.
  const loads = new Set<Load>();
  // Counts the loads tests start, so a recovery can tell one has overtaken it.
  let testLoads = 0;
  // One recovery at a time, so one never reloads over another. A drop outside any load
  // while it runs queues one more after it.
  let recovering: { again?: Request } | undefined;

  // Chromium can commit its error page *after* goto rejects, interrupting an
  // immediate retry. Wait for it before issuing another navigation.
  const errorPage = (timeout?: number) =>
    page.waitForURL('chrome-error://chromewebdata/', { timeout });

  const stranded = async () =>
    page.url().startsWith('chrome-error://') ||
    page
      .evaluate(() => navigator.onLine && !!document.querySelector('#root:empty'))
      .catch(() => false);

  page.on('requestfailed', (request) => {
    if (
      request.failure()?.errorText !== 'net::ERR_NETWORK_CHANGED' ||
      dataRequests.has(request.resourceType()) ||
      request.frame() !== page.mainFrame()
    )
      return;

    if (loads.size) {
      for (const load of loads)
        if (request.isNavigationRequest()) load.dropped = 'document';
        else load.dropped ??= 'asset';
      return;
    }
    if (recovering) recovering.again = request;
    else recover(request);
  });

  // A startup import can outlast the load event. Also cover full loads the app
  // starts itself (e.g. sign-in). Never restart a running app under a test.
  function recover(cause: Request) {
    const state: { again?: Request } = {};
    recovering = state;
    // The test never called this load, so its errors are not the test's: an aborted
    // recovery is left to the test's own wait. Thrown from a listener, it would end the
    // test at whatever line it had reached.
    restart(cause)
      .catch(() => {})
      .finally(() => {
        recovering = undefined;
        if (state.again && !page.isClosed()) recover(state.again);
      });
  }

  async function restart(cause: Request) {
    if (cause.isNavigationRequest() && cause.method() !== 'GET') return;
    const started = testLoads;
    const overtaken = () => page.isClosed() || testLoads !== started;
    let settle = cause.isNavigationRequest();
    for (let attempt = 1; attempt <= 3 && !overtaken(); attempt++) {
      if (settle) await errorPage(SETTLE_MS).catch(() => {});
      if (overtaken() || !(await stranded()) || overtaken()) return;
      const load: Load = {};
      loads.add(load);
      try {
        await reload();
        if (!load.dropped) return;
        settle = false;
      } catch {
        // Dropped again, aborted by the error page or replaced by the test's own load.
        settle = true;
      } finally {
        loads.delete(load);
      }
    }
  }

  async function load(navigate: () => Promise<Response | null>) {
    testLoads++;
    for (let attempt = 1; ; attempt++) {
      const state: Load = {};
      loads.add(state);
      try {
        let response: Response | null;
        try {
          response = await navigate();
        } catch (error) {
          if (state.dropped !== 'document' || attempt === 3) throw error;
          await errorPage();
          continue;
        }
        if (!state.dropped) return response;
        if (attempt === 3)
          throw new Error('App load dropped three times by net::ERR_NETWORK_CHANGED');
      } finally {
        loads.delete(state);
      }
    }
  }

  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  page.goto = (...args) => load(() => goto(...args));
  page.reload = (...args) => load(() => reload(...args));
}

// Include the extra tabs and separate devices tests create with browser.newContext().
export const test = base.extend({
  browser: async ({ browser }, use) => {
    const watch = (context: BrowserContext) => context.on('page', recoverLoads);
    if (browser.browserType().name() === 'chromium') browser.on('context', watch);
    await use(browser);
    browser.off('context', watch);
  },
});
