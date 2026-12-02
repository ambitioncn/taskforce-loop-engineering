// Shared credential redaction for evidence, ledgers, telemetry and dashboard
// output. Keys are split into words (snake_case, kebab-case and camelCase), so
// accessToken, Authorization and openaiApiKey are caught. String values are
// also scanned for common secret shapes, so a credential embedded in a URL,
// a captured header or a log line is masked even under an ordinary key.
// Masking is for display only: values that must round-trip (ledger outputs,
// checkpoint state, adapter payloads) are kept exactly elsewhere, so when in
// doubt a key is masked.
// Words that mark a credential wherever they appear in a key.
const SENSITIVE_WORDS = new Set(['secret', 'secrets', 'password', 'passwords', 'passwd', 'pwd', 'passphrase', 'passcode', 'passcodes', 'credential', 'credentials', 'authorization', 'cookie', 'cookies', 'apikey', 'apikeys', 'privatekey', 'jwt', 'jwts', 'dsn', 'otp', 'totp', 'hotp']);
// Adjacent word pairs that name a credential-bearing value (database_url,
// connectionString, slack_webhook_url).
const SENSITIVE_PAIRS = new Set(['database url', 'database uri', 'db url', 'db uri', 'connection string', 'connection uri', 'connection url', 'conn string', 'conn str', 'webhook url']);
// Words that mark a credential only as the final word of a key: auth
// (but not auth_mode) and pat (github_pat).
const FINAL_WORDS = new Set(['auth', 'pat']);
// "key"/"keys" is a credential after one of these qualifiers anywhere before
// it (api_key, api_key_value, privateKeyPem, PRIVATE_KEY_BASE64, openAIKey);
// idempotency_key and cache_key are not.
const KEY_QUALIFIERS = new Set(['api', 'private', 'secret', 'access', 'auth', 'ai', 'openai', 'anthropic', 'signing', 'encryption', 'decryption', 'client', 'master', 'ssh', 'gpg', 'pgp', 'license', 'service', 'account', 'deploy', 'webhook', 'app', 'session', 'hmac', 'jwt', 'stripe', 'aws', 'gcp', 'azure', 'storage']);
// "tokens" is a credential only after one of these qualifiers (refreshTokens);
// max_tokens and prompt_tokens are not.
const TOKEN_QUALIFIERS = new Set(['access', 'refresh', 'id', 'auth', 'bearer', 'api', 'session', 'oauth', 'csrf', 'xsrf', 'github', 'gh', 'personal', 'service', 'bot', 'slack', 'npm', 'registry', 'deploy']);
// "token" anywhere in a key is a credential (access_token, tokenId,
// id_token_hint, refresh_token_jwt) unless the key is a counter or metadata
// about tokens: it ends in one of these words (token_count, token_type,
// token_refresh_errors), or "token" follows max/min/fencing/num/total
// (fencing_token is an ordering counter that must stay visible).
const TOKEN_METADATA = new Set(['count', 'counts', 'limit', 'limits', 'usage', 'used', 'budget', 'budgets', 'total', 'totals', 'estimate', 'estimated', 'length', 'size', 'type', 'types', 'kind', 'ttl', 'expiry', 'expires', 'expiration', 'lifetime', 'error', 'errors', 'failures', 'rate', 'index', 'offset', 'accepted', 'rejected']);
const TOKEN_COUNTER_PREFIX = new Set(['max', 'min', 'fencing', 'num', 'total']);

