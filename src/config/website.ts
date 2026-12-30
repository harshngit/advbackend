import { env, isProduction } from './env.js';

/**
 * The landing page's routes: only the website origins (CONTACT_ALLOWED_ORIGINS) may call them from
 * a browser, never the other CORS_ORIGINS. Used by the CORS setup (src/app.ts) and by the contact
 * route, which also refuses a foreign Origin itself (CORS alone only binds browsers).
 */
export const WEBSITE_PATHS = ['/v1/public/contact', '/v1/public/legal'];

/** Any port on localhost / 127.0.0.1: allowed outside production so local frontends just work. */
export const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export const isWebsitePath = (url: string) =>
  WEBSITE_PATHS.some((p) => url === p || url.startsWith(`${p}/`) || url.startsWith(`${p}?`));

export function isWebsiteOrigin(origin: string): boolean {
  const normalised = origin.replace(/\/$/, '');
  if (env.CONTACT_ALLOWED_ORIGINS.some((allowed) => allowed.replace(/\/$/, '') === normalised)) {
    return true;
  }
  return !isProduction && LOCAL_ORIGIN.test(normalised);
}
