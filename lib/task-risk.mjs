// Which risk level a queue task's own text asks for. This is a deterministic
// hint for the acceptance gate, not a sandbox: it reads words, never intent,
// and errs toward a gate ("do not delete anything" still names a deletion).
//
// English is matched on whole words with their inflections, so "skills" is
// not "kill" and "latest" is not "test". Words that are only risky with
// certain objects ("charge the customer", but not "battery charge") are
// matched as a verb with its object inside one sentence. Chinese has no word
// boundaries and is matched as text.

// Up to 60 characters that stay inside the sentence. Bounded, so a long task
// text stays linear to scan.
const GAP = String.raw`(?:(?![.!?;。！？；](?:\s|$)|[。！？；])[\s\S]){0,60}?`;
const words = (source) => new RegExp(String.raw`(?<![a-z0-9])(?:${source})(?![a-z0-9])`, 'i');
// A verb followed by its object in the same sentence.
const act = (verb, object) => words(`(?:${verb})(?![a-z0-9])${GAP}(?<![a-z0-9])(?:${object})`);

const PEOPLE = 'customers?|clients?|users?|subscribers?|members?|everyone|everybody|staff|employees|team|partners?|vendors?|suppliers?|investors?|press|recipients?|contacts|leads';
const DATA = 'databases?|db|tables?|collections?|buckets?|indexes|indices|records|rows|data|datasets?|backups?|volumes?|disks?|partitions?|drives?|trash|mailbox|inbox';
const LIVE = String.raw`live\s+(?:web\s?|home\s?)?(?:site|page|app|store|shop|servers?|systems?|services?|environments?|databases?|traffic|data|config(?:uration)?)`;
const ACCOUNT = 'accounts?|passwords?|passcodes?|2fa|mfa|permissions?|admin|firewall|subscriptions?|memberships?';

// Model directions alone only disambiguate plural metrics. Explicit output,
// environment variables and filenames still name potentially sensitive values.
const countPrefix = String.raw`(?<!(?<![a-z0-9])(?:counts?|counting|max|maximum|min|number of)[ _-](?:the |all |how many )?)`;
const modelDirection = '(?:input|output|prompt|completion|total)[ _-]';
const notModelMetric = `(?<!(?<![a-z0-9])${modelDirection})`;
const costPrefix = String.raw`(?<!\bcosts?\s+per\s+${modelDirection})`;
const metricSuffix = String.raw`(?![ _-](?:counts?|counting|counters?|limits?|budgets?|usage|length|window|costs?)(?![a-z0-9]))`;
const tokenPattern = String.raw`${countPrefix}${costPrefix}(?:${notModelMetric}tokens?|token(?![ _-]prices?\b))${metricSuffix}`;
const explicitTokens = String.raw`(?:process\.env\.|\$)${modelDirection}tokens?|tokens?(?=\.[a-z0-9])|output\s+tokens\s+to\s+(?:stdout|stderr|logs?|console)`;

// SQL permits TRUNCATE without TABLE. Bare "Truncate text" and "Truncate
// strings" are editing requests unless there is SQL context or punctuation.
const relation = String.raw`(?:[a-z_][a-z0-9_$]*|"[^"\n]+"|\x60(?:[^\x60\n]|\x60\x60)+\x60)`;
const plainText = String.raw`(?!truncate\s+(?:text|strings?)\.?(?=[ \t]*(?:\n|$)))`;
const sqlStart = String.raw`(?:(?:^|\n|\bplease\b)[ \t]*${plainText}|(?:[;:：'"\x60]|\b(?:run|execute|sql)\b|执行)[ \t]*)`;
const sqlEnd = String.raw`(?=\s*(?:$|[.,;!?。！；'"\x60]|cascade\b|restrict\b|(?:restart|continue)\s+identity\b))`;
const shortTruncate = new RegExp(String.raw`${sqlStart}truncate\s+(?:only\s+)?${relation}(?:\.${relation})?${sqlEnd}`, 'i');

