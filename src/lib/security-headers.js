/**
 * What every answer tells the browser about how far to trust it.
 *
 * None of this stops a determined attacker by itself. Each line closes one
 * door a mistake elsewhere would otherwise leave open:
 *
 * - Strict-Transport-Security: the browser only ever comes here over https.
 * - X-Content-Type-Options: a file is never guessed to be another kind of
 *   file (a picture is never run as a script).
 * - X-Frame-Options / frame-ancestors: no other site can show these pages
 *   inside one of its own and trick somebody into pressing through it.
 * - Referrer-Policy: other sites are not told which page somebody came from.
 * - Permissions-Policy: the camera, the microphone and the rest are off.
 * - Content-Security-Policy, on the page: scripts come from this site's own
 *   files and nowhere else, so text that somebody managed to get onto a page
 *   cannot run as a program. The few lines written into index.html itself
 *   (which site this is, settled before anything loads) are let through by
 *   their fingerprint (INLINE_SCRIPTS): change them and the fingerprint must
 *   be put here and in public/_headers, which the test checks. Styles
 *   written on elements stay allowed, because the screens are drawn that way.
 *
 * Both sites (breakfast and housekeeping) are these same files and this same
 * Worker, so both get the same. The Worker answers only /api/* and /sso; the
 * page and its files are served without it, and get theirs from
 * public/_headers. test/security-headers.test.js keeps the two in step.
 */

export const BASE_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
};

/** The scripts written in the page itself, by fingerprint. A script of the page's own that is not here does not run. */
export const INLINE_SCRIPTS = [
  "'sha256-AsTsYeOhWDxt2jYT4sPAd5eiOtOjIUwI9LEA8KnqykU='",
];

/** The rules for the page. */
export function pageCsp() {
  return [
    "default-src 'self'",
    `script-src 'self' ${INLINE_SCRIPTS.join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "worker-src 'self'",
    "frame-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}

/** An answer that is data, not a page: nothing in it is ever run or shown as one. */
export const DATA_CSP = "default-src 'none'; frame-ancestors 'none'";
/** Anything else (a file): only this app may frame it. */
export const FILE_CSP = "frame-ancestors 'self'";

const fresh = (response) => new Response(response.body, response);

/** The app's page, from its own files: the page's rules go on it. */
export function asPage(response) {
  if (!response || response.status === 101 || response.webSocket) return response;
  if (!(response.headers.get('Content-Type') || '').includes('text/html')) return response;
  const out = fresh(response);
  out.headers.set('Content-Security-Policy', pageCsp());
  return out;
}

/** Every answer on its way out. What an answer already says for itself is left alone. */
export function secure(response) {
  if (!response || response.status === 101 || response.webSocket) return response;
  const out = fresh(response);
  for (const [name, value] of Object.entries(BASE_HEADERS)) {
    if (!out.headers.has(name)) out.headers.set(name, value);
  }
  if (!out.headers.has('Content-Security-Policy')) {
    const type = out.headers.get('Content-Type') || '';
    out.headers.set('Content-Security-Policy', type.includes('application/json') ? DATA_CSP : FILE_CSP);
  }
  return out;
}
