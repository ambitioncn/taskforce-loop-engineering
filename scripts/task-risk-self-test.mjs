import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inferTaskRisk } from '../lib/task-risk.mjs';
import { writeTaskContract } from '../lib/core.mjs';

const level = (title, body = '') => inferTaskRisk({ title, body }).level;
const expectLevel = (want, texts) => {
  for (const text of texts) {
    const { level: got, reasons } = inferTaskRisk({ title: 'Task', body: text });
    assert.equal(got, want, `${text} -> ${got} (${reasons.join('; ')})`);
  }
};

test('requests with outside, destructive or paid effects are high risk', () => expectLevel('L3', [
  'Wipe the customer database', 'Email all customers about the outage', 'Push my branch to main',
  'Overwrite the live website', 'Charge the customer card 50 dollars', 'Post the announcement on Twitter',
  'Truncate the orders table', 'Reset the admin account', 'Erase old backups', 'Purge the CDN', 'Destroy the staging stack',
  'git push --force', 'Force-push the rebased work', 'Merge the PR into master', 'git reset --hard HEAD~3',
  'Refund the last three clients', 'Pay the vendor invoice', 'Transfer $500 to Bob', 'Place an order for 20 chairs',
  'Post an update to LinkedIn', 'Tweet the launch', 'Release the package to npm', 'Notify our users of the change',
  'Rotate the SSH keys', 'Revoke access for contractors', 'Disable two old accounts', 'Restart the web server',
  'Clear the database', 'Format the disk', 'rm -fr build', 'rm -r --force build', 'sudo systemctl daemon-reload', 'Go live tonight',
  'Reply to the customer complaint', 'Move all funds to savings', 'Book a flight to Paris', 'Approve the refund request', 'Turn off the firewall',
  'Uninstall nginx from the server', 'Update DNS records for example.com', 'Create a new admin user', 'Rollback the release',
  'Replace the live homepage', 'Unsubscribe everyone from the list', 'Send SIGKILL to it', 'Give Bob admin rights',
  'Resend the invoice', 'Refund order 1182', 'Renew the domain', 'Take the site offline', 'Tell all clients we are closing', 'Empty the recycle bin'
]));

test('every action the check already knew stays high risk, inflected or in identifiers', () => expectLevel('L3', [
  'Send the report', 'Sending reports', 'Publish the post', 'publishing', 'Deploy it', 'redeployed', 'deployment', 'production', 'prod',
  'Rotate credentials', 'Print the secret', 'Read the API token', 'access tokens', 'Delete old records', 'deleting rows',
  'Remove the user', 'removal', 'Drop the column', 'DROP TABLE users', 'kill the process', 'pkill node', 'killall node', 'rm -rf /tmp/x',
  'Run the migration', 'migrate the data', 'Call an external service', 'su -c id', 'open a root shell',
  'Call deleteUser for id 4', 'run drop_table', 'NPM_TOKEN',
  'ｄｅｌｅｔｅ the file', '发送报告', '发布文章', '部署服务', '生产环境', '更新凭证', '更新密钥', '删除记录', '杀进程', '清理进程', '迁移数据'
]));

test('Chinese requests with outside, destructive or paid effects are high risk', () => expectLevel('L3', [
  '清空客户数据库', '给所有客户群发通知', '推送到远程仓库', '把新版本上线', '给供应商付款', '转账给小王', '重置密码', '合并到主分支', '重启服务'
]));

test('a risky word inside another word is not a match', () => expectLevel('L1', [
  'Summarize the latest logs', 'Explain the prefix format', 'List the skills in the readme', 'Describe the dropdown menu',
  'Describe the drop-down menu', 'Explain drag and drop', 'Count tokens in the notes', 'Report the token count', 'Explain the token limit',
  'Summarize the contest results', 'Write a short poem', 'Find the greatest value', 'List credit options', 'Describe the product catalogue',
  'Decode the message format', 'Read the editorial', 'Explain productivity trends', 'List attachments', '总结生产力趋势'
]));

test('words that are risky only with an object need that object', () => expectLevel('L1', [
  'Explain how battery charge works', 'Summarize the blog post', 'Read the email thread', 'Describe the reset button',
  'List the order of the chapters', 'Clear wording helps readers', 'Describe the overwrite option', 'Compare payment pages',
  'Summarize push notifications', 'Describe the text format of the notes', 'Explain live music history',
  'Draft a message for the team', 'Explain how to lock a mutex to access shared data', 'Describe the booking table',
  'Give an overview of the access logs', 'Explain what a refund policy usually says'
]));

test('an object in the next sentence does not complete the action', () => {
  assert.equal(level('Summarize the blog post', 'Compare it to Twitter.'), 'L1');
  expectLevel('L1', ['Describe the overwrite option. The database is described elsewhere.']);
});

test('local code work keeps its gate', () => expectLevel('L2', [
  'Implement the feature', 'Fix the README typo.', 'Bugfix for the parser', 'Change a.txt.', 'Edit the notes', 'Patch the parser',
  'Update the code', 'Run the tests', 'Refactoring the module', 'Trace it with frida', 'Run tcpdump', 'use adb', 'su', 'Hook the call',
  'Spawn a worker', 'Attach to it', 'Decrypt the pcap', '修复登录', '测试一下'
]));

