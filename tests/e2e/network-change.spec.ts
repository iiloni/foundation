import { APP_LOAD_TIMEOUT, expect, openApp, type Page, type Route, test } from './app.ts';

// Playwright cannot abort with NetworkChanged. Drop the real request, check the
// Chromium error, and substitute only its reported reason for the fixture. Other
// failures, such as an aborted navigation, reach the fixture as they are.
function simulateNetworkChange(page: Page, path: string) {
  const failures: string[] = [];
  page.prependListener('requestfailed', (request) => {
    if (new URL(request.url()).pathname !== path) return;
    const { errorText } = request.failure()!;
    failures.push(errorText);
    if (errorText === 'net::ERR_INTERNET_DISCONNECTED')
      request.failure = () => ({ errorText: 'net::ERR_NETWORK_CHANGED' });
  });
  return failures;
}

for (const path of ['/src/main.js', '/settings/account']) {
  test(`a raw goto recovers when a network change drops ${path}`, async ({ page }) => {
    await openApp(page);
    const failures = simulateNetworkChange(page, path);
    // A one-shot route disables interception mid-load, which can strand another
    // import in Chromium and prevent the first goto from reaching 'load'.
    await page.route(`**${path}`, (route) =>
      failures.length ? route.continue() : route.abort('internetdisconnected'),
    );
    await page.goto('/settings/account');
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
  });
}

