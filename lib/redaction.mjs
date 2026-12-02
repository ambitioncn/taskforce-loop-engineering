// Shared credential redaction for evidence, ledgers and dashboard output.
// Keys are split into words (snake_case, kebab-case and camelCase), so
// accessToken, Authorization and openaiApiKey are caught. String values are
// also scanned for common secret shapes, so a credential embedded in a URL,
// a captured header or a log line is masked even under an ordinary key.
// Words that mark a credential wherever they appear in a key.
const SENSITIVE_WORDS = new Set(['secret', 'secrets', 'password', 'passwords', 'passwd', 'pwd', 'passphrase', 'credential', 'credentials', 'authorization', 'cookie', 'cookies', 'apikey', 'privatekey']);
// Words that mark a credential only as the final word of a key: auth
// (but not auth_mode), pat (github_pat) and token (access_token).
const FINAL_WORDS = new Set(['token', 'auth', 'pat']);
// "key" and "tokens" are credentials only after one of these qualifiers
// (api_key, openAIKey, refreshTokens); idempotency_key and max_tokens are not.
const KEY_QUALIFIERS = new Set(['api', 'private', 'secret', 'access', 'auth', 'ai', 'openai', 'anthropic', 'signing', 'encryption', 'client', 'master', 'ssh', 'gpg', 'pgp', 'license', 'service', 'account', 'deploy', 'webhook', 'app', 'session']);
const TOKEN_QUALIFIERS = new Set(['access', 'refresh', 'id', 'auth', 'bearer', 'api', 'session', 'oauth', 'csrf', 'xsrf', 'github', 'gh', 'personal', 'service', 'bot', 'slack', 'npm', 'registry', 'deploy']);

function keyWords(key) {
  return String(key).replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// "token" is a credential as the final word (access_token, accessToken,
// id_token) or before value/secret (token_value); counters and metrics such as
// max_tokens, token_count or stale_fencing_tokens_accepted are not, and
// fencing_token is an ordering counter that must stay visible.
export function sensitiveKey(key, extraWords = []) {
  const words = keyWords(key);
  if (!words.length) return false;
  if (words.length === 2 && words[0] === 'fencing' && words[1] === 'token') return false;
  const last = words.at(-1), before = words.at(-2);
  if (FINAL_WORDS.has(last)) return true;
  if (last === 'tokens' && TOKEN_QUALIFIERS.has(before)) return true;
  if (last === 'key' && words.slice(0, -1).some((word) => KEY_QUALIFIERS.has(word))) return true;
  return words.some((word, index) => SENSITIVE_WORDS.has(word) || extraWords.includes(word)
    || (word === 'token' && ['value', 'secret', 'string', 'raw', 'plain'].includes(words[index + 1])));
}

const MASK = '[REDACTED]';
// A quoted value, or an unquoted one that runs to whitespace or a separator.
const ASSIGNED_VALUE = String.raw`(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'&;,]+)`;
// Secret shapes inside free text. Each match is masked in place, keeping the
// surrounding text readable. Git SHAs, checksums and prose are left alone.
const VALUE_PATTERNS = [
  // userinfo with a password in any scheme://user:pass@host URL or DSN. The
  // user may be empty (redis://:pw@host) and the password may itself contain
  // "@": userinfo ends at the last "@" before the path, query or fragment.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#:@'"]*:[^\s/?#'"]*@/gi, `$1${MASK}@`],
  // credential-bearing query or form parameters
  [/([?&;](?:[\w.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|signature|credential)|key|sig|auth)=)[^&#\s'"]+/gi, `$1${MASK}`],
  // Authorization / Proxy-Authorization headers, with or without a scheme,
  // also as a quoted JSON member ("authorization":"Basic ...")
  [/\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest|bot|apikey)\s+)?[^\s"',;}]+/gi, (_, head, scheme) => `${head}${scheme ? `${scheme} ` : ''}${MASK}`],
  // a quoted JSON member under a credential key inside a string:
  // {"password":"..."} or {'api_key': '...'}
  [/(["'])([A-Za-z][\w.-]{0,63})\1(\s*:\s*)("(?:\\.|[^"\\])*"|'[^']*')/g, (match, quote, name, colon, value) => sensitiveKey(name) ? `${quote}${name}${quote}${colon}${value[0]}${MASK}${value[0]}` : match],
  // environment assignments (upper-case names) and command-line flags under
  // a credential name, at the start of the text or after whitespace:
  // DB_PASSWORD=..., export OPENAI_API_KEY=..., --password=... Lower-case
  // prose such as "the password=reset flow" is not an assignment.
  [new RegExp(String.raw`(^|[\s(])(--?[A-Za-z][\w.-]{0,63}|[A-Z][A-Z0-9_]{0,63})=(${ASSIGNED_VALUE})`, 'g'), (match, lead, name, value) => sensitiveKey(name.replace(/^-+/, '')) && value !== MASK ? `${lead}${name}=${MASK}` : match],
  // a bare bearer credential in text
  [/\b(bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, `$1${MASK}`],
  // well-known token formats. The generic sk- prefix must not follow "-",
  // "/" or "." either, so identifiers such as task-sk-0123... are left alone.
  [/(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|(?<![./-])sk-[A-Za-z0-9][A-Za-z0-9_-]{15,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9])/g, MASK],
  // PEM private key blocks
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK]
];

export function redactString(value) {
  if (typeof value !== 'string' || value.length < 8) return value;
  let result = value;
  for (const [pattern, replacement] of VALUE_PATTERNS) result = result.replace(pattern, replacement);
  return result;
}

// Replace values under sensitive keys and mask secret shapes in strings.
// Object keys are sorted when sortKeys is set, matching callers that hash the
// result.
export function redact(value, { key = '', sortKeys = false, extraWords = [] } = {}) {
  if (sensitiveKey(key, extraWords)) return MASK;
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, { sortKeys, extraWords }));
  if (value && typeof value === 'object') {
    const names = sortKeys ? Object.keys(value).sort() : Object.keys(value);
    return Object.fromEntries(names.map((name) => [name, redact(value[name], { key: name, sortKeys, extraWords })]));
  }
  return value;
}
