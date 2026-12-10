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
const KEY_QUALIFIERS = new Set(['api', 'private', 'priv', 'secret', 'access', 'auth', 'ai', 'openai', 'anthropic', 'signing', 'encryption', 'decryption', 'client', 'master', 'ssh', 'gpg', 'pgp', 'license', 'service', 'account', 'deploy', 'webhook', 'app', 'session', 'hmac', 'jwt', 'stripe', 'aws', 'gcp', 'azure', 'storage']);
// "tokens" is a credential only after one of these qualifiers (refreshTokens);
// max_tokens and prompt_tokens are not.
const TOKEN_QUALIFIERS = new Set(['access', 'refresh', 'id', 'auth', 'bearer', 'api', 'session', 'oauth', 'csrf', 'xsrf', 'github', 'gh', 'personal', 'service', 'bot', 'slack', 'npm', 'registry', 'deploy']);
// "token" anywhere in a key is a credential (access_token, tokenId,
// id_token_hint, refresh_token_jwt) unless the key is a counter or metadata
// about tokens: it ends in one of these words (token_count, token_type,
// token_refresh_errors, output_token_cost, token_budget_remaining), or
// "token" follows max/min/fencing/num/total/per (fencing_token is an ordering
// counter that must stay visible; cost_per_token is a price).
const TOKEN_METADATA = new Set(['count', 'counts', 'limit', 'limits', 'usage', 'used', 'budget', 'budgets', 'total', 'totals', 'estimate', 'estimated', 'length', 'size', 'type', 'types', 'kind', 'ttl', 'expiry', 'expires', 'expiration', 'lifetime', 'error', 'errors', 'failures', 'rate', 'rates', 'index', 'offset', 'accepted', 'rejected', 'cost', 'costs', 'price', 'prices', 'pricing', 'usd', 'remaining', 'spent', 'spend']);
const TOKEN_COUNTER_PREFIX = new Set(['max', 'min', 'fencing', 'num', 'total', 'per']);

// A credential word glued to a qualifier in one word (PGPASSWORD, dbpassword,
// SECRETKEY, accesskey, apitoken, authtoken, privkey) is split in two, so the
// rules below see "pg password", "access key" or "auth token".
const COMPOUND = /^([a-z0-9]+?)(password|passwords|passwd|passphrase|secret|secrets|token|tokens|key|keys)$/;
function splitWords(key) {
  // An upper-case run before a capitalised word ends one letter early
  // (APIKey -> API_Key). The lookahead keeps this linear: "([A-Z]+)([A-Z][a-z])"
  // rescanned a long upper-case run from every position.
  const words = String(key).replace(/([A-Z])(?=[A-Z][a-z])/g, '$1_').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.flatMap((word) => {
    const parts = word.length <= 64 && !SENSITIVE_WORDS.has(word) ? COMPOUND.exec(word) : null;
    return parts ? [parts[1], parts[2]] : [word];
  });
}
// Key and setting names repeat a lot (every member of a large JSON array,
// every assignment in a long log), so the words of short names are cached.
// The table holds names only, never values, and is cleared when full.
const splitNames = new Map();
function keyWords(key) {
  const name = String(key);
  if (name.length > 64) return splitWords(name);
  let words = splitNames.get(name);
  if (!words) { if (splitNames.size >= 4096) splitNames.clear(); words = splitWords(name); splitNames.set(name, words); }
  return words;
}

