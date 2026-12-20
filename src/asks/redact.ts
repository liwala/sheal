/**
 * Mask obvious secrets before session text leaves the machine or the terminal.
 *
 * Session logs can hold tokens that were pasted into a prompt or echoed by a
 * tool. This is a best-effort filter for well-known shapes, not a guarantee.
 */

const MASK = "***";

/** Well-known token prefixes: keep the prefix so the reader knows what it was. */
const PREFIXED: RegExp[] = [
  /(?<![A-Za-z0-9])(xox[abposr]-)[A-Za-z0-9-]{8,}/g,
  /(?<![A-Za-z0-9])(gh[pousr]_)[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9])(github_pat_)[A-Za-z0-9_]{16,}/g,
  /(?<![A-Za-z0-9])(hf_)[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9])(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9])(glpat-)[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9])(npm_)[A-Za-z0-9]{30,}/g,
  /(?<![A-Za-z0-9])(AKIA)[0-9A-Z]{16}/g,
  /(?<![A-Za-z0-9])(AIza)[0-9A-Za-z_-]{30,}/g,
];

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER = /(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi;
const URL_CREDENTIALS = /(\bhttps?:\/\/[^\s:@/]+:)[^\s@/]+@/gi;
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CLIENT_?SECRET)[A-Za-z0-9_]*["']?\s*[=:]\s*)(["']?)[^\s"',;]{6,}\2/gi;
const LONG_HEX = /(?<![A-Za-z0-9])[A-Fa-f0-9]{32,}(?![A-Za-z0-9])/g;
const LONG_RUN = /[A-Za-z0-9+/=_-]{32,}/g;

/**
 * A long run looks like a secret when it mixes digits and both cases and is
 * not mostly words joined by separators (paths, slugs, file names).
 */
function looksLikeEncodedSecret(run: string): boolean {
  if (!/[0-9]/.test(run) || !/[a-z]/.test(run) || !/[A-Z]/.test(run)) return false;
  const separators = (run.match(/[/_-]/g) || []).length;
  return separators * 16 < run.length;
}

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text.replace(PRIVATE_KEY, "[private key]");
  for (const re of PREFIXED) out = out.replace(re, `$1${MASK}`);
  out = out
    .replace(JWT, "[jwt]")
    .replace(BEARER, `$1${MASK}`)
    .replace(URL_CREDENTIALS, `$1${MASK}@`)
    .replace(ASSIGNMENT, `$1$2${MASK}$2`)
    .replace(LONG_HEX, "[hex]")
    .replace(LONG_RUN, (run) => (looksLikeEncodedSecret(run) ? "[secret]" : run));
  return out;
}
