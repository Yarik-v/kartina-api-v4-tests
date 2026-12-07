// The web client at playtest.kartina.tv, shared by ui-tests/ and scripts/seed-playback.mjs.
// Since 4.0 it talks to production (iptv12.kartina.tv) unless its local setting
// «Использовать staging бекенд (rustvt)» is on, and it opens anonymously on the Free API.
import { v4Host, v4UiOrigin } from './env.mjs';

/** The client's local settings (localStorage); `useStagingBackend` points it at rustvt. */
export const LOCAL_SETTINGS_KEY = '___kartina.tv.localSettings';

/**
 * The client's own defaults (client 4.0.9). A stored object replaces them whole, not
 * key by key, so one with `useStagingBackend` alone would turn TV autoplay off.
 */
const DEFAULT_LOCAL_SETTINGS = { seekTime: 10, tvAutoplay: true, disableScrollableEpg: false, seekWithoutDelay: false };

/**
 * Points every page of the context at staging before the client's scripts run, and
 * aborts any API request to another host: if the client ever drops the setting, the
 * test fails instead of driving production.
 * @param {import('@playwright/test').BrowserContext} context
 */
export async function useStagingClient(context) {
  await context.addInitScript(({ key, defaults }) => {
    let settings = defaults;
    try {
      settings = JSON.parse(localStorage.getItem(key) ?? 'null') ?? defaults;
    } catch {}
    localStorage.setItem(key, JSON.stringify({ ...settings, useStagingBackend: true }));
  }, { key: LOCAL_SETTINGS_KEY, defaults: DEFAULT_LOCAL_SETTINGS });
  await context.route(
    (url) => /\/(api|free)\/v4\//.test(url.pathname) && url.host !== v4Host,
    (route) => route.abort('blockedbyclient'),
  );
}

/**
 * Opens the login form: a direct /login goes to /home now, the form is behind the
 * header's «Войти».
 * @param {import('@playwright/test').Page} page
 */
export async function openLoginForm(page) {
  await page.goto(`${v4UiOrigin}/`);
  await page.locator('header').getByRole('link', { name: 'Войти' }).click();
  await page.getByPlaceholder('Номер абонемента').waitFor();
}
