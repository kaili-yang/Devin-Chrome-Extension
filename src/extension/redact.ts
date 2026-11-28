/** Best-effort removal of credentials from request URLs and console text before the agent sees them. */

const SECRET_NAME =
  /(token|secret|passw(or)?d|passwd|api[-_]?key|authorization|credential|signature|assertion|saml(request|response))|(^|[-_.])(pwd|auth|sig|key|otp|jwt|sid|session|sessionid|code)$/i;
const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const KNOWN_KEYS = /\b(sk|pk|rk)[-_](live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bcog_[A-Za-z0-9]{16,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abpr]-[A-Za-z0-9-]{10,}/g;
const HIDDEN = 'REDACTED';

const redactTokens = (s: string) => s.replace(JWT, HIDDEN).replace(KNOWN_KEYS, HIDDEN);

/** "a=1&token=x" with the values of secret-looking names replaced; other text is left as written. */
const redactPairs = (query: string) =>
  query.replace(/([^=&;?#/]+)=([^&;#]*)/g, (whole, name: string, value: string) => {
    let decoded = name;
    try {
      decoded = decodeURIComponent(name);
    } catch {}
    return value && SECRET_NAME.test(decoded) ? `${name}=${HIDDEN}` : whole;
  });

export function redactUrl(url: string): string {
  if (url.startsWith('data:')) return url.length > 100 ? `${url.slice(0, 100)}… (data URL truncated)` : url;
  const noUser = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]+@/i, `$1${HIDDEN}@`);
  const start = noUser.search(/[?#]/);
  return redactTokens(start < 0 ? noUser : noUser.slice(0, start) + redactPairs(noUser.slice(start)));
}

export function redactText(text: string): string {
  return redactTokens(
    text
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, (u) => redactUrl(u))
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/._~=-]{8,}/g, `$1 ${HIDDEN}`)
      .replace(
        /(["']?(?:[\w-]*(?:token|secret|password|passwd|api[-_]?key|authorization))["']?\s*[:=]\s*["']?)(?!Bearer |Basic |REDACTED)[^\s"',;&}]{4,}/gi,
        `$1${HIDDEN}`,
      ),
  );
}