function keyWords(key) {
  return String(key).replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

export function sensitiveKey(key, extraWords = []) {
  const words = keyWords(key);
  if (!words.length) return false;
  const last = words.at(-1);
  if (FINAL_WORDS.has(last)) return true;
  const metadata = (index) => index < words.length - 1 && TOKEN_METADATA.has(last);
  return words.some((word, index) => {
    if (SENSITIVE_WORDS.has(word) || extraWords.includes(word)) return true;
    if (index > 0 && SENSITIVE_PAIRS.has(`${words[index - 1]} ${word}`)) return true;
    if (word === 'key' || word === 'keys') return words.slice(0, index).some((before) => KEY_QUALIFIERS.has(before));
    if (word === 'token') return !TOKEN_COUNTER_PREFIX.has(words[index - 1]) && !metadata(index);
    if (word === 'tokens') return TOKEN_QUALIFIERS.has(words[index - 1]) && !metadata(index);
    return false;
  });
}

const MASK = '[REDACTED]';
// A signature is masked only when its value looks like one (hex or base64,
// optionally prefixed with its algorithm): a failure signature such as
// "Same failure repeated" is prose and stays readable.
const SIGNATURE_SHAPE = /^(?:[a-z0-9-]{2,12}[=:])?[A-Za-z0-9+/_.~-]{16,}={0,2}$/i;
const signatureKey = (key) => keyWords(key).some((word) => word === 'signature' || word === 'sig');
// Whether the whole value under this key is masked.
export function sensitiveEntry(key, value, extraWords = []) {
  if (sensitiveKey(key, extraWords)) return true;
  return typeof value === 'string' && signatureKey(key) && SIGNATURE_SHAPE.test(value.trim());
}

// A quoted value, or an unquoted one that runs to whitespace or a separator.
const ASSIGNED_VALUE = String.raw`(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'&;,]+)`;
// Values that say a credential is absent or hidden rather than being one:
// "Proxy-Authorization: not set", "password: ********", "--token $TOKEN".
const PLACEHOLDER = /^["']?(?:not|none|null|nil|unset|empty|pending|required|missing|n\/a|na|true|false|yes|no|on|off|disabled|enabled|expired|invalid|revoked|set|configured|present|absent|provided|hidden|masked|redacted|\*+|x{3,}|-+|<[^>]*>|\$\{?[A-Za-z_]\w*\}?|\{\{[^}]*\}\})["']?$/i;
const placeholder = (value) => PLACEHOLDER.test(value) || value.replace(/^["']/, '').startsWith(MASK);
// In free text, a credential-named setting that refers to a secret rather
// than holding one (SECRET_NAME, --secret-arn, PASSWORD_RESET_URL,
// --password-file, --password-stdin) is left alone.
const REFERENCE_WORDS = new Set(['reset', 'policy', 'policies', 'rotation']);
const REFERENCE_LAST = new Set(['name', 'names', 'arn', 'arns', 'id', 'ids', 'path', 'file', 'stdin', 'prompt', 'length']);
function textSecretName(name) {
  if (!sensitiveKey(name)) return false;
  const words = keyWords(name);
  return !REFERENCE_LAST.has(words.at(-1)) && !words.some((word) => REFERENCE_WORDS.has(word));
}
// snake_case, kebab-case, dotted or camelCase names, as opposed to a plain
// English word.
const identifierLike = (name) => /[_.-]|[a-z][A-Z]/.test(name);
const lineStart = (text, offset) => /^[ \t]*(?:[-*#>][ \t]*)?$/.test(text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset));
const masked = (value) => /^["']/.test(value) ? `${value[0]}${MASK}${value[0]}` : MASK;

// Secret shapes inside free text. Each match is masked in place, keeping the
// surrounding text readable. Git SHAs, checksums, ids, paths, emails and prose
// are left alone.
const VALUE_PATTERNS = [
  // PEM private key blocks
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  // JSON Web Tokens (header.payload.signature)
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g, MASK],
  // Slack incoming webhook URLs: the path is the credential
  [/\b(https?:\/\/hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9/_-]+/gi, `$1${MASK}`],
  // userinfo with a password in any scheme://user:pass@host URL or DSN. The
  // user may be empty (redis://:pw@host) and the password may contain "@",
  // "/", "#" or "?": userinfo ends at the last "@" before whitespace or a
  // quote. host:port/path@x is not userinfo (the "password" is a port).
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#:@'"]*:(?!\d+(?:[/?#\s'"]|$))[^\s'"]*@/gi, `$1${MASK}@`],
  // credential-bearing query or form parameters
  [/([?&;](?:[\w.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|signature|credential)|key|sig|auth)=)[^&#\s'"]+/gi, `$1${MASK}`],
  // Authorization / Proxy-Authorization headers, with or without a scheme,
  // also as a quoted JSON member ("authorization":"Basic ...")
  [/\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest|bot|apikey)\s+)?([^\s"',;}]+)/gi, (match, head, scheme, value) => !scheme && placeholder(value) ? match : `${head}${scheme ? `${scheme} ` : ''}${MASK}`],
  // Cookie / Set-Cookie headers: every name=value pair on the line
  [/\b((?:set-)?cookie["']?\s*:\s*["']?)([^\r\n"']*=[^\r\n"']*)/gi, `$1${MASK}`],
  // a quoted JSON member under a credential key inside a string:
  // {"password":"..."}, {'api_key': '...'} or {"pin": 1234}
  [/(["'])([A-Za-z][\w.-]{0,63})\1(\s*:\s*)("(?:\\.|[^"\\])*"|'[^']*'|-?\d[\d.eE+-]*)/g, (match, quote, name, colon, value) => {
    const inner = /^["']/.test(value) ? value.slice(1, -1) : value;
    return sensitiveEntry(name, inner) && !placeholder(inner) ? `${quote}${name}${quote}${colon}${masked(value)}` : match;
  }],
  // assignments under a credential name, at the start of the text or after
  // whitespace: DB_PASSWORD=..., export db_password=..., --password=...,
  // spring.datasource.password=..., "password = ..." (spaces around "=").
  // A plain lower-case word without spaces ("the password=reset flow") is
  // prose, not an assignment.
  [new RegExp(String.raw`(^|[\s(])(export[ \t]+)?(--?[A-Za-z][\w.-]{0,63}|[A-Za-z][\w.-]{0,63})([ \t]*)=([ \t]*)(${ASSIGNED_VALUE})`, 'g'), (match, lead, exported, name, before, after, value) => {
    const bare = !name.startsWith('-') && !exported && !/^[A-Z][A-Z0-9_]*$/.test(name) && !identifierLike(name);
    if ((bare && !(before && after)) || !textSecretName(name.replace(/^-+/, '')) || placeholder(value)) return match;
    return `${lead}${exported ?? ''}${name}${before}=${after}${masked(value)}`;
  }],
  // "name: value" under a credential name: YAML and log lines at the start of
  // a line (password: ..., api_key: ...) and header-style names anywhere
  // (X-Api-Key: ..., X-Auth-Token: ...). Authorization and Cookie have their
  // own rules above.
  [new RegExp(String.raw`(^|[\s{,;(\["'])([A-Za-z][\w.-]{0,63}):[ \t]+(?:(bearer|basic|token|bot)[ \t]+)?(${ASSIGNED_VALUE})`, 'gi'), (match, lead, name, scheme, value, offset, text) => {
    if (/^(?:proxy-)?authorization$|^(?:set-)?cookie$/i.test(name) || !textSecretName(name) || placeholder(value)) return match;
    if (!identifierLike(name) && !lineStart(text, offset + lead.length)) return match;
    return `${lead}${name}: ${scheme ? `${scheme} ` : ''}${masked(value)}`;
  }],
  // space-separated command-line flags under a credential name:
  // --password hunter2, --api-key abc (not --password-file /path)
  [new RegExp(String.raw`(^|[\s(])(--[A-Za-z][\w.-]{0,63})[ \t]+(?!-)(${ASSIGNED_VALUE})`, 'g'), (match, lead, name, value) =>
    /^--no-/i.test(name) || !textSecretName(name.slice(2)) || placeholder(value) ? match : `${lead}${name} ${masked(value)}`],
  // curl -u user:password / --user user:password
  [/\b(curl\b[^\n]*?\s(?:-u|--user)(?:[ \t]+|=))(["']?)([^\s:'"]*):([^\s'"]+)\2/g, (match, head, quote, user, password) => password.startsWith(MASK) ? match : `${head}${quote}${user}:${MASK}${quote}`],
  // a bare bearer credential in text
  [/\b(bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, `$1${MASK}`],
  // well-known token formats. The generic sk- prefix must not follow "-",
  // "/" or "." either, so identifiers such as task-sk-0123... are left alone.
  [/(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposre]-[A-Za-z0-9-]{10,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{16,}|(?<![./-])sk-[A-Za-z0-9][A-Za-z0-9_-]{15,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9])/g, MASK]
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
  if (sensitiveEntry(key, value, extraWords)) return MASK;
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, { sortKeys, extraWords }));
  if (value && typeof value === 'object') {
    const names = sortKeys ? Object.keys(value).sort() : Object.keys(value);
    return Object.fromEntries(names.map((name) => [name, redact(value[name], { key: name, sortKeys, extraWords })]));
  }
  return value;
}