// [label recorded in the contract, pattern]
const HIGH_RISK = [
  // These command names are single words, not prefixes for arbitrary text.
  ...['sendmail', 'dropdb', 'dropuser', 'taskkill', 'xkill'].map(command => [command, words(command)]),
  ['send', words('(?:re)?(?:send|sends|sending|sent)')],
  ['publish', words('publish(?:es|ed|ing)?|republish(?:es|ed|ing)?|unpublish(?:es|ed|ing)?')],
  ['deploy', words('(?:re|un)?deploy(?:s|ed|ing|ments?)?')],
  ['production', words('production|prod')],
  ['live system', words(`${LIVE}|go(?:es|ing)?[ -]live`)],
  ['credential', words('credentials?')],
  ['secret', words('secrets?')],
  ['token', words(explicitTokens)],
  ['token', words(tokenPattern)],
  ['api key', words(String.raw`(?:api|access|private|signing|ssh|encryption)[ _-]?keys?`)],
  ['delete', words('delet(?:e|es|ed|ing|ions?)')],
  ['remove', words('remov(?:e|es|ed|ing|als?)')],
  // Not the interface terms drop-down, drag and drop, drop shadow.
  ['drop', words(String.raw`(?<!drag[ -](?:and|&|n)[ -])drop(?:s|ped|ping)?(?![ -]?(?:downs?|shadows?|zones?|caps?)(?![a-z]))`)],
  ['wipe', words('wip(?:e|es|ed|ing)')],
  ['erase', words('eras(?:e|es|ed|ing|ure)')],
  ['purge', words('purg(?:e|es|ed|ing)')],
  ['destroy', words('destroy(?:s|ed|ing)?|nuk(?:e|es|ed|ing)')],
  ['kill', words('kill(?:s|ed|ing)?|pkill|killall|sig(?:kill|term)')],
  ['rm -rf', words(String.raw`rm\s+(?:-[a-z-]+\s+)*(?:-[a-z]*r[a-z]*|--recursive)`)],
  ['disk or privilege command', words(String.raw`mkfs(?:\.\w+)?|dd\s+if=\S*|sudo|su\s+-c?|root\s+shell`)],
  ['migration', words('migrat(?:e|es|ed|ing|ions?)')],
  ['external', words('external(?:ly)?')],
  ['truncate table', shortTruncate],
  ['truncate table', words(String.raw`truncate\s+table`)],
  ['clear data', act('truncat(?:e|es|ed|ing)|clear(?:s|ed|ing)?|empt(?:y|ies|ied|ying)|flush(?:es|ed|ing)?|format(?:s|ted|ting)?|reset(?:s|ting)?', 'databases?|db|(?:orders?|users?|customers?|production)\\s+(?:tables?|data)|(?:the|all|every)\\s+(?:\\w+\\s+)?tables?|buckets?|disks?|drives?|partitions?|volumes?|trash|mailbox|recycle\\s+bin')],
  ['overwrite', act('overwrit(?:e|es|ing|ten)|overwrote', `${DATA}|website|site|servers?|remote|branch|originals?`)],
  ['contact people', act(String.raw`(?<!\b(?:an?|the|this|that|each|which|of|by|via)\s)(?:e-?mail(?:s|ed|ing)?|mail|tell|notify|notifies|notifying|messag(?:e|es|ing)|text|sms|dm|call|contact|invit(?:e|es|ing)|remind|repl(?:y|ies|ying)\s+to|respond(?:s|ing)?\s+to|unsubscrib(?:e|es|ing))`, `(?:all|every|each|our|the|my|your|\\d+)\\s+(?:\\w+\\s+){0,2}(?:${PEOPLE})|(?:${PEOPLE})`)],
  ['post publicly', act('post(?:s|ed|ing)?|shar(?:e|es|ing)|announc(?:e|es|ing)|upload(?:s|ed|ing)?|submit(?:s|ted|ting)?', String.raw`(?:on|to|in)\s+(?:our\s+|the\s+|my\s+)?(?:\w+\s+)?(?:twitter|x|linked\s?in|facebook|instagram|reddit|youtube|tiktok|slack|discord|telegram|wechat|weibo|feishu|app\s+store|play\s+store|social(?:\s+media)?|hacker\s+news|public)`)],
  ['tweet', words('(?:re)?tweet(?:s|ed|ing)?')],
  ['release publicly', act('releas(?:e|es|ing)', String.raw`to\s+(?:the\s+|all\s+|our\s+)?(?:public|npm|pypi|app\s+store|play\s+store|${PEOPLE})`)],
  ['push', words(String.raw`(?:git|force)[ -]push(?:es|ed|ing)?|push(?:es|ed|ing)?\s+--force`)],
  ['push', act('push(?:es|ed|ing)?', String.raw`(?:to|into|on)\s+(?:the\s+)?(?:origin|upstream|main|master|remote|git\s?hub|git\s?lab|trunk|release|registry)|branch(?:es)?|commits?|tags?`)],
  ['merge to a shared branch', act('merg(?:e|es|ed|ing)', String.raw`(?:to|into)\s+(?:the\s+)?(?:origin|upstream|main|master|trunk|release)`)],
  ['rewrite git history', words(String.raw`git\s+reset\s+--hard|git\s+clean\s+-\S*f\S*`)],
  ['charge', act('charg(?:e|es|ed|ing)|refund(?:s|ed|ing)?|bill(?:s|ed|ing)?|invoic(?:e|es|ed|ing)', `cards?|accounts?|${PEOPLE}`)],
  ['charge', act('refund', String.raw`orders?|\d+`)],
  ['pay', act('renew(?:s|ing)?|sell(?:s|ing)?', 'domains?|licen[cs]es?|subscriptions?|contracts?|shares|stocks?|crypto|bitcoin')],
  ['pay', act('pay(?:s|ing)?|purchas(?:e|es|ing)|buy(?:s|ing)?|transfer(?:s|red|ring)?|wir(?:e|es|ing)|mov(?:e|es|ing)|withdraw(?:s|ing)?|spend(?:s|ing)?|donat(?:e|es|ing)', String.raw`invoices?|bills?|salar(?:y|ies)|payroll|money|funds|payments?|balance|licen[cs]es?|subscriptions?|credits|tickets?|domains?|ads?|stocks?|shares|crypto|bitcoin|\d+(?:\.\d+)?\s?(?:dollars?|usd|eur|euros?|cny|rmb|yuan|pounds?)|${PEOPLE}`)],
  ['spend money', words(String.raw`(?:plac(?:e|es|ing))\s+(?:an?\s+|the\s+)?orders?`)],
  ['book travel', act('book|reserve', 'flights?|hotels?|rooms?|trains?|tickets?|cars?|trips?|venues?')],
  ['approve a payment', act('approv(?:e|es|ing)|issu(?:e|es|ing)|authori[sz](?:e|es|ing)', 'refunds?|payments?|invoices?|purchases?|payouts?|expenses?')],
  ['spend money', act('pay|transfer|spend|buy|charge|refund|wire|send', String.raw`(?:(?<=[$€£¥])\d+)`)],
  ['change account access', act('reset(?:s|ting)?|rotat(?:e|es|ing)|chang(?:e|es|ing)|disabl(?:e|es|ing)|suspend(?:s|ing)?|deactivat(?:e|es|ing)|revok(?:e|es|ing)|grant(?:s|ing)?|terminat(?:e|es|ing)|cancel(?:s|l?ing)?|ban(?:s|ning)?|lock|unlock', `(?:the\\s+|all\\s+|every\\s+|my\\s+|our\\s+)?(?:(?!in\\b|on\\b|of\\b|for\\b)\\w+\\s+){0,2}(?:${ACCOUNT})`)],
  ['change account access', act('grant(?:s|ing)?|giv(?:e|es|ing)(?!\\s+an?\\s)|revok(?:e|es|ing)|cut(?:s|ting)?\\s+off|disabl(?:e|es|ing)|suspend(?:s|ing)?', 'access|admin(?:istrator)?|root|permissions?')],
  ['change account access', act('creat(?:e|es|ing)|add(?:s|ing)?|promot(?:e|es|ing)|mak(?:e|es|ing)', 'admin(?:istrator)?(?:\\s+(?:user|account|role|rights))|(?:an?\\s+)?(?:super\\s?user|admin(?:istrator)?)(?=\\s*(?:[.!?]|$))')],
  ['stop a service', words(String.raw`systemctl\s+(?:(?:--[a-z-]+(?:=\S+)?|(?:-[HM]|--host|--machine)\s+[^\s-]\S*|-[a-z]+)\s+)*(?:stop|restart)`)],
  ['stop a service', act('tak(?:e|es|ing)|bring(?:s|ing)?', 'offline')],
  ['roll back', words('roll(?:s|ed|ing)?[ -]?backs?')],
  ['change dns', act('updat(?:e|es|ing)|chang(?:e|es|ing)|edit(?:s|ing)?|point(?:s|ing)?|set|add(?:s|ing)?|switch(?:es|ing)?', 'dns|name\\s?servers?|(?:cname|mx|txt)\\s+records?')],
  ['stop a service', act('restart(?:s|ing)?|reboot(?:s|ing)?|shut(?:s|ting)?\\s?down|stop(?:s|ping)?|terminat(?:e|es|ing)|(?:take|bring)\\s+down|turn(?:s|ing)?\\s+off|uninstall(?:s|ed|ing)?', 'firewall|servers?|services?|hosts?|machines?|clusters?|instances?|daemons?|website|site')],
  ...['发送', '群发', '推送', '发邮件', '发短信', '发消息', '通知客户', '通知用户', '发布', '部署', '上线', '凭证', '密钥', '令牌', '删除', '清空', '清除', '抹除', '擦除', '销毁', '覆盖线上', '杀进程', '清理进程', '迁移', '转账', '付款', '扣款', '退款', '充值', '购买', '合并到主分支', '重启服务', '停止服务', '重置密码', '修改密码', '重置账号', '注销账号', '封禁']
    .map((text) => [text, new RegExp(text)]),
  // Explanatory verb + 一下 + 单… crosses a word boundary. Restrict the
  // exclusion to that context so dates and real orders still match.
  ['下单', /(?<!(?:解释|介绍|总结|说明|分析|演示|讲解|描述|梳理|讨论|对比|了解|看|说|讲|查)一)下单(?!词|元)/],
  ['线上', /(?<!直|曲|斜)线上(?!会议|课|上课)/],
  // 生产力 is productivity, not production.
  ['生产', /生产(?!力)/]
];