export function sensitiveKey(key, extraWords = []) {
  const words = keyWords(key);
  if (!words.length) return false;
  const last = words.at(-1);
  if (FINAL_WORDS.has(last)) return true;
  const metadata = (index) => index < words.length - 1 && TOKEN_METADATA.has(last);
  // One pass over the words: whether a key qualifier came earlier is carried
  // along, so a long key of many "key" words stays linear.
  let qualifierSeen = false;
  return words.some((word, index) => {
    if (SENSITIVE_WORDS.has(word) || extraWords.includes(word)) return true;
    if (index > 0 && SENSITIVE_PAIRS.has(`${words[index - 1]} ${word}`)) return true;
    if ((word === 'key' || word === 'keys') && qualifierSeen) return true;
    if (word === 'token' && !TOKEN_COUNTER_PREFIX.has(words[index - 1]) && !metadata(index)) return true;
    if (word === 'tokens' && TOKEN_QUALIFIERS.has(words[index - 1]) && !metadata(index)) return true;
    if (KEY_QUALIFIERS.has(word)) qualifierSeen = true;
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

// A quoted value, a GitHub Actions expression ("${{ secrets.X }}"), a call,
// subscript or command substitution ($(cat f), os.environ["KEY"],
// getenv("K", "fallback")) taken whole up to its closing bracket, or an
// unquoted value that runs to whitespace or a separator. Taking a bracketed
// value whole means a fallback or argument inside it is masked with it.
// "await <expr>" is taken as one value so that a masked one hides the word
// after "await" too.
const ASSIGNED_VALUE = String.raw`(?:await[ \t]{1,16}[^\s"'&;,]{1,256}|"(?:\\.|[^"\\])*"|'[^']*'|\$\{\{[^{}\n]{0,256}\}\}[^\s"'&;,()\[\]{}]*|[^\s"'&;,()\[\]{}]{0,64}(?:\([^()\n]{0,256}\)|\[[^\[\]\n]{0,256}\])[^\s"'&;,()\[\]{}]*|[^\s"'&;,]+)`;
// Values that say a credential is absent or hidden rather than being one:
// "Proxy-Authorization: not set", "password: ********", "--token $TOKEN".
const PLACEHOLDER = /^["']?(?:not|none|null|nil|unset|empty|pending|required|missing|n\/a|na|true|false|yes|no|on|off|disabled|enabled|expired|invalid|revoked|set|configured|present|absent|provided|hidden|masked|redacted|\*+|x{3,}|-+|<[^>]*>|\$\{?[A-Za-z_]\w*\}?|\{\{[^}]*\}\})["']?$/i;
// Values that name an authentication mode or a fetch option rather than hold
// a credential: "auth: oauth2", "credentials: include", "id_token: hint".
const MODE_VALUE = /^["']?(?:oauth2?|oidc|saml|sso|ldap|kerberos|ntlm|mtls|basic|bearer|digest|include|omit|same-origin|hint)["']?$/i;
// Every credential name contains one of these fragments. The text rules
// check for one with a bounded lookahead before calling back, so long runs of
// ordinary assignments ("a=b a=b ...") do not cost a callback each.
const NAME_HINT = String.raw`(?=[\w.-]{0,66}?(?:secret|pass|pwd|cred|auth|cookie|key|jwt|dsn|otp|ur[li]|str|pat|token|sig))`;
// A value already masked by an earlier pass is left as it is; "[REDACTED]x"
// is not a mask.
const ALREADY_MASKED = /^["']?\[REDACTED\](?:["']|[)\]}>.,:]*$)/;
const placeholder = (value) => PLACEHOLDER.test(value) || MODE_VALUE.test(value) || ALREADY_MASKED.test(value);
// Values of a text assignment that only refer to a secret held elsewhere:
// "${{ secrets.NPM_TOKEN }}", ${NAME}, $NAME, process.env.NAME,
// os.environ["NAME"], os.environ.get("NAME"), optionally quoted (an empty
// default such as ${NAME:-} adds nothing and is allowed too). Anything
// else around or inside the reference (a default such as ${NAME:-x}, a
// fallback such as process.env.KEY || 'x', a command substitution $(...), or
// a call) may carry the secret itself and is masked. "await" followed by a
// call of a lower-case function ("token = await getToken(req)") holds no
// value and is left alone; "await" followed by anything else ("PASSWORD=await
// hunter2") is masked.
const REFERENCE = /^(?:\$\{\{[^{}]*\}\}|\$\{[A-Za-z_]\w*(?::?[-=?+])?\}|\$[A-Za-z_]\w*|process\.env\.[A-Za-z_]\w*|os\.environ\[(["'])[A-Za-z_]\w*\1\]|os\.environ\.get\((["'])[A-Za-z_]\w*\2\))$/;
const AWAITED_CALL = /^[ \t]+[a-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(/;
function expression(value) {
  if (/^await[ \t]/.test(value)) return AWAITED_CALL.test(value.slice(5));
  const quoted = /^["']/.test(value) && value.length > 1 && value.endsWith(value[0]);
  return REFERENCE.test(quoted ? value.slice(1, -1) : value);
}
// Status prose after a credential name ("secret: rotated successfully",
// "password: changed by admin"): a common English word or one of a fixed list
// of status words, followed by more words. Any other word ("password: amazing
// user bob") may be the password itself and is masked.
const PROSE_WORDS = new Set(['is', 'was', 'are', 'were', 'has', 'have', 'had', 'will', 'must', 'should', 'can', 'cannot', 'could', 'does', 'did', 'may', 'might', 'the', 'a', 'an', 'for', 'from', 'in', 'on', 'by', 'to', 'via', 'with', 'without', 'if', 'when', 'see', 'sent', 'set', 'reset', 'read', 'used', 'stored', 'saved', 'kept', 'found', 'not', 'now', 'still', 'already', 'also', 'only', 'ok', 'okay', 'too', 'and', 'or', 'of', 'at', 'as', 'be', 'been', 'being', 'rotated', 'updated', 'removed', 'required', 'missing', 'unset', 'changed', 'expired', 'valid', 'invalid', 'refreshed', 'revoked']);
function prose(value, rest) {
  if (!/^[a-z]{1,24}$/.test(value) || !/^[ \t]+[A-Za-z]/.test(rest)) return false;
  return PROSE_WORDS.has(value);
}
// GitHub Actions permission levels: "id-token: write".
const PERMISSION = (name, value) => /^id[-_]token$/i.test(name) && /^(?:write|read|none)$/.test(value);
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
// Whether only indentation and an optional list or comment marker precede
// offset on its line. Scans backwards over that prefix only, so a long line
// with many matches stays linear.
function lineStart(text, offset) {
  let index = offset;
  const blanks = () => { while (index > 0 && (text[index - 1] === ' ' || text[index - 1] === '\t')) index -= 1; };
  blanks();
  if (index > 0 && '-*#>'.includes(text[index - 1])) { index -= 1; blanks(); }
  return index === 0 || text[index - 1] === '\n';
}
const masked = (value) => /^["']/.test(value) ? `${value[0]}${MASK}${value[0]}` : MASK;

// Secret shapes inside free text. Each match is masked in place, keeping the
// surrounding text readable. Git SHAs, checksums, ids, paths, emails and prose
// are left alone.
//
// Every rule must stay linear in the length of the text: redaction runs on
// captured logs and model output of any size. So a rule never lets an
// unbounded run be rescanned from many start positions: prefixes are
// bounded, a run that is only inspected is consumed whole with an atomic
// (?=(run))\N group and checked in a callback, and rules that look along a
// command line are scanners that visit each line once.

// curl -u user:password / --user user:password. The flag may come anywhere
// after "curl" on the same line (or open the next one).
const CURL = /\bcurl\b/g;
const CURL_USER = /(\s(?:-u|--user)(?:[ \t]+|=))(["']?)([^\s:'"]*):([^\s'"]+)\2/;
function maskCurlCredentials(text) {
  if (!text.includes('curl')) return text;
  let out = ''; let from = 0; let match;
  CURL.lastIndex = 0;
  while ((match = CURL.exec(text))) {
    const start = match.index + 4;
    const lineEnd = text.indexOf('\n', start); const end = lineEnd < 0 ? text.length : lineEnd;
    const nextEnd = lineEnd < 0 ? end : (text.indexOf('\n', lineEnd + 1) + 1 || text.length);
    const flag = CURL_USER.exec(text.slice(start, nextEnd));
    // No credential flag on this line: no later "curl" on it has one either.
    if (!flag || start + flag.index > end) { CURL.lastIndex = end; continue; }
    const [all, head, quote, user, password] = flag;
    const flagStart = start + flag.index;
    out += text.slice(from, flagStart) + (password.startsWith(MASK) ? all : `${head}${quote}${user}:${MASK}${quote}`);
    from = flagStart + all.length; CURL.lastIndex = from;
  }
  return from ? out + text.slice(from) : text;
}

// Password flags of clients that take one on the command line:
// docker login -p X, mysql -pX, sshpass -p X. The flag must belong to the
// same command (before a newline, ";", "|" or "&"). For the MySQL clients a
// spaced "-p" prompts for the password ("mysql -u root -p mydb": mydb is the
// database), so only an attached value is masked there.
const PASSWORD_COMMAND = /(?<![\w./-])(?:(?:docker|podman|nerdctl)[ \t]+login|mysql|mysqldump|mysqladmin|mariadb|sshpass)\b/g;
const PASSWORD_FLAG = new RegExp(String.raw`(\s-p)([ \t]*)(?![ \t-])(${ASSIGNED_VALUE})`, 'g');
const ATTACHED_PASSWORD_FLAG = new RegExp(String.raw`(\s-p)()(?![ \t-])(${ASSIGNED_VALUE})`, 'g');
function maskPasswordFlags(text) {
  if (!/docker|podman|nerdctl|mysql|mariadb|sshpass/.test(text)) return text;
  let out = ''; let from = 0; let match;
  PASSWORD_COMMAND.lastIndex = 0;
  while ((match = PASSWORD_COMMAND.exec(text))) {
    const start = match.index + match[0].length;
    const stop = /[\n;|&]/.exec(text.slice(start)); const end = stop ? start + stop.index : text.length;
    const flags = /^(?:mysql|mysqldump|mysqladmin|mariadb)$/.test(match[0]) ? ATTACHED_PASSWORD_FLAG : PASSWORD_FLAG;
    out += text.slice(from, start) + text.slice(start, end).replace(flags, (flag, head, gap, value) => placeholder(value) ? flag : `${head}${gap}${masked(value)}`);
    from = end; PASSWORD_COMMAND.lastIndex = end;
  }
  return from ? out + text.slice(from) : text;
}

// A Basic credential is base64 of "user:password": the value after "Basic"
// is masked only when it decodes to that shape, so "Basic authentication"
// or "Basic setup" stay readable.
function basicCredential(value) {
  if (value.replace(/=+$/, '').length % 4 === 1) return false;
  const decoded = Buffer.from(value, 'base64').toString('utf8');
  return /^[^\x00-\x1f\x7f\ufffd:]+:[^\x00-\x1f\x7f\ufffd]*$/.test(decoded);
}

// The generic sk- prefix is also used for ordinary names (sk-learn,
// "Upgrade sk-learn-upgrade-2024"). A key has a long random part: a segment
// of at least 16 letters and digits, or of at least 10 mixing both.
function skKey(value) {
  return value.slice(3).split(/[-_]/).some((part) => part.length >= 16 || (part.length >= 10 && /\d/.test(part) && /[a-z]/i.test(part)));
}

const VALUE_PATTERNS = [
  // PEM private key blocks
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, MASK],
  // JSON Web Tokens (header.payload.signature)
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g, MASK],
  // Slack incoming webhook URLs: the path is the credential
  [/\b(https?:\/\/hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9/_-]+/gi, `$1${MASK}`],
  // Feishu/Lark bot webhooks, Discord webhooks and Telegram bot tokens: the
  // path is the credential.
  [/\b(https?:\/\/open\.(?:feishu\.cn|larksuite\.com|larkoffice\.com)\/open-apis\/bot\/v2\/hook\/)[A-Za-z0-9_-]+/gi, `$1${MASK}`],
  [/\b(https?:\/\/(?:[a-z]+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[0-9]+\/[A-Za-z0-9_-]+/gi, `$1${MASK}`],
  [/\bbot[0-9]{5,}:[A-Za-z0-9_-]{30,}/g, `bot${MASK}`],
  [/\b(https?:\/\/(?:www\.)?(?:feishu\.cn|larksuite\.com)\/flow\/api\/trigger-webhook\/)[A-Za-z0-9_-]+/gi, `$1${MASK}`],
  // A bare Telegram bot token (id:35-character secret).
  [/(?<![A-Za-z0-9_-])[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, MASK],
  // userinfo with a password in any scheme://user:pass@host URL or DSN. The
  // user may be empty (redis://:pw@host) and the password may contain "@",
  // "/", "#" or "?": userinfo ends at the last "@" before whitespace or a
  // quote. host:port/path@x is not userinfo (the "password" is a port), and
  // neither is a bracketed IPv6 host (http://[::1]:8080/a@b).
  // The match starts at "://" with the scheme checked behind it, the user is
  // bounded and the rest of the run is consumed whole, so long hyphenated or
  // dotted words and repeated "x://y:z" stay linear.
  [/:\/\/(?<=\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#:@'"[\]]{0,256}:(?!\d+(?:[/?#\s'"]|$))(?=([^\s'"]*))\1/gi, (match, rest) => {
    const at = rest.lastIndexOf('@');
    return at < 0 ? match : `://${MASK}${rest.slice(at)}`;
  }],
  // A bracketed IPv6 host is not userinfo, but a "user:password@" later in
  // the URL (http://[::1]:8080/x?u=admin:pw@y) still is: the part before the
  // last "@", back to the nearest "?", "&", "=", ";" or "#" (or the path),
  // is masked when it holds a ":".
  [/:\/\/(?<=\b[a-z][a-z0-9+.-]{0,31}:\/\/)(\[[0-9A-Za-z:.%]{0,64}\](?::\d+)?)(?=([^\s'"]*))\2/gi, (match, host, rest) => {
    const at = rest.lastIndexOf('@');
    if (at < 0) return match;
    const before = rest.slice(0, at);
    const delimiter = Math.max(...['?', '&', '=', ';', '#'].map((mark) => before.lastIndexOf(mark)));
    const start = delimiter >= 0 ? delimiter + 1 : before.indexOf('/') + 1;
    const userinfo = before.slice(start);
    return userinfo.includes(':') && !userinfo.startsWith(MASK) ? `://${host}${before.slice(0, start)}${MASK}${rest.slice(at)}` : match;
  }],
  // credential-bearing query or form parameters
  [/([?&;](?:[\w.-]{0,64}(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|signature|credential)|key|sig|auth)=)[^&#\s'"]+/gi, `$1${MASK}`],
  // Authorization / Proxy-Authorization headers, with or without a scheme,
  // also as a quoted JSON member ("authorization":"Basic ...")
  [/\b((?:proxy-)?authorization["']?\s{0,16}[:=]\s{0,16}["']?)(?:(bearer|basic|token|digest|bot|apikey)\s{1,16})?([^\s"',;}]+)/gi, (match, head, scheme, value) => !scheme && placeholder(value) ? match : `${head}${scheme ? `${scheme} ` : ''}${MASK}`],
  // Cookie / Set-Cookie headers: every name=value pair on the line. The rest
  // of the line is consumed whole and masked when it holds a pair.
  [/\b((?:set-)?cookie["']?\s{0,16}:\s{0,16}["']?)(?=([^\r\n"']*))\2/gi, (match, head, rest) => rest.includes('=') ? `${head}${MASK}` : match],
  // a quoted JSON member under a credential key inside a string:
  // {"password":"..."}, {'api_key': '...'} or {"pin": 1234}. A bare number
  // is replaced by a quoted mask, so embedded JSON still parses.
  [new RegExp(String.raw`(["'])(?=[\w.-]{1,64}["']\s{0,16}:)${NAME_HINT}([A-Za-z][\w.-]{0,63})\1(\s{0,16}:\s{0,16})("(?:\\.|[^"\\])*"|'[^']*'|-?\d[\d.eE+-]*)`, 'gi'), (match, quote, name, colon, value) => {
    const inner = /^["']/.test(value) ? value.slice(1, -1) : value;
    return sensitiveEntry(name, inner) && !placeholder(inner) ? `${quote}${name}${quote}${colon}${/^["']/.test(value) ? masked(value) : `"${MASK}"`}` : match;
  }],
  // assignments under a credential name, at the start of the text or after
  // whitespace: DB_PASSWORD=..., export db_password=..., --password=...,
  // spring.datasource.password=..., "password = ..." (spaces around "="),
  // but not a comparison ("secret == other", "options.secretInput === x").
  // A plain lower-case word without spaces ("the password=reset flow") is
  // prose, not an assignment.
  [new RegExp(String.raw`(^|[\s(])(export[ \t]{1,16})?(?=[\w.-]{1,66}[ \t]{0,16}=)${NAME_HINT}(--?[A-Za-z][\w.-]{0,63}|[A-Za-z][\w.-]{0,63})([ \t]{0,16})=([ \t]{0,16})(?!=)(${ASSIGNED_VALUE})`, 'gi'), (match, lead, exported, name, before, after, value, offset, text) => {
    const bare = !name.startsWith('-') && !exported && !/^[A-Z][A-Z0-9_]*$/.test(name) && !identifierLike(name);
    if ((bare && !(before && after)) || !textSecretName(name.replace(/^-+/, '')) || placeholder(value)) return match;
    if (expression(value)) return match;
    return `${lead}${exported ?? ''}${name}${before}=${after}${masked(value)}`;
  }],
  // "name: value" under a credential name: YAML and log lines at the start of
  // a line (password: ..., api_key: ...) and header-style names anywhere
  // (X-Api-Key: ..., X-Auth-Token: ...). Authorization and Cookie have their
  // own rules above.
  [new RegExp(String.raw`(^|[\s{,;(\["'])(?=[\w.-]{1,64}:[ \t])${NAME_HINT}([A-Za-z][\w.-]{0,63}):[ \t]{1,64}(?:(bearer|basic|token|bot)[ \t]{1,16})?(${ASSIGNED_VALUE})`, 'gi'), (match, lead, name, scheme, value, offset, text) => {
    if (/^(?:proxy-)?authorization$|^(?:set-)?cookie$/i.test(name) || !textSecretName(name) || placeholder(value)) return match;
    if (!identifierLike(name) && !lineStart(text, offset + lead.length)) return match;
    const next = text.slice(offset + match.length, offset + match.length + 160);
    if (!scheme && (expression(value) || PERMISSION(name, value) || prose(value, next))) return match;
    return `${lead}${name}: ${scheme ? `${scheme} ` : ''}${masked(value)}`;
  }],
  // space-separated command-line flags under a credential name:
  // --password hunter2, --api-key abc (not --password-file /path)
  [new RegExp(String.raw`(^|[\s(])(?=--[\w.-]{1,64}[ \t])${NAME_HINT}(--[A-Za-z][\w.-]{0,63})[ \t]{1,16}(?!-)(${ASSIGNED_VALUE})`, 'gi'), (match, lead, name, value) =>
    /^--no-/i.test(name) || !textSecretName(name.slice(2)) || placeholder(value) ? match : `${lead}${name} ${masked(value)}`],
  maskCurlCredentials,
  maskPasswordFlags,
  // a bare bearer credential in text
  [/\b(bearer\s{1,16})[A-Za-z0-9._~+/-]{16,}=*/gi, `$1${MASK}`],
  // a bare Basic credential in text: Basic dXNlcjpwYXNzd29yZA==
  [/\b(basic[ \t]{1,8})([A-Za-z0-9+/]{8,512}={0,2})(?![A-Za-z0-9+/=])/gi, (match, head, value) => basicCredential(value) ? `${head}${MASK}` : match],
  // well-known token formats
  [/(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposre]-[A-Za-z0-9-]{10,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{16,}|SG\.[A-Za-z0-9_-]{16,32}\.[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9])/g, MASK],
  // the generic sk- prefix. It must not follow "-", "/", "." or ":" either,
  // so identifiers such as task-sk-0123... or tool:sk-... are left alone.
  [/(?<![A-Za-z0-9_./:-])sk-[A-Za-z0-9][A-Za-z0-9_-]{15,}(?![A-Za-z0-9])/g, (match) => skKey(match) ? MASK : match]
];

export function redactString(value) {
  if (typeof value !== 'string' || value.length < 8) return value;
  let result = value;
  for (const rule of VALUE_PATTERNS) result = typeof rule === 'function' ? rule(result) : result.replace(rule[0], rule[1]);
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
