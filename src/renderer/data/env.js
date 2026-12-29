// App version. Bump it together with VERSION in sw.js (a test checks they match).
export const APP_VERSION = '0.9.0';

// Which copy of the app is running.
//
// The deploy publishes the same files twice (see DEPLOY.md):
//   https://farrius.github.io/Butxaca/          production
//   https://farrius.github.io/Butxaca/staging/  staging, to test before approving
// Both live on the same web address (farrius.github.io), and browsers keep saved
// data per address, so staging stores its data under different names: testing
// there never touches your real expenses.
export const IS_STAGING = typeof location !== 'undefined' && /\/staging\//.test(location.pathname);
export const STORAGE_PREFIX = IS_STAGING ? 'butxaca-staging.' : 'butxaca.';