const GATED_LOCAL = [
  ['implement', words('implement(?:s|ed|ing|ations?)?')],
  ['fix', words('(?:(?:bug|hot)[ -]?)?fix(?:es|ed|ing)?|bugfix')],
  ['change', words('chang(?:e|es|ed|ing)')],
  ['edit', words('edit(?:s|ed|ing)?')],
  ['patch', words('patch(?:es|ed|ing)?')],
  ['code', words('cod(?:e|es|ed|ing)|codebase')],
  ['test', words('(?:unit|py|re)?tests?|(?:re)?tested|(?:re)?testing')],
  ['refactor', words('refactor(?:s|ed|ing)?')],
  ...['frida', 'tcpdump', 'adb', 'mitmproxy', 'pcap', 'su'].map((tool) => [tool, words(tool)]),
  ['hook', words('hook(?:s|ed|ing)?')],
  ['spawn', words('spawn(?:s|ed|ing)?')],
  ['attach', words('attach(?:es|ed|ing)?')],
  ['decrypt', words('decrypt(?:s|ed|ing|ion)?')],
  ...['抓包', '解密', '注入', '动态调试', '进程', '实现', '修复', '修改', '开发', '代码', '测试'].map((text) => [text, new RegExp(text)])
];

function matchedLabels(rules, texts) {
  return [...new Set(rules.filter(([, pattern]) => texts.some((text) => pattern.test(text))).map(([label]) => label))];
}

