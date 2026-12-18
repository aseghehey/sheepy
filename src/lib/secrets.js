// Secrets hidden from text that leaves the conversation: notifications,
// which macOS keeps in Notification Center (lib/notify.js). A question's
// command, an error or an answer can hold a token as it was typed.
//
// It knows the common shapes only: provider keys with their own prefix, a
// JSON web token, a bearer token or an Authorization header's credential,
// the password in a URL, and a value given to a name that says it's secret
// (`API_KEY=…`, `"password": "…"`). A secret of any other shape (a bare
// hex string, `--password hunter2` with a space) is left as it is.

/** What a secret is shown as. */
export const HIDDEN = "•••";

// Keys whose prefix says what they are: Anthropic and OpenAI (sk-…, sk-ant-…),
// Stripe (sk_live_…, rk_test_…), GitHub (ghp_…, github_pat_…), Slack (xoxb-…),
// AWS access key ids (AKIA…, ASIA…), Google API keys (AIza…), and JSON web tokens.
const KEYS = [
  /\bsk-[A-Za-z0-9_-]{10,}/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
// A bearer token anywhere, and any credential in an Authorization header:
// "Bearer abc…", "Authorization: Basic dXNl…".
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const AUTHORIZATION = /\b((?:Proxy-)?Authorization:\s*(?:[A-Za-z]+\s+)?)[^\s'"]{8,}/gi;
// The password in a URL: https://user:password@host.
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi;
// A value named as secret: API_KEY=…, --password=…, "client_secret": "…";
// not one already hidden as a key.
const NAMED = /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*["']?)(?!•••)[^\s"',;&]{4,}/gi;

/** `text` with the secrets it holds shown as HIDDEN; anything that isn't text as it is. */
export function hideSecrets(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const key of KEYS) out = out.replace(key, HIDDEN);
  return out
    .replace(BEARER, `$1${HIDDEN}`)
    .replace(AUTHORIZATION, `$1${HIDDEN}`)
    .replace(URL_PASSWORD, `$1${HIDDEN}@`)
    .replace(NAMED, `$1${HIDDEN}`);
}