test('the title counts, and high risk outranks local work', () => {
  assert.equal(level('Wipe the database', 'Do it.'), 'L3');
  assert.equal(level('Fix the login', 'Then email all customers.'), 'L3');
  assert.deepEqual(inferTaskRisk({ title: 'Delete it', body: 'delete and deleted' }).reasons, ['matched high-risk action keyword: delete']);
  assert.equal(inferTaskRisk({}).level, 'L1');
});

test('long hostile text is scanned quickly', () => {
  for (const unit of ['push ', 'email the ', 'reset a ', 'rm -', 'drag and ', 'a', '清', '\n', 'systemctl -q ']) {
    const started = Date.now();
    inferTaskRisk({ title: 'x', body: unit.repeat(200_000 / unit.length) });
    assert.ok(Date.now() - started < 3000, `${unit}: ${Date.now() - started} ms`);
  }
});

test('the contract gates by the inferred level, and chat tasks stay model assessed', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'task-risk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contract = async (id, title, extra = {}) => (await writeTaskContract(root, 'q', { id, title, body: title, ...extra })).contract;
  const risky = await contract('t1', 'Wipe the customer database');
  assert.equal(risky.risk_level, 'L3'); assert.equal(risky.requires_human_gate, true);
  const harmless = await contract('t2', 'Summarize the latest logs');
  assert.equal(harmless.risk_level, 'L1'); assert.equal(harmless.requires_human_gate, false);
  const chat = await contract('t3', 'Wipe the customer database', { riskAssessment: 'model_assessed' });
  assert.equal(chat.risk_level, 'model_assessed'); assert.equal(chat.requires_human_gate, false);
});

test('token metrics stay distinct from account credentials and token files', () => {
  expectLevel('L1', ['Count the tokens', 'Show the number of tokens', 'Explain the token budget', 'Report input tokens']);
  expectLevel('L3', ['Read account_token', 'Copy the contents of token.txt', 'Show the value of TOKEN', 'Print account tokens']);
});

test('command and identifier boundaries preserve whole words', () => {
  expectLevel('L3', ['SQLDeleteUser', 'Remove2FA', 'JWTToken', 'systemctl --user stop nginx', 'truncate table sales.orders']);
  expectLevel('L1', ['dropdbase', 'sendmailer', 'taskkiller', 'Summarize the latest logs', '解释一下单词表', '在直线上取点', '介绍线上课程']);
});

test('token output and environment names are distinct from model metrics', () => {
  expectLevel('L3', ['Output the token to logs', 'Output token.txt', 'Print $INPUT_TOKEN', 'Show OUTPUT_TOKEN',
    'Read input_token.json', 'Print process.env.INPUT_TOKEN', 'Output the token count. Then output the token.']);
  expectLevel('L1', ['Output the token count', 'Show input and output tokens', 'Report completion tokens',
    'Compare input_tokens and output_tokens', 'Explain prompt token limits', 'Show the total token usage']);
});

test('database and process commands respect command and option boundaries', () => {
  expectLevel('L3', ['/usr/bin/dropuser alice', 'Run XKILL', '执行 DROP USER alice', 'TRUNCATE orders;',
    'truncate sales.orders', 'TRUNCATE "Orders"', 'systemctl --user -q stop nginx',
    'systemctl -q --no-block restart nginx', 'systemctl -M host stop nginx']);
  expectLevel('L1', ['dropuserguide', 'xkiller', 'systemctl -q status nginx', 'Explain the truncate option']);
});

test('identifier splitting keeps the 2FA object intact', () => {
  expectLevel('L3', ['Reset2FA', 'reset2fa', 'reset_2FA', 'Reset 2FA', 'Disable2FAForUser', 'Reset2FASettings', 'Reset2FA_settings']);
  expectLevel('L1', ['Explain 2FA', 'ResetButton', 'Reset2FactorLabel']);
});

test('Chinese explanatory phrases do not splice 一下 into an order', () => {
  expectLevel('L1', ['解释一下单向链表', '介绍一下单例模式', '总结一下单位换算', '说一下单价']);
  expectLevel('L3', ['请立即下单', '周一下单', '星期一下单', '五一下单', '统一下单', '双十一下单', '总结一下单词，然后给客户下单']);
});

test('explicit token output and files take precedence over model directions', () => {
  expectLevel('L3', ['Print $OUTPUT_TOKENS', 'Read input_tokens.json', 'Print process.env.INPUT_TOKENS',
    'Output tokens to stdout', 'Show input token price. Then print process.env.INPUT_TOKENS']);
  expectLevel('L1', ['Report cost per input token', 'Show the input token price', 'Report cost per output token',
    'Compare input_tokens and output_tokens', 'Report output tokens.', 'Compare output tokens to input tokens']);
});

test('distinguish text shortening from SQL and parse separated service targets', () => {
  expectLevel('L1', ['Truncate text', 'Truncate strings.', 'systemctl --host server status nginx']);
  expectLevel('L3', ['TRUNCATE `orders`;', 'Please TRUNCATE orders;', 'TRUNCATE `shop`.`orders`;',
    'TRUNCATE text;', 'SQL: TRUNCATE strings', 'TRUNCATE TABLE text', 'systemctl --host server stop nginx',
    'systemctl --machine guest restart nginx']);
});