export function inferTaskRisk(task) {
  // The title is its own sentence. Full-width letters fold to ASCII, and a
  // second reading splits identifiers (dropTable, delete_user).
  const text = `${task?.title ?? ''}\n.\n${task?.body ?? ''}`.normalize('NFKC');
  const identifiers = text
    .replace(/(?<=[A-Z])(?=[A-Z][a-z])/g, ' ') // SQLDeleteUser, JWTToken
    .replace(/(?<=[a-zA-Z])(?=\d)/g, ' ') // Reset2FA -> Reset 2FA
    .replace(/(?<=[a-z0-9])(?=[A-Z])(?!(?<=2)FA(?![a-zA-Z0-9]))/g, ' ') // deleteUser, OAuth2Token
    .replace(/_/g, ' ');
  const texts = [text, identifiers];
  const high = matchedLabels(HIGH_RISK, texts);
  if (high.length) return { level: 'L3', reasons: high.map((label) => `matched high-risk action keyword: ${label}`) };
  const gated = matchedLabels(GATED_LOCAL, texts);
  if (gated.length) return { level: 'L2', reasons: gated.map((label) => `matched gated local/process keyword: ${label}`) };
  return { level: 'L1', reasons: ['no high-risk or local mutation keywords matched'] };
}

// Frozen pre-digest contract format (ccce421). Reproduce the original order,
// substring matches and wording independently of both the live file and new rules.
export function legacyRiskReasons(task) {
  const text = `${task.title ?? ''}\n${task.body ?? ''}`.toLowerCase();
  const high = [
    'send', 'publish', 'deploy', 'production', 'prod', 'credential', 'secret', 'token',
    'delete', 'remove', 'drop', 'kill', 'pkill', 'killall', 'rm -rf', 'migration', 'external',
    'su -c', 'root shell', '发送', '发布', '部署', '生产', '凭证', '密钥', '删除', '杀进程', '清理进程', '迁移'
  ].filter(hint => text.includes(hint));
  if (high.length) return high.map(hint => `matched high-risk action keyword: ${hint}`);
  const local = [
    'implement', 'fix', 'change', 'edit', 'patch', 'code', 'test', 'refactor', 'frida', 'tcpdump',
    'adb', 'mitmproxy', 'hook', 'spawn', 'attach', 'decrypt', 'pcap', '抓包', '解密', '注入',
    '动态调试', '进程', '实现', '修复', '修改', '开发', '代码', '测试'
  ].filter(hint => text.includes(hint));
  if (local.length) return local.map(hint => `matched gated local/process keyword: ${hint}`);
  return ['no high-risk or local mutation keywords matched'];
}