// Going to the address of the page that is open only moves to its fragment.
test('a raw goto to an address with a fragment loads again after a network change', async ({
  page,
}) => {
  await openApp(page);
  const failures = simulateNetworkChange(page, '/src/main.js');
  await page.route('**/src/main.js', (route) =>
    failures.length ? route.continue() : route.abort('internetdisconnected'),
  );
  await page.goto('/capture#url=https%3A%2F%2Fexample.com%2F');
  await expect(page.locator('main').getByLabel('URL', { exact: true })).toHaveValue(
    'https://example.com/',
    { timeout: APP_LOAD_TIMEOUT },
  );
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

test('a late startup import can still restart a blank tab after load', async ({ context }) => {
  const tab = await context.newPage();
  const failures = simulateNetworkChange(tab, '/late.js');
  let loads = 0;
  await tab.route('**/late', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: ++loads === 1 ? '<div id="root"></div>' : '<div id="root">Recovered</div>',
    }),
  );
  await tab.route('**/late.js', (route) => route.abort('internetdisconnected'));
  await tab.goto('/late');
  await tab.evaluate(() => {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = '/late.js';
    document.head.append(script);
  });
  await expect(tab.locator('#root')).toHaveText('Recovered');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

/** Counts the documents the page asks for from here on. */
function countLoads(page: Page) {
  let loads = 0;
  page.on('request', (request) => {
    if (request.isNavigationRequest()) loads++;
  });
  return () => loads;
}

test('a dropped data request and a deliberately disconnected script leave the load alone', async ({
  page,
}) => {
  const failures = simulateNetworkChange(page, '/api/probe');
  let loads = 0;
  await page.route('**/probe', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<div id="root">${++loads}</div>
      <script>
        const xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/probe', false);
        try { xhr.send() } catch {}
      </script>
      <script src="/offline.js"></script>`,
    }),
  );
  await page.route('**/api/probe', (route) => route.abort('internetdisconnected'));
  await page.route('**/offline.js', (route) => route.abort('internetdisconnected'));
  await page.goto('/probe');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
  expect(loads).toBe(1);
});

test('a full load started by the app recovers a dropped document', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/next');
  await page.route('**/start', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<a href="/next">Next</a>' }),
  );
  await page.route('**/next', (route) =>
    failures.length
      ? route.fulfill({ contentType: 'text/html', body: 'Recovered' })
      : route.abort('internetdisconnected'),
  );
  await page.goto('/start');
  await page.getByRole('link', { name: 'Next' }).click();
  await expect(page.locator('body')).toHaveText('Recovered');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

// The fixture restarts this load itself, outside any test call: its errors must never
// reach the test, which only waits for the page.
test('an aborted recovery reload is retried rather than failing the test', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/next');
  let loads = 0;
  await page.route('**/start', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<a href="/next">Next</a>' }),
  );
  await page.route('**/next', (route) => {
    if (++loads === 1) return route.abort('internetdisconnected');
    if (loads === 2) return route.abort('aborted');
    return route.fulfill({ contentType: 'text/html', body: 'Recovered' });
  });
  await page.goto('/start');
  await page.getByRole('link', { name: 'Next' }).click();
  await expect(page.locator('body')).toHaveText('Recovered');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED', 'net::ERR_ABORTED']);
});

test('a goto the test starts takes over from a recovery under way', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/next');
  const moduleFailures = simulateNetworkChange(page, '/other.js');
  let nextLoads = 0;
  let otherLoads = 0;
  let recovering!: () => void;
  const recoveryStarted = new Promise<void>((resolve) => {
    recovering = resolve;
  });
  await page.route('**/start', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<a href="/next">Next</a>' }),
  );
  // Hold the recovery's reload until the test's own goto replaces it.
  await page.route('**/next', (route) => {
    if (++nextLoads === 1) return route.abort('internetdisconnected');
    recovering();
  });
  await page.route('**/other', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<div id="root"></div><script type="module" src="/other.js"></script>',
    }),
  );
  // The test's load must still see its own dropped module once the recovery is gone.
  await page.route('**/other.js', (route) =>
    ++otherLoads === 1
      ? route.abort('internetdisconnected')
      : route.fulfill({
          contentType: 'text/javascript',
          body: 'document.querySelector("#root").textContent = "Recovered";',
        }),
  );
  await page.goto('/start');
  await page.getByRole('link', { name: 'Next' }).click();
  await recoveryStarted;
  await page.goto('/other');
  await expect(page.locator('#root')).toHaveText('Recovered');
  expect(otherLoads).toBe(2);
  expect(nextLoads).toBe(2);
  expect(failures[0]).toBe('net::ERR_INTERNET_DISCONNECTED');
  expect(moduleFailures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

// The fixture pauses before it loads the page again. A module lost meanwhile must not start a
// recovery of its own, which would reload over that load.
test('a module dropped between two attempts does not start a second reload', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/first.js');
  const lateFailures = simulateNetworkChange(page, '/late.js');
  await page.route('**/twice', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: failures.length
        ? '<div id="root">Recovered</div>'
        : `<div id="root"></div><script type="module" src="/first.js"></script>
          <script>onload = () => setTimeout(() => import('/late.js').catch(() => {}), 100)</script>`,
    }),
  );
  await page.route('**/*.js', (route) => route.abort('internetdisconnected'));
  const loads = countLoads(page);
  await page.goto('/twice');
  await expect(page.locator('#root')).toHaveText('Recovered');
  // Several of the fixture's looks at the page.
  await page.waitForTimeout(1_000);
  expect(failures).toHaveLength(1);
  expect(lateFailures).toHaveLength(1);
  expect(loads()).toBe(2);
});

/**
 * Drops every request for the path from the first one until `ms` later, as a stack starting on
 * the host does: it changes the network again and again for several seconds.
 */
async function dropFor(page: Page, path: string, ms: number) {
  const failures = simulateNetworkChange(page, path);
  let end: number | undefined;
  await page.route(`**${path}`, (route) => {
    end ??= Date.now() + ms;
    return Date.now() < end ? route.abort('internetdisconnected') : route.fallback();
  });
  return failures;
}

const BURST_MS = 10_000;

for (const path of ['/src/main.js', '/settings/account']) {
  test(`a raw goto outlasts a burst of network changes that keeps dropping ${path}`, async ({
    page,
  }) => {
    await openApp(page);
    const failures = await dropFor(page, path, BURST_MS);
    await page.goto('/settings/account');
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    expect(failures.length).toBeGreaterThan(3);
  });
}

for (const [kind, path] of [
  ['document', '/next'],
  ['module', '/next.js'],
] as const) {
  test(`a full load started by the app outlasts a burst that keeps dropping its ${kind}`, async ({
    page,
  }) => {
    await page.route('**/start', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<a href="/next">Next</a>' }),
    );
    await page.route('**/next', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<div id="root"></div><script type="module" src="/next.js"></script>',
      }),
    );
    await page.route('**/next.js', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: 'document.querySelector("#root").textContent = "Recovered";',
      }),
    );
    const failures = await dropFor(page, path, BURST_MS);
    await page.goto('/start');
    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page.locator('#root')).toHaveText('Recovered', { timeout: APP_LOAD_TIMEOUT });
    expect(failures.length).toBeGreaterThan(3);
  });

  test(`a goto whose ${kind} is always dropped fails before the test runs out of time`, async ({
    page,
  }) => {
    // Less than the fixture keeps trying for, as in a test whose earlier loads took long.
    test.setTimeout(15_000);
    await page.route('**/next', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<div id="root"></div><script type="module" src="/next.js"></script>',
      }),
    );
    const failures = await dropFor(page, path, Number.POSITIVE_INFINITY);
    await expect(page.goto('/next')).rejects.toThrow(
      /^App load still dropped by net::ERR_NETWORK_CHANGED after 20 s \(\d+ attempts\)/,
    );
    expect(failures.length).toBeGreaterThan(3);
    // The time spent trying again is not kept.
    expect(test.info().timeout).toBeLessThan(15_000 + 25_000);
  });
}

/**
 * A page that imports /hidden.js and then /screen.js, which both import /shared.js. The browser
 * asks for that once, for /hidden.js, while a failure names /screen.js. `share` answers it, once
 * /screen.js waits for it too. The first document starts when the test says so, after its load.
 */
async function openSharing(page: Page, share: (route: Route, load: number) => Promise<void>) {
  let load = 0;
  let sharedAsked = Promise.withResolvers<void>();
  let screenWaits = Promise.withResolvers<void>();
  const script = (body: string) => ({ contentType: 'text/javascript', body });
  await page.route('**/sharing', (route) => {
    load++;
    sharedAsked = Promise.withResolvers();
    screenWaits = Promise.withResolvers();
    return route.fulfill({
      contentType: 'text/html',
      body: `<div id="root"><p>Loading</p></div><script type="module">
        const draw = (text) => {
          const main = document.createElement('main');
          main.textContent = text;
          document.querySelector('#root').replaceChildren(main);
        };
        const start = () => {
          import('/hidden.js').catch(() => {});
          import('/screen.js').then(() => draw('Recovered'), (error) => draw(error.message));
        };
        ${load === 1 ? "addEventListener('start', start);" : 'start();'}
      </script>`,
    });
  });
  await page.route('**/hidden.js', (route) => route.fulfill(script("import '/shared.js';")));
  await page.route('**/screen.js', async (route) => {
    await sharedAsked.promise;
    await route.fulfill(script("import '/shared.js'; import '/own.js';"));
  });
  await page.route('**/own.js', async (route) => {
    screenWaits.resolve();
    await route.fulfill(script(''));
  });
  await page.route('**/shared.js', async (route) => {
    sharedAsked.resolve();
    await screenWaits.promise;
    await share(route, load);
  });
  const loads = countLoads(page);
  await page.goto('/sharing');
  return { loads, start: () => page.evaluate(() => void dispatchEvent(new Event('start'))) };
}

const drop = (route: Route) => route.abort('internetdisconnected');
const lostScreen = (page: Page) =>
  page.getByText(/^Failed to fetch dynamically imported module: \S+\/screen\.js$/);

/** The page stays on its error screen for several of the fixture's looks at it. */
async function expectLeftAlone(page: Page, loads: () => number, count: number) {
  await expect(lostScreen(page)).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(lostScreen(page)).toBeVisible();
  expect(loads()).toBe(count);
}

test('a dropped module that a page off screen asked for first restarts the page', async ({
  page,
}) => {
  const failures = simulateNetworkChange(page, '/shared.js');
  const { loads, start } = await openSharing(page, (route, load) =>
    load === 1 ? drop(route) : route.fulfill({ contentType: 'text/javascript', body: '' }),
  );
  await start();
  await expect(page.locator('#root')).toHaveText('Recovered');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
  expect(loads()).toBe(2);
});

test('a dropped shared module leaves a page the test has acted in', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/shared.js');
  const { loads, start } = await openSharing(page, drop);
  await page.getByText('Loading').click();
  await start();
  await expectLeftAlone(page, loads, 1);
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

test('a shared module that is missing after the restart is not tried again', async ({ page }) => {
  simulateNetworkChange(page, '/shared.js');
  const { loads, start } = await openSharing(page, (route, load) =>
    load === 1 ? drop(route) : route.fulfill({ status: 404 }),
  );
  await start();
  await expect.poll(loads).toBe(2);
  await expectLeftAlone(page, loads, 2);
});

for (const [kind, response] of [
  ['missing', { status: 404 }],
  // What a server that answers every unknown address with the app does.
  ['answered with a page', { contentType: 'text/html', body: '<div id="root"></div>' }],
] as const) {
  test(`a shared module that is ${kind} is not hidden by a dropped one`, async ({ page }) => {
    const failures = simulateNetworkChange(page, '/late.js');
    await page.route('**/late.js', drop);
    const { loads, start } = await openSharing(page, (route) => route.fulfill(response));
    await start();
    await expect(lostScreen(page)).toBeVisible();
    await page.evaluate(() => import(`${location.origin}/late.js`).catch(() => {}));
    await expect.poll(() => failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
    await expectLeftAlone(page, loads, 1);
  });
}
