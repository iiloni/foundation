import { defineConfig } from 'vitest/config';

// Web and server files keep the apps' test runner and environment, so their tests run the same here
// and there. Tests against Postgres skip themselves here: `ACME_TEST_POSTGRES` is never set.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['files/apps/web/src/**/*.test.{ts,tsx}'],
        },
      },
      { test: { name: 'server', include: ['files/apps/server/src/**/*.test.ts'] } },
    ],
  },
});
