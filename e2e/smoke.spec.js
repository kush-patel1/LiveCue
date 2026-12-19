// The flow a paying customer depends on, end to end in a real browser.
const { test, expect } = require('@playwright/test');

// Keep analytics out of the tests (and the consent banner out of the way).
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('lc_analytics_consent', 'denied'));
  await context.route(/googletagmanager|google-analytics|cdn\.jsdelivr\.net/, (r) => r.abort());
});

test('public pages load', async ({ page }) => {
  for (const [route, text] of [['/', /cue sheet/i], ['/#/pricing', /pro/i], ['/#/login', /log in|sign in/i], ['/#/demo', /demo/i], ['/#/terms', /terms/i]]) {
    await page.goto(route);
    await expect(page.locator('body')).toContainText(text);
  }
});

test('sign up, create a project, add a cue, go live, open the share link', async ({ page, browser }) => {
  const email = `smoke-${Date.now()}@example.test`;
  const title = `Smoke Test Gala ${Date.now() % 100000}`;

  // Sign up
  await page.goto('/#/signup');
  await page.fill('input[placeholder="First"]', 'Smoke');
  await page.fill('input[placeholder="Last"]', 'Test');
  await page.fill('input[placeholder="you@example.com"]', email);
  await page.fill('input[placeholder="Min. 7 characters"]', 'smoke-test-pass-1');
  for (const box of await page.locator('form.auth-form input[type=checkbox]').all()) await box.check();
  await page.click('button.auth-submit');
  await expect(page).toHaveURL(/#\/HomePage/, { timeout: 20_000 });

  // New accounts get a welcome modal
  await page.locator('.wm-close').click();
  await expect(page.locator('.wm-overlay')).toHaveCount(0);

  // Create a project
  await page.click('text=+ New Project');
  await page.fill('input[placeholder="e.g. Sunday Service"]', title);
  await page.fill('.hp-form-modal input[type=date]', '2027-03-14');
  const times = page.locator('.hp-form-modal input[type=time]');
  await times.nth(0).fill('18:00');
  await times.nth(1).fill('22:00');
  await page.click('text=Create Project');
  await expect(page.locator('body')).toContainText(title);

  // Open it and add a cue
  await page.locator('.hp-act-edit').first().click();
  await expect(page).toHaveURL(/#\/CueInput\//);
  const projectId = page.url().split('/CueInput/')[1];
  await page.click('.ci-add-row');
  await expect(page.locator('.ci-add-label')).toHaveText('+ Add cue', { timeout: 15_000 });

  // Go live
  await page.click('.ci-btn-live');
  await expect(page).toHaveURL(/#\/AdminPage\//);
  // The first cue of a new show is the current cue, so the console is on air
  // with Prev/Next as soon as a cue exists.
  await expect(page.locator('.adm-on-air')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'NEXT' })).toBeVisible();

  // The share link works for someone who is not signed in
  const viewer = await browser.newPage();
  await viewer.goto(`/#/LiveCueSheet/${projectId}`);
  await expect(viewer.locator('.lcs-project-title')).toHaveText(title, { timeout: 20_000 });
  await expect(viewer.locator('.lcs-status--live')).toBeVisible();
  await viewer.close();
});
