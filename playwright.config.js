// Browser smoke tests: sign up, create a project, add a cue, go live, open the
// public share link. They run against a production build that talks to the
// local Firebase Auth + Firestore emulators, never the live project:
//   npm run e2e   (builds, starts the emulators, runs the tests)
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: 'http://localhost:5057',
    trace: 'off',
    viewport: { width: 1366, height: 900 },
  },
  webServer: {
    command: 'node e2e/serve.js 5057',
    url: 'http://localhost:5057',
    reuseExistingServer: !process.env.CI,
  },
});
