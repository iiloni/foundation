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
const POLL_MS = 100;

// Starting or stopping a stack changes the network again and again for several seconds, so
// attempts are limited by time: a count can run out within one burst. The longest burst seen on
// a busy host took 17 s.
const GIVE_UP_MS = 20_000;
const RETRY_PAUSE_MS = 500;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Set on each document's window: whether anything has been pressed, typed, pointed at or
// scrolled there. navigator.userActivation cannot say, since Playwright's evaluate counts as a
// gesture.
const TOUCHED = '__e2eTouched';

function watchInput(key: string) {
  const flags = window as unknown as Record<string, boolean>;
  flags[key] = false;
  const touched = (event: Event) => {
    // Chromium sends a new page a move of its own, at the corner where the mouse starts.
    if (event instanceof PointerEvent && event.type === 'pointermove')
      if (!event.clientX && !event.clientY) return;
    flags[key] = true;
  };
  for (const type of ['pointerdown', 'pointermove', 'touchstart', 'wheel', 'keydown', 'input'])
    window.addEventListener(type, touched, { capture: true, passive: true });
}

/**
 * Docker adding or removing another stack's network changes the host's addresses.
 * Chromium drops in-flight requests together. A lost document rejects goto, but a
 * lost module lets it resolve with a blank page: even the error UI needs those imports.
 * Once the app has started, losing a lazy module leaves its error screen instead. That is
 * restarted too, unless the test has already acted in the page: a reload would undo what it
 * did and fail it somewhere less clear than on the error screen.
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
  // What the page's current document asked for and lost to a network change, and its modules that
  // failed for any reason. An import that fails names the module it asked for, not the one that
  // was lost, and the browser asks only once for a module that several import: its requests
  // cannot say which imports it breaks. Without another failure, though, it was a lost one.
  let asked = new WeakSet<Request>();
  const lost = new Set<string>();
  let failures: { url: string; error: string; dropped: boolean }[] = [];

  // Chromium can commit its error page *after* goto rejects, interrupting an
  // immediate retry. Wait for it before issuing another navigation. Counted, since the
  // page may still be on the error page of the attempt before.
  let errorPages = 0;
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() && frame.url().startsWith('chrome-error://')) errorPages++;
  });
  const errorPageAfter = async (seen: number) => {
    const deadline = Date.now() + SETTLE_MS;
    while (errorPages === seen && !page.isClosed() && Date.now() < deadline) await pause(POLL_MS);
  };

  // The browser's error page, a blank page, or the app's own error screen for a lost module.
  // That screen stands alone in #root, where a running app also has its toasts, and shows
  // Chromium's message. A module that failed for another reason is not a lost one.
  const stranded = async () => {
    if (page.url().startsWith('chrome-error://')) return true;
    if (!lost.size) return false;
    const root = await page
      .evaluate((key) => {
        const root = document.querySelector<HTMLElement>('#root');
        if (!root || !navigator.onLine) return;
        const untouched = (window as unknown as Record<string, unknown>)[key] === false;
        return {
          blank: root.matches(':empty'),
          error: untouched && root.childElementCount === 1 ? root.innerText : '',
        };
      }, TOUCHED)
      .catch(() => undefined);
    if (!root) return false;
    const failed = root.error.match(/Failed to fetch dynamically imported module: (\S+)/)?.[1];
    if (root.blank || !failed) return root.blank;
    return lost.has(failed) || (failures.length > 0 && failures.every(({ dropped }) => dropped));
  };

  page.on('request', (request) => {
    if (request.frame() !== page.mainFrame()) return;
    if (request.isNavigationRequest()) {
      asked = new WeakSet();
      lost.clear();
      failures = [];
    }
    asked.add(request);
  });

  // A module that is missing or broken on the server. A missing one can come back as a page.
  page.on('response', (response) => {
    const request = response.request();
    if (request.resourceType() !== 'script' || !asked.has(request)) return;
    const type = response.headers()['content-type'] ?? 'no content type';
    if (response.status() >= 400 || (response.status() === 200 && !type.includes('javascript')))
      failures.push({ url: request.url(), error: `${response.status()} ${type}`, dropped: false });
  });

  page.on('requestfailed', (request) => {
    if (dataRequests.has(request.resourceType()) || request.frame() !== page.mainFrame()) return;
    const error = request.failure()?.errorText ?? 'unknown';
    const dropped = error === 'net::ERR_NETWORK_CHANGED';
    // The document before this one can still report what it lost.
    if (asked.has(request)) {
      if (dropped) lost.add(request.url());
      if (request.resourceType() === 'script')
        failures.push({ url: request.url(), error, dropped });
    }
    if (!dropped) return;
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

  // For a test that then fails on what the page lost.
  async function report() {
    if (page.isClosed() || !failures.length) return;
    const body = failures.map(({ url, error }) => `${error} ${url}`).join('\n');
    await base.info().attach('modules lost without a reload', { body, contentType: 'text/plain' });
  }

  async function restart(cause: Request) {
    if (cause.isNavigationRequest() && cause.method() !== 'GET') return;
    const started = testLoads;
    const overtaken = () => page.isClosed() || testLoads !== started;
    const giveUp = Date.now() + GIVE_UP_MS;
    // The error page of the load that was lost may be here already.
    let seen = page.url().startsWith('chrome-error://') ? -1 : errorPages;
    let settle = cause.isNavigationRequest();
    while (!overtaken() && Date.now() < giveUp) {
      if (settle) await errorPageAfter(seen);
      // A lost module strands the page only once the app has drawn its error screen. Its router
      // may first reload by itself, and draw it when that load loses the module too.
      const deadline = Date.now() + SETTLE_MS;
      while (!overtaken() && !(await stranded())) {
        if (Date.now() > deadline) return await report();
        await pause(POLL_MS);
      }
      if (overtaken()) return;
      // This reload also answers the drops so far.
      if (recovering) recovering.again = undefined;
      const load: Load = {};
      loads.add(load);
      seen = errorPages;
      try {
        await reload();
        if (!load.dropped) return;
        settle = false;
      } catch {
        // Dropped again, aborted by the error page or replaced by the test's own load.
        settle = load.dropped === 'document';
      } finally {
        loads.delete(load);
      }
      await pause(RETRY_PAUSE_MS);
    }
  }

  async function load(navigate: () => Promise<Response | null>) {
    testLoads++;
    // Under way until it returns, pauses included, so no recovery reloads over it.
    const state: Load = {};
    // Set by the listener above, which TypeScript cannot see.
    const dropped = () => state.dropped;
    loads.add(state);
    let giveUp: number | undefined;
    // Whether an attempt loaded a document, but not all that it asked for.
    let partial = false;
    // Outlasting a burst takes none of the test's own time: its limit moves by what that took.
    let extend = (_ms: number) => {};
    try {
      for (let attempt = 1; ; attempt++) {
        state.dropped = undefined;
        const seen = errorPages;
        let failure: unknown;
        try {
          let response = await navigate();
          // Going again to the address of the document that is there only moves to its fragment,
          // when it has one, and answers null. What that document lost stays lost.
          if (!response && partial) response = await reload();
          if (!dropped()) return response;
          if (response) partial = true;
        } catch (error) {
          if (dropped() !== 'document') throw error;
          failure = error;
        }
        if (giveUp === undefined) {
          giveUp = Date.now() + GIVE_UP_MS;
          // Kept, since the test can end before this load does.
          const info = base.info();
          extend = (ms) => info.setTimeout(info.timeout + ms);
          extend(GIVE_UP_MS);
        } else if (Date.now() > giveUp)
          throw new Error(
            `App load still dropped by net::ERR_NETWORK_CHANGED after ${GIVE_UP_MS / 1000} s (${attempt} attempts)`,
            { cause: failure },
          );
        if (failure) await errorPageAfter(seen);
        await pause(RETRY_PAUSE_MS);
      }
    } finally {
      loads.delete(state);
      if (giveUp !== undefined) extend(-Math.max(0, giveUp - Date.now()));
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
    const watch = (context: BrowserContext) => {
      context.on('page', recoverLoads);
      // Without it a page counts as touched. It fails only if the context is already closing.
      context.addInitScript(watchInput, TOUCHED).catch(() => {});
    };
    if (browser.browserType().name() === 'chromium') browser.on('context', watch);
    await use(browser);
    browser.off('context', watch);
  },
});
