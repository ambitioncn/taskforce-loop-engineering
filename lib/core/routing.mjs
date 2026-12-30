// Reading chat messages and sending them to the right place.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { syncDirectory } from '../durable-file.mjs';
import { withFileMutex } from '../file-mutex.mjs';
import { exists, listJson, normalizeLoopId, readJson, writeJson } from './base.mjs';
import {
  ensureQueueDirs, findTaskFile, lastTaskTransition, queueDirFor, queueSubdirFor, safeTaskId,
  taskRuntimeDirFor
} from './queue-files.mjs';
import {
  acceptedTerminalRecord, gateProjectMetadata, inferProjectSpec, projectAcceptanceRecord, projectSpecs,
  RELAY_TASK_SUBDIRS, relayBacklogItems
} from './project-store.mjs';
import { closeWaitingGatesForTask, reconcileProjectGates, withGateLock } from './gate-store.mjs';
import { summarizeLoopRuns } from './queue-status.mjs';
import {
  enqueueTask, routeJournal, routeTransaction, taskSourceFromOptions, taskSourceOptions
} from './queue-store.mjs';
import { queueCancel, queueRequeue, sameRouteGeneration } from './queue-ops.mjs';
import { appendActiveTaskAmendment, sameConversation } from './amendments.mjs';
import { resolveHumanInput } from './human-input.mjs';
import { projectItemDecide } from './project.mjs';
import {
  changeReplyMessage, changeRequestMessage, decodeFeishuIds, projectChangeCancel, projectChangeConfirm,
  projectChangeRequest, projectChangeRevise, projectChangeShow, relayTaskSnapshot
} from './project-change.mjs';
import {
  continueProjectRequest, enqueueRelayItem, pendingProjectChange, projectRelayLock, projectRelayRuns,
  relayBacklogView, relayItemBlocker
} from './relay.mjs';

// Whether a chat message orders work through the loop (execute: enqueue;
// replacement requires an explicit directive), asks about it
// (status: read-only) or is neither (direct). Running a question as an order
// stops real work, while a missed order costs a rephrase (the chat agent is
// told to re-route with an explicit prefix), so anything that reads as a
// question, a negation or a description of past work is not an order.
// The message is judged clause by clause: the clause holding the order
// decides, so "用loop跑完，好吗？" orders and "用loop跑完了吗？谢谢" asks.
const LOOP_CLAUSE_SPLIT = /([,.!?;\n。、…~]+)/;
const LOOP_USE = /(?:用|让|叫)\s*loop(?:\s*engineering)?|^\s*loop(?:\s*engineering)?(?=\s*[\u4e00-\u9fff])/gim;
const LOOP_VERB_SOURCE = '解决|执行|完成|跑完|跑一下|处理|修复|修好|修一下|对齐|补齐|增强|开发|构建|重构|搞定|做完|做好|实现|优化|开始|部署|上线|绕过|避开|跳过|bypass|evade';
const LOOP_VERB = new RegExp(LOOP_VERB_SOURCE, 'gi');
const LOOP_ORDER_PHRASE = /走\s*loop|交给\s*loop|继续(?:当前|这个)?\s*loop|给(?:当前|这个)?\s*loop\s*(?:补充|增加|加)|(?:继续|开始|推进)[^,.!?;\n。]{0,40}?(?:开发|建设|完善|增强)[^,.!?;\n。]{0,40}?(?:loop engineering|loop-engineering|task-runner)|丢进[^,.!?;\n。]{0,40}?loop|入队|enqueue|run[- ]?queue|立刻执行|立即执行|\buse\s+(?:loop engineering|the\s+loop)\b|\brun\s+(?:this|it|the\s+task)\b[^,.!?;\n]{0,60}?\b(?:through|with)\s+(?:loop engineering|the\s+loop)|continue\s+(?:the\s+)?(?:current\s+)?loop|amend\s+(?:the\s+)?(?:current\s+)?loop/gi;
const LOOP_NEGATED = /(?:不要|不用|别|先别|无需|不必|没有|没|未|不|don'?t|do\s+not|never|not|no\s+need\s+to)\s*$/i;

// Right before the order (not anywhere earlier, where such words usually
// describe the task: "把刚才那个任务丢进loop", "不用确认了 走 loop"): a
// negation ("我不想用loop修复"), a hypothetical or consideration ("要是用loop…",
// "我在考虑用loop…") or past narration with its subject ("上周我们用loop修复…").
const LOOP_NOT_ORDER_FRAME = /(?:(?:不想|不需要|(?<!要)不要|不用|用不着|不必|无需|没必要|不必要|不该|不应该|(?<!能)不能|别|先别|没说|并没有?|没有?|不是|谁)(?:再|要|去|想|让|让你|说要)?|没让你|要是|假如|假设|万一|在考虑|考虑一下|考虑|在想|打算|明天|后天|下次|下回|晚点|晚些|以后|改天|回头|过会儿|(?:上周|昨天|前天|之前|上次|以前|当时|刚才)(?:我们|我|你|你们|他们|大家)(?:已经)?|已经)\s*$/;

// A question or doubt about the order after it: an A-not-A interrogative
// anywhere ("…会不会太慢", "…合适不合适"), a cost or duration question at the
// end ("…要花多少钱"), or a hedge ("…可能会有风险"). Not words inside the task
// ("修复多少钱显示错误", "'可能存在'提示文案").
const LOOP_AFTER_QUESTION = /会不会|合适不合适|合不合适|要不要|行不行|好不好|能不能|可不可以|可能会|也许会|恐怕|(?:多少钱|多久|多长时间)[\s。.!！？?]*$/;

// English counts only in command position.
const LOOP_ENGLISH_COMMAND_PREFIX = /^\s*(?:(?:please|pls|now|then|and|so|just|ok|okay|hey|go ahead and|you should|i want you to|i'd like you to|i need you to|can you|could you|would you|will you|i want to|i'd like to|let's|let us|we should|we need to)\b[\s,]*)*$/i;
const LOOP_BARE_ORDER = /^(?:入队|enqueue|run[- ]?queue|立刻执行|立即执行)$/i;
const LOOP_QUESTION_FRAME = /是不是|是否|有没有|会不会|怎么|如何|为什么|为啥|还不|就不能|难道|\b(?:did|do|does|have|has|is|are|was|were|how|why|what|when|where|which|who)\b/i;
const LOOP_POLITE_FRAME = /能不能|可不可以|可以|能否|麻烦|请|帮我|你能|\b(?:can|could|would|will)\s+you\b|\bplease\b/i;
const LOOP_POLITE_TAIL = /^\s*(?:好吗|好不好|可以吗|可以不|行吗|行不行|ok吗|okay|ok|好|行|可以|吧|呗|谢谢|多谢|thanks|thank you|please)\s*$/i;
const LOOP_TRAILING_NOISE = /[\s\p{Extended_Pictographic}\u{FE0F}\u{200D})\]）」』"'“”]+$/u;
const LOOP_COURTESY_TAIL = /(?:谢谢|多谢|谢啦|thanks|thank you|thx|我在等)$/i;
const LOOP_QUESTION_END = /(?:吗|嘛|么|没|没有|了没|不|了|呢|多久|多长时间|怎么样|怎样|如何|为什么|为啥|哪些|哪个|哪里|几点|什么时候)$/;

function loopClauseIsQuestion(clause, delimiter, orderAt) {
  if (/\?/.test(delimiter)) return true;
  let body = clause.replace(LOOP_TRAILING_NOISE, '');
  for (let i = 0; i < 3 && LOOP_COURTESY_TAIL.test(body); i += 1) body = body.replace(LOOP_COURTESY_TAIL, '').replace(LOOP_TRAILING_NOISE, '');
  body = body.replace(/(?:啊|呀|啦|哈|哦|喔)+$/, '');
  if (LOOP_QUESTION_END.test(body)) return true;
  return LOOP_QUESTION_FRAME.test(clause.slice(0, orderAt));
}

export function classifyLoopMessage(message) {
  const raw = String(message ?? '').trim();
  if (!raw) throw new Error('route-message requires --message.');
  // NFKC folds full-width letters and punctuation (ｌｏｏｐ, ？, ！, ，, ～).
  // Bounded input keeps every pattern below cheap on very long messages.
  const text = raw.normalize('NFKC').slice(0, 4000);
  const mentionsLoop = /(loop engineering|loop-engineering|task-runner|队列|queue|\bloop\b)/i.test(text);
  // An explicit prefix ("走 loop：…", "Use Loop Engineering: …") is always an
  // order, whatever the task after it says: it is how a chat agent re-routes a
  // request the rules below left alone.
  // Only the two documented forms, with a colon, are explicit: they are what
  // the chat agent adds when it re-routes a request it judged to be an order.
  const explicitOrder = /^\s*(?:走\s*loop|use\s+loop\s+engineering)\s*:/i.test(text);
  const parts = text.split(LOOP_CLAUSE_SPLIT);
  const clauses = [];
  for (let i = 0; i < parts.length; i += 2) clauses.push({ body: parts[i] ?? '', delimiter: parts[i + 1] ?? '' });
  const statusWords = mentionsLoop
    && /(查|看|检查|审计|状态|情况|进度|怎么样|为什么|失败|报错|健康|health|status|progress|audit|summar|why|failed|output|输出)/i.test(text);
  let order = false;
  let asked = false;
  let politeQuestion = false;
  const judge = (clauseIndex, startAt, verbClauseIndex, verbEnd, matched = '') => {
    const clause = clauses[clauseIndex];
    if (LOOP_NEGATED.test(clause.body.slice(Math.max(0, startAt - 12), startAt))) return;
    const before = clause.body.slice(0, startAt);
    if (LOOP_NOT_ORDER_FRAME.test(before)) { asked = true; return; }
    if (/^[a-z]/i.test(matched) && !LOOP_ENGLISH_COMMAND_PREFIX.test(before)) { asked = true; return; }
    // A deferral or refusal after the order ("…later", "…tomorrow", "…but not
    // now"); quoted text is part of the task ("the 'next time' button").
    if (/\b(?:later|tomorrow|tonight|next\s+(?:time|week|month)|another\s+time|someday|not\s+now|but\s+not|or\s+not)\b/i
      .test(clause.body.slice(startAt).replace(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|「[^」]*」/g, ''))) { asked = true; return; }
    // A tag question in the next clause ("…, right?", "…，对吧？").
    const tag = clauses[verbClauseIndex + 1];
    if (tag && /\?/.test(tag.delimiter) && /^\s*(?:right|correct|yes|no|or not|对吧|是吧|对吗|是吗)\s*$/i.test(tag.body) && /^[a-z]/i.test(matched)) { asked = true; return; }
    // "查看入队的任务", "入队的任务状态", "enqueue failed, why": the bare words
    // name the queue, they do not order work.
    if (LOOP_BARE_ORDER.test(matched.trim()) && (/^\s*[的过了]/.test(clause.body.slice(startAt + matched.length)) || statusWords)) { asked = true; return; }
    if (verbEnd !== null && LOOP_AFTER_QUESTION.test(clauses[verbClauseIndex].body.slice(verbEnd))) { asked = true; return; }
    // After a bare order phrase (走loop, 丢进loop, 入队) the rest of the clause
    // is about the loop itself, not a task: "走loop失败了", "走 loop 还是直接改",
    // "走loop是什么意思", "走 loop 那个任务卡住了" ask, they do not order.
    if (verbEnd === null && (LOOP_AFTER_QUESTION.test(clause.body.slice(startAt + matched.length))
      || /^[^:]*?(?:失败|报错|挂了|卡住|进度|在跑|跑的|是什么|什么意思|好处|怎么用|还是|是不是|安全|成本|有用|靠谱)/.test(clause.body.slice(startAt + matched.length)))) { asked = true; return; }
    const verbClause = clauses[verbClauseIndex];
    // "用loop跑完的结果" / "用loop修复过" / "用loop完成得如何" describe past work.
    if (verbEnd !== null && /^\s*[的过了得]/.test(verbClause.body.slice(verbEnd))) { asked = true; return; }
    if (verbEnd !== null && /^\s*(?:有没有|是不是|是否)/.test(verbClause.body.slice(verbEnd))) { asked = true; return; }
    const politeTail = LOOP_POLITE_TAIL.test(clauses[verbClauseIndex + 1]?.body ?? '') && verbClause.delimiter !== '' && !/\?/.test(verbClause.delimiter);
    // "用loop修复：为什么启动这么慢？" - after a colon comes the task itself.
    // After a colon comes the task, when an action precedes it ("用loop修复：…",
    // "走 loop 修复：…"); "use the loop: should I?" asks.
    const afterOrder = verbClause.body.slice(verbEnd ?? startAt + matched.length);
    const colonAt = afterOrder.indexOf(':');
    const taskFollows = colonAt >= 0 && (verbEnd !== null || /^\s*(?:run|continue|amend)\b/i.test(matched)
      || new RegExp(LOOP_VERB_SOURCE + '|查|看|改|写|做|加|删|测', 'i').test(afterOrder.slice(0, colonAt)));
    const question = !politeTail && !taskFollows && loopClauseIsQuestion(verbClause.body, verbClause.delimiter, verbClauseIndex === clauseIndex ? startAt : 0);
    // "用loop把README修好，修好了吗？" asks whether the order is already done.
    const verbText = verbEnd !== null ? verbClause.body.slice(0, verbEnd).match(new RegExp(`(?:${LOOP_VERB_SOURCE})$`, 'i'))?.[0] : null;
    const next = clauses[verbClauseIndex + 1];
    const askedAgain = Boolean(!question && verbText && next && new RegExp(verbText + '了?(?:吗|嘛|么|没有|没)').test(next.body));
    if (!question && !askedAgain) { order = true; return; }
    asked = true;
    if (LOOP_POLITE_FRAME.test(clause.body.slice(0, startAt + 1)) || /(?:好吗|好不好|可以吗|可以不|行吗|行不行)\s*$/.test(verbClause.body.replace(LOOP_TRAILING_NOISE, ''))) politeQuestion = true;
  };
  clauses.forEach((clause, index) => {
    for (const use of clause.body.matchAll(LOOP_USE)) {
      const after = use.index + use[0].length;
      LOOP_VERB.lastIndex = after;
      let verb = LOOP_VERB.exec(clause.body);
      let verbIndex = index;
      // "用 loop engineering，修复登录 bug": the order continues in the next clause.
      if (!verb && clause.body.slice(after).trim().length <= 12 && clauses[index + 1]) {
        LOOP_VERB.lastIndex = 0;
        verb = LOOP_VERB.exec(clauses[index + 1].body);
        verbIndex = index + 1;
      }
      if (verb) judge(index, use.index, verbIndex, verb.index + verb[0].length, use[0]);
    }
    for (const phrase of clause.body.matchAll(LOOP_ORDER_PHRASE)) judge(index, phrase.index, index, null, phrase[0]);
  });
  // A polite question ("能不能用loop跑完这个？") may be an order or a question
  // about the tool: leave it to the chat agent, which can re-route it.
  const intent = order || explicitOrder ? 'execute' : (statusWords || (asked && !politeQuestion)) && mentionsLoop ? 'status' : 'direct';
  return {
    intent,
    risk: 'model_assessed',
    enqueue: intent === 'execute',
    readOnly: intent === 'status'
  };
}

// A task a human reply moved from waiting/ to inbox/ that no run has started
// since (resolveHumanInput stamps requeuedAt with the reply's received_at).
function answeredWaitingTaskNotYetRun(task) {
  if (task?.requeuedFrom !== 'waiting' || !task.humanInput?.received_at) return false;
  const requeuedAt = Date.parse(task.requeuedAt ?? '');
  if (task.humanInput.received_at !== task.requeuedAt || !Number.isFinite(requeuedAt)) return false;
  const startedAt = Date.parse(task.startedAt ?? '');
  return !(Number.isFinite(startedAt) && startedAt >= requeuedAt);
}

// The reply a question notification asks for: "LOOP <gate id> <answer>".
function parseGateReply(message) {
  const match = String(message ?? '').trim().match(/^LOOP\s+([a-zA-Z0-9][a-zA-Z0-9._-]*:[a-zA-Z0-9][a-zA-Z0-9._-]*)\s+([\s\S]+)$/i);
  return match ? { gateId: match[1], input: match[2].trim() } : null;
}

// Feishu rich text escapes identifier punctuation. Decode only the identifiers that open a
// reply to a question (LOOP <task>:<checkpoint> ...) or to a change proposal
// (LOOP CR <project>:<id> ...); the answer after them is passed on unchanged.
const escapedReplyIds = /^\s*LOOP[ \t]+(?:CR[ \t]+)?[A-Za-z0-9](?:[A-Za-z0-9._-]|\\[._-])*[ \t]*[:：][ \t]*[A-Za-z0-9](?:[A-Za-z0-9._-]|\\[._-])*(?=\s)/i;
function feishuReplyText(message) {
  return String(message ?? '').replace(escapedReplyIds, decodeFeishuIds);
}

const replacementPrefix = /^(\s*(?:Use Loop Engineering|走\s*loop)\s*[:：]\s*)(?:Replace current loop|替换当前任务)\s*[:：]\s*(?=\S)/iu;

export async function routeLoopMessage(root, options = {}) {
  // A legacy chat caller's boolean alone is not replacement intent.
  const fields = ['sourceChannel', 'sourceTarget', 'sourceAccount', 'sourceMessageId'];
  const hasSource = [...fields, 'sourceReplyTo'].some(k => options[k] !== undefined);
  const present = key => typeof options[key] === 'string' && options[key].trim().length > 0;
  if (hasSource) {
    const replace = !options.amendActive && replacementPrefix.test(String(options.message ?? ''));
    if (!present('sourceChannel') || !present('sourceTarget') || (replace && !fields.every(present))) {
      throw new Error('Incomplete conversation source: routing refused before queue mutation.');
    }
    options = { ...options, supersedeActive: replace };
  } else if (options.supersedeActive && options.localOperator !== true) {
    throw new Error('Source-free replacement requires explicit local operator mode.');
  }
  if (options.queue) await reconcileProjectGates(root, { queue: options.queue });
  // An answer to a question gate is not a new request: resolve the gate (the
  // task resumes with the answer) instead of classifying the text.
  // The owner's decision on a project item: LOOP ITEM <project>:<item> accept|reject <reason>.
  // The item id is everything up to the decision word (ids are backlog text).
  // Feishu rich text escapes identifier punctuation. Decode only simple identifier pairs,
  // never the decision, reason, or original transport message.
  const escapedPair = options.sourceChannel === 'feishu' && options.route
    ? String(options.message ?? '').trim().match(/^LOOP[ \t]+ITEM[ \t]+([A-Za-z0-9](?:[A-Za-z0-9._-]|\\[._-])*):([A-Za-z0-9](?:[A-Za-z0-9._-]|\\[._-])*)(?=[ \t]+(?:accept|approve|reject)(?:$|[\s.,;:!?，。；：！？、]))/i)
    : null;
  const decisionText = escapedPair
    ? String(options.message).trim().replace(escapedPair[0], decodeFeishuIds)
    : options.message;
  const itemReply = String(decisionText ?? '').trim().match(/^LOOP\s+ITEM\s+([A-Za-z0-9][A-Za-z0-9._-]*):(.+?)\s+(accept|approve|reject)(?:[\s.,;:!?，。；：！？、]+([\s\S]*))?$/i);
  if (itemReply && options.route) {
    const [, project, item, verb, reason = ''] = itemReply;
    try {
      const decided = await projectItemDecide(root, { project, item, transportItem: escapedPair?.[2], decision: verb, reason: reason.trim() || null, viaChat: true, sourceChannel: options.sourceChannel ?? null, sourceTarget: options.sourceTarget ?? null, sourceAccount: options.sourceAccount ?? null });
      return { intent: 'reply', action: 'item_decided', project, item, state: decided.state, ...(decided.applied ? { applied: decided.applied } : {}) };
    } catch (error) {
      return { intent: 'reply', action: 'item_decision_refused', project, item, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  // A change request and the answers to its proposal (see projectChange*):
  // never a broad task, and never a replacement of the conversation's
  // running work.
  const replyText = options.sourceChannel === 'feishu' ? feishuReplyText(options.message) : options.message;
  const changeReply = options.route ? changeReplyMessage(replyText) : null;
  if (changeReply) {
    const base = { project: changeReply.project, id: changeReply.id, sourceChannel: options.sourceChannel ?? null, sourceTarget: options.sourceTarget ?? null, sourceAccount: options.sourceAccount ?? null, sourceMessageId: options.sourceMessageId ?? null };
    try {
      if (changeReply.verb === 'show') return { intent: 'reply', action: 'change_shown', ...(await projectChangeShow(root, base)) };
      if (changeReply.verb === 'cancel') return { intent: 'reply', action: 'change_canceled', ...(await projectChangeCancel(root, base)) };
      if (changeReply.verb === 'revise') return { intent: 'reply', action: 'change_redrafting', ...(await projectChangeRevise(root, { ...base, feedback: changeReply.text })) };
      const confirmed = await projectChangeConfirm(root, base);
      return { intent: 'reply', action: confirmed.status === 'applied' ? 'change_applied' : confirmed.status === 'failed' ? 'change_failed' : 'change_confirmed', ...confirmed };
    } catch (error) {
      return { intent: 'reply', action: 'change_refused', project: changeReply.project, id: changeReply.id, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const changeRequest = options.route ? changeRequestMessage(options.message, { escapedName: options.sourceChannel === 'feishu' }) : null;
  // An empty change request is answered, not routed as a broad task that
  // would replace the conversation's running work.
  if (changeRequest && !changeRequest.request) return { intent: 'change', action: 'change_refused', reason: 'Say what changes: 走 loop：需求变更 <project>：<what the client asks for>.' };
  if (changeRequest) {
    const specs = await projectSpecs(root);
    let project = changeRequest.project && specs.some((spec) => spec.project === changeRequest.project) ? changeRequest.project : null;
    // A name that is not a project is part of the request.
    const request = !project && changeRequest.named ? changeRequest.named : changeRequest.request;
    if (!project) {
      const onQueue = options.queue ? specs.filter((spec) => spec.queues?.some((entry) => entry?.queue === options.queue)) : [];
      if (onQueue.length === 1) project = onQueue[0].project;
    }
    if (!project) return { intent: 'change', action: 'change_refused', reason: 'Name the project: 走 loop：需求变更 <project>：<what changes>.' };
    if (options.sourceChannel && (!options.sourceTarget || !options.sourceAccount)) return { intent: 'change', action: 'change_refused', project, reason: 'A change request needs the full conversation (channel, target and account) to be answered in.' };
    try {
      const created = await projectChangeRequest(root, { project, request, queue: options.queue ?? null, sourceChannel: options.sourceChannel ?? null, sourceTarget: options.sourceTarget ?? null, sourceAccount: options.sourceAccount ?? null, sourceMessageId: options.sourceMessageId ?? null });
      if (created.duplicate) return { intent: 'change', action: 'duplicate_message', originalAction: 'change_requested', taskId: created.draftTaskId, ...created };
      return { intent: 'change', action: 'change_requested', ...created, reply: `Drafting change ${created.id} for ${project}; its proposal is announced here when ready.` };
    } catch (error) {
      return { intent: 'change', action: 'change_refused', project, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const reply = parseGateReply(replyText);
  if (reply && options.route && options.queue) {
    const [taskId, checkpointId] = reply.gateId.split(':');
    const ledger = await readJson(path.join(queueDirFor(root, normalizeLoopId(options.queue)), 'human-input', 'gates', `${safeTaskId(taskId)}.${checkpointId}.json`)).catch(() => null);
    if (!ledger) return { intent: 'reply', action: 'gate_not_found', gateId: reply.gateId, reason: `No question ${reply.gateId} is waiting in queue ${options.queue}.` };
    // Only the conversation the question was sent to may answer it.
    const binding = ledger.source_binding ?? {};
    if ((options.sourceChannel && binding.channel && options.sourceChannel !== binding.channel)
      || (options.sourceTarget && binding.target && options.sourceTarget !== binding.target)
      || (options.sourceAccount && binding.account && options.sourceAccount !== binding.account)) {
      return { intent: 'reply', action: 'gate_reply_refused', gateId: reply.gateId, reason: 'This question was asked in another conversation; answer it there.' };
    }
    const resolved = await resolveHumanInput(root, { queue: options.queue, gateId: reply.gateId, input: reply.input, sourceMessageId: options.sourceMessageId ?? null });
    return { intent: 'reply', action: 'gate_answered', gateId: reply.gateId, outcome: resolved.outcome, requeued: Boolean(resolved.requeued) };
  }
  const classification = classifyLoopMessage(options.message);
  if (!options.route) return classification;
  if (classification.intent === 'status') {
    return {
      ...classification,
      action: 'summarize',
      summaries: await summarizeLoopRuns(root, {
        queue: options.queue,
        limit: options.limit ?? 20
      })
    };
  }
  if (classification.intent !== 'execute') {
    return {
      ...classification,
      action: 'handle_directly',
      reason: 'No explicit loop execution request.'
    };
  }
  if (!options.confirmExecute) {
    throw new Error('explicit loop execution requires --confirm-execute.');
  }
  if (!options.queue) throw new Error('route-message execution requires --queue.');
  const queue = normalizeLoopId(options.queue);
  await ensureQueueDirs(root, queue);
  if (options.supersedeActive && options.amendActive) {
    throw new Error('--supersede-active and --amend-active are mutually exclusive.');
  }
  const scoped = fields.every(present);
  // One durable receipt per transport delivery, including simultaneous retries.
  // An internal relay can fan out one chat source into distinct items.
  const marker = String(options.message).match(/^\s*(?:(?:走\s*loop|Use Loop Engineering)\s*[:：]\s*)?\[(project-(?:relay:[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+|scout:[a-z0-9_-]+))\]/iu)?.[1] ?? null;
  const id = createHash('sha256').update(JSON.stringify([...fields.map(k => options[k]), marker])).digest('hex');
  const dir = path.join(queueDirFor(root, queue), 'route-receipts');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, id + '.json');
  return withRouteLock(root, queue, async () => {
    if (!scoped) return routeExecution(root, options, queue, classification);
    const prior = await readJson(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (prior) return { ...classification, action: 'duplicate_message', enqueue: false, taskId: prior.taskId, originalAction: prior.action };
    const tx = { version: 1, token: randomUUID(), delivery: id };
    const result = await routeExecution(root, { ...options, [routeTransaction]: tx }, queue, classification);
    if (tx.action) {
      if (tx.kind === 'amend') await writeJson(routeJournal(root, queue), { ...tx, applied: true, action: result.action });
      await finishRoute(root, queue);
      return result;
    }
    if (result.task?.id || result.enqueue || result.amendmentFile || result.action === 'project_item_started' ||
        ['ambiguous_replacement', 'replacement_pending'].includes(result.action)) {
      await writeJson(file, { version: 1, taskId: result.task?.id ?? result.taskId ?? null, action: result.action });
    }
    return result;
  });
}

export async function withRouteLock(root, queue, operation) {
  return withFileMutex(routeJournal(root, queue) + '.lock', { label: 'queue publication', timeoutMs: 30000 }, async () => {
    await finishRoute(root, queue);
    return operation();
  });
}

async function finishRoute(root, queue) {
  const journal = routeJournal(root, queue);
  const tx = await readJson(journal).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!tx) return;
  if (tx.version !== 1 || !tx.token || (tx.delivery && !/^[a-f0-9]{64}$/.test(tx.delivery))) throw Error('Invalid route intent');
  // The durable receipt commits the intent. Later operator decisions
  // belong to a different attempt, even if the task id is unchanged.
  if (tx.delivery) {
    const receipt = await readJson(path.join(queueDirFor(root, queue), 'route-receipts', tx.delivery + '.json'))
      .catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (receipt) {
      if (receipt.version !== 1 || receipt.taskId !== tx.taskId || receipt.action !== tx.action) throw Error('Conflicting route receipt');
      await rm(journal);
      await syncDirectory(path.dirname(journal));
      return;
    }
  }
  const located = await findTaskFile(root, queue, tx.taskId);
  const next = located && await readJson(located.file);
  if (tx.kind === 'amend') {
    if (!tx.applied) {
      if (!next || !sameConversation(next, taskSourceOptions(tx.amendment.source))) throw Error('Amendment target changed');
      await appendActiveTaskAmendment(root, queue, next, { [routeTransaction]: tx, items: tx.items });
      if (tx.reopenFrom && ['done', 'failed'].includes(tx.reopenFrom) && located.subdir === tx.reopenFrom &&
          (next.finishedAt ?? null) === tx.finishedAt) {
        await queueRequeue(root, queue, tx.taskId, { from: tx.reopenFrom });
      }
      await writeJson(journal, { ...tx, applied: true });
    }
    await writeJson(path.join(queueDirFor(root, queue), 'route-receipts', tx.delivery + '.json'),
      { version: 1, taskId: tx.taskId, action: tx.action });
  } else if (next && next.routeToken === tx.token) {
    if (tx.target && located.subdir === 'inbox') {
      const old = await findTaskFile(root, queue, tx.target, ['active', 'inbox', 'failed', 'waiting']);
      if (old && (tx.operator || old.subdir !== 'waiting')) {
        const previous = await readJson(old.file);
        if (!tx.operator && !sameConversation(previous, taskSourceOptions(next.source))) throw Error('Replacement owner changed');
        if (tx.kind === 'relay' || tx.kind === 'retry') {
          const relay = tx.kind === 'relay';
          await queueCancel(root, queue, tx.target, { includeActive: true, protectWaiting: true, [routeTransaction]: tx,
            reason: relay ? 'replaced_by_project_item' : 'superseded_by_new_request',
            ...(relay ? { replacedBy: { taskId: next.id, itemId: next.backlogItemId }, stopReason: 'replaced_by_project_item' } : {}) });
        } else {
          await withGateLock(root, queue, async () => {
            const current = await findTaskFile(root, queue, tx.target, ['inbox', 'waiting', 'active']);
            if (!current || (!tx.operator && current.subdir === 'waiting')) return;
            const task = await readJson(current.file);
            if (!sameRouteGeneration(tx, task)) return;
            const now = new Date().toISOString();
            const requestFile = path.join(taskRuntimeDirFor(root, queue, tx.target), 'supersede_request.json');
            await writeJson(requestFile, { version: 1, requestedAt: now, activeTaskId: tx.target, projectId: next.projectId ?? null,
              reason: next.supersedeReason, status: 'requested', replacementTaskId: next.id, replacementTaskFile: path.relative(root, located.file) });
            if (current.subdir === 'active') return;
            const canceled = path.join(queueSubdirFor(root, queue, 'canceled'), path.basename(current.file));
            const superseded = { ...task, status: 'superseded', canceledAt: now, canceledFrom: current.subdir, supersededByNewerRequest: true };
            delete superseded.waitingGateId;
            delete superseded.waitKind;
            delete superseded.waitingSince;
            await writeJson(canceled, superseded);
            await rm(current.file);
            await closeWaitingGatesForTask(root, queue, tx.target, 'superseded', 'superseded_by_owner');
          });
        }
      }
    }
    if (tx.delivery) await writeJson(path.join(queueDirFor(root, queue), 'route-receipts', tx.delivery + '.json'),
      { version: 1, taskId: next.id, action: tx.action });
  }
  await rm(journal);
  await syncDirectory(path.dirname(journal));
}

async function routeExecution(root, options, queue, classification) {
  const specs = await projectSpecs(root);
  const routedProject = inferProjectSpec({ title: options.title, body: options.message }, null, specs)?.project ?? null;
  // "Continue the project" in a relay project starts a backlog item.
  // Without a project name, the one relay project this queue runs is meant.
  if (!options.amendActive) {
    const relayProjects = specs.filter((spec) => (spec.backlogSource ?? spec.authoritativeBacklog) && spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true));
    const target = routedProject ? specs.find((spec) => spec.project === routedProject) : relayProjects.length === 1 ? relayProjects[0] : null;
    const started = target ? await chatProjectRelayStart(root, queue, target.project, target, options, { inferred: !routedProject }) : null;
    if (started) return { ...classification, enqueue: started.action === 'project_item_started', ...started };
  }
  // First (before a tick can move it to inbox/ unseen): a new request
  // replaces this conversation's task that was waiting out a
  // runtime cooldown too: its retry is canceled, so the two do not take turns.
  // (A chat request only: the local CLI does not cancel conversations' work.)
  const pendingRetries = [];
  if (options.supersedeActive && options.route && options.confirmExecute !== false && options.sourceChannel) {
    for (const file of await listJson(queueSubdirFor(root, queue, 'failed')).catch(() => [])) {
      const task = await readJson(path.join(queueSubdirFor(root, queue, 'failed'), file)).catch(() => null);
      if (!task?.id || !task.runtimeBlockedRetryAt || task.itemReview || !sameConversation(task, options)) continue;
      if (routedProject && (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id !== routedProject) continue;
      // Canceled like any task a new request replaces.
      pendingRetries.push(task);
    }
  }
  const activeEntries = [];
  // Running tasks of other conversations this request does not replace.
  const queuedBehind = [];
  if (options.supersedeActive || options.amendActive || options.sourceChannel) {
    // A task only moves waiting -> inbox (a reply) -> active (a runner
    // claim), so listing in that order sees a task that moves during the
    // listing at least once. An answered task that no run has picked up yet
    // is still the task being superseded: without it, a reply recorded just
    // before this listing left that task in inbox/ next to its replacement.
    const seen = new Set();
    // Chat replacement is not a decision on a human gate. Only an
    // explicit operator command without chat metadata can retire waiting work.
    const replaceable = options.sourceChannel ? ['inbox', 'active'] : ['waiting', 'inbox', 'active'];
    for (const subdir of options.supersedeActive ? replaceable : ['active']) {
      for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
        const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch((error) => {
          // Moved on since the listing (seen in its next directory), or an
          // unreadable queued task that cannot be an answered one.
          if (error?.code === 'ENOENT' || subdir === 'inbox') return null;
          throw error;
        });
        if (!task?.id || seen.has(task.id)) continue;
        // A project item review is the system's, not the conversation's task:
        // it is never amended or superseded by a chat request.
        if (task.itemReview) continue;
        // A chat request amends or supersedes only a task from its own
        // conversation and account: another conversation's task (running, or
        // waiting for its own answer) is left alone, and the new request
        // queues behind it. The local CLI is the operator.
        if (options.sourceChannel && !sameConversation(task, options)) {
          if (subdir === 'active') queuedBehind.push({ taskId: task.id, title: task.title ?? null });
          continue;
        }
        // Append-only chat still reports other conversations ahead of it.
        if (!options.supersedeActive && !options.amendActive) continue;
        // In inbox/, only work this conversation already had going: an answered
        // question, or a cooldown retry not yet run.
        // Work between its runs: a cooldown retry, a continuation, a recovery.
        const resumedRetry = Boolean(task.runtimeBlockedRetriedAt) && task.runtimeBlockedRetriedAt === task.requeuedAt;
        // (A chat request only: the local CLI replaces what it always did.)
        const betweenRuns = Boolean(options.sourceChannel) && (resumedRetry || ['project_continued', 'recovered'].includes(lastTaskTransition(task)));
        if (subdir === 'inbox' && !answeredWaitingTaskNotYetRun(task) && !betweenRuns) continue;
        const metadata = await gateProjectMetadata(root, task, null);
        if (routedProject && metadata.project_id !== routedProject) continue;
        seen.add(task.id);
        activeEntries.push({ task, subdir, file });
      }
    }
    // The running task, if any, is the one the replacement is recorded on.
    activeEntries.sort((a, b) => (a.subdir === 'active' ? 0 : 1) - (b.subdir === 'active' ? 0 : 1));
  }
  if (options.supersedeActive && activeEntries.length + pendingRetries.length > 1) {
    return { ...classification, enqueue: false, action: 'ambiguous_replacement', reason: 'Multiple tasks match. No tasks were stopped; select one task explicitly.' };
  }
  const activeTask = activeEntries[0]?.task ?? null;
  if (options.amendActive) {
    // Nothing running: amend the newest queued task from this conversation
    // (it reads the amendment when it starts).
    let target = activeTask;
    if (!target) {
      const queued = [];
      for (const file of await listJson(queueSubdirFor(root, queue, 'inbox'))) {
        const task = await readJson(path.join(queueSubdirFor(root, queue, 'inbox'), file)).catch(() => null);
        if (!task?.id || task.itemReview) continue;
        // Only a task from this conversation (a chat amendment never reaches a
        // task queued from the CLI or another chat, or another account's).
        if (options.sourceChannel ? !sameConversation(task, options) : task.source?.channel) continue;
        if (routedProject && (await gateProjectMetadata(root, task, null)).project_id !== routedProject) continue;
        queued.push(task);
      }
      queued.sort((a, b) => String(b.enqueuedAt ?? b.createdAt ?? '').localeCompare(String(a.enqueuedAt ?? a.createdAt ?? '')));
      target = queued[0] ?? null;
    }
    // Nothing running or queued: amend the newest finished task from this
    // conversation (stopped for a revision or review, or done) and run it
    // again with the amendment. A task waiting for an answer is not taken
    // over by an amendment (answer its question), nor a canceled one.
    let finished = null;
    // Only an amendment the message opens with, of a task finished in the
    // last day: "continue the loop" inside a new request, or a reply days
    // later, must not reopen an unrelated finished task.
    const amendmentCue = /^\s*(?:继续|给(?:当前|这个)?\s*loop|补充|continue\b|amend\b|add\s+(?:this\s+)?amendment)/i.test(String(options.message ?? ''));
    const finishedWindowMs = Number(options.finishedAmendWindowMs ?? 24 * 60 * 60 * 1000);
    if (!target && amendmentCue) {
      const candidates = [];
      // The conversation's newest task, wherever it is: when it waits for an
      // answer, or was canceled or superseded, an amendment must not reopen
      // an older finished task behind it.
      let newest = null;
      const seenIds = new Set();
      for (const subdir of ['waiting', 'failed', 'done', 'canceled']) {
        for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
          const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch(() => null);
          if (!task?.id || task.itemReview || seenIds.has(task.id)) continue;
          // Requeueing a finished task needs the same conversation and the
          // same account (a group chat member cannot restart another's task).
          if ((options.sourceChannel ?? null) !== (task.source?.channel ?? null)) continue;
          if ((options.sourceTarget ?? null) !== (task.source?.target ?? null)) continue;
          if (options.sourceChannel && !sameConversation(task, options)) continue;
          if (routedProject && (await gateProjectMetadata(root, task, null)).project_id !== routedProject) continue;
          seenIds.add(task.id);
          const enqueuedAt = String(task.enqueuedAt ?? task.createdAt ?? '');
          if (!newest || enqueuedAt.localeCompare(newest.enqueuedAt) > 0) newest = { task, subdir, enqueuedAt };
          // A failed task with an open question is answered, not amended.
          const openGate = subdir === 'failed' && (task.status === 'needs_human_input' || Boolean(task.waitingGateId));
          if (!['failed', 'done'].includes(subdir) || openGate) continue;
          const finishedAt = String(task.finishedAt ?? task.completedAt ?? task.updatedAt ?? '');
          if (!(Date.now() - Date.parse(finishedAt) <= finishedWindowMs)) continue;
          candidates.push({ task, subdir, at: finishedAt });
        }
      }
      const newestOpenGate = newest?.subdir === 'failed' && (newest.task.status === 'needs_human_input' || Boolean(newest.task.waitingGateId));
      if (newest && (['waiting', 'canceled'].includes(newest.subdir) || newestOpenGate)) {
        const code = newest.subdir === 'canceled'
          ? (String(newest.task.status ?? '').startsWith('superseded') ? 'newest_task_superseded' : 'newest_task_canceled')
          : 'newest_task_waiting_for_answer';
        return {
          ...classification,
          action: 'amendment_refused',
          code,
          taskId: newest.task.id,
          taskSubdir: newest.subdir,
          reason: code === 'newest_task_waiting_for_answer'
            ? 'The newest task from this conversation is waiting for an answer: answer its question, or send a new request.'
            : 'The newest task from this conversation was canceled or replaced: send a new request instead of an amendment.'
        };
      }
      candidates.sort((a, b) => b.at.localeCompare(a.at));
      finished = candidates[0] ?? null;
      target = finished?.task ?? null;
    }
    if (!target) throw new Error('No running, queued or finished loop task from this conversation exists to amend.');
    if (finished && options[routeTransaction]) {
      Object.assign(options[routeTransaction], { reopenFrom: finished.subdir, finishedAt: target.finishedAt ?? null });
    }
    const amended = await appendActiveTaskAmendment(root, queue, target, options);
    if (finished) {
      // Another amendment may have requeued it meanwhile: this one is then on
      // the queued task.
      const requeued = await queueRequeue(root, queue, target.id, { from: finished.subdir }).catch((error) => {
        if (/not found in requeueable state/.test(String(error?.message))) return null;
        throw error;
      });
      if (!requeued) {
        // Only when it is queued or running again does it read the amendment;
        // anywhere else (waiting for an answer, canceled) it was not applied.
        const now = await findTaskFile(root, queue, target.id);
        if (now && ['inbox', 'active'].includes(now.subdir)) return { ...classification, action: 'active_task_amended', taskId: target.id, task: target, taskSubdir: now.subdir, amendment: amended.amendment, amendmentFile: amended.file, latestAmendmentFile: amended.latestFile, updatedPlans: amended.updatedPlans };
        return {
          ...classification,
          action: 'amendment_refused',
          code: 'task_moved',
          taskId: target.id,
          taskSubdir: now?.subdir ?? null,
          amendmentFile: amended.file,
          reason: `The task moved${now ? ` to ${now.subdir}/` : ''} before it could be queued again; the amendment was recorded but the task will not run with it. Answer its question if it is waiting, or send a new request.`
        };
      }
      return {
        ...classification,
        action: 'finished_task_amended',
        taskId: target.id,
        requeuedFrom: finished.subdir,
        file: requeued.file,
        amendment: amended.amendment,
        amendmentFile: amended.file,
        latestAmendmentFile: amended.latestFile,
        updatedPlans: amended.updatedPlans
      };
    }
    return {
      ...classification,
      action: 'active_task_amended',
      taskId: target.id,
      task: { ...target, amendmentCount: amended.amendment.sequence },
      amendment: amended.amendment,
      amendmentFile: amended.file,
      latestAmendmentFile: amended.latestFile,
      updatedPlans: amended.updatedPlans
    };
  }
  if (activeTask && await currentSupersedeRequest(root, queue, activeTask)) {
    return { ...classification, enqueue: false, action: 'replacement_pending', reason: 'A replacement is already pending.' };
  }
  const tx = options[routeTransaction] ?? { version: 1, token: randomUUID() };
  tx.action = activeTask ? 'supersede_requested' : 'enqueued';
  const target = activeTask ?? pendingRetries[0];
  tx.target = target?.id ?? null;
  tx.targetGeneration = target?.requeueGeneration ?? null;
  tx.kind = activeTask ? 'replace' : pendingRetries.length ? 'retry' : 'append';
  tx.operator = !options.sourceChannel;
  const title = options.title?.trim() || `Routed task: ${String(options.message).trim().slice(0, 80)}`;
  const task = [
    'This task was explicitly routed to Loop Engineering from a source conversation.',
    'Assess risk contextually in the planner and executor. The routing layer does not reject goals by topic or wording.',
    `User request: ${String(options.message).trim()}`
  ].join('\n\n');
  const enqueued = await enqueueTask(root, {
    ...options,
    [routeTransaction]: tx,
    title,
    task,
    riskAssessment: 'model_assessed',
    supersedesTaskId: activeTask?.id,
    supersedeReason: activeTask ? String(options.message).trim() : null,
    projectId: routedProject
  });
  if (!options[routeTransaction]) await finishRoute(root, queue);
  return {
    ...classification,
    action: activeTask ? 'supersede_requested' : 'enqueued',
    ...(activeTask ? { supersededTaskId: activeTask.id } : {}),
    ...(!activeTask && queuedBehind.length ? { queuedBehind } : {}),
    // This conversation's task that was waiting out a cooldown, replaced.
    ...(pendingRetries.length ? { replacedRetryTaskIds: pendingRetries.map(task => task.id) } : {}),
    ...enqueued
  };
}

async function chatProjectRelayStart(root, queue, project, spec, options, { inferred = false } = {}) {
  if (!project || !spec?.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return null;
  // Detection reads only the backlog: an ordinary message costs nothing more.
  const backlogItems = await relayBacklogItems(root, spec);
  if (!backlogItems?.length) return null;
  const relayMessage = options.sourceChannel && options.supersedeActive
    ? options.message.replace(replacementPrefix, '$1')
    : options.message;
  const request = continueProjectRequest(relayMessage, spec, backlogItems);
  if (!request) return null;
  // A bare "continue" may mean this conversation's last task: without the
  // project's name it must say "project" or name an item.
  if (inferred && !request.named && !/项目|project/i.test(String(options.message ?? ''))) return null;
  const pendingChange = await pendingProjectChange(root, project);
  if (pendingChange) return { action: 'project_change_pending', project, change: pendingChange.id, reason: `Change ${pendingChange.id} is confirmed and is applied when the project's queues are idle; the next item starts after that.` };
  const ledger = (await projectAcceptanceRecord(root, spec).catch(() => null))?.record;
  if (acceptedTerminalRecord(ledger)) return { action: 'project_complete', project };
  // Relay carries the item on only with an in-progress acceptance ledger and
  // a full conversation source; otherwise route as before.
  const source = taskSourceFromOptions(options);
  if (!source?.channel || !source.target || !source.account || !source.message_id || !await projectRelayRuns(root, spec, queue)) return null;
  if (request.ambiguous) return { action: 'project_item_ambiguous', project, reason: 'The message names more than one backlog item; name one.' };
  await ensureQueueDirs(root, queue);
  // Choosing, replacing and starting happen under the project's relay lock,
  // so concurrent requests (or the scheduler) see each other's item task.
  return withFileMutex(projectRelayLock(root, queue, project), { label: 'project relay', timeoutMs: 30_000 }, async () => {
    const snapshot = await relayTaskSnapshot(root, queue, RELAY_TASK_SUBDIRS, { tolerant: true });
    const view = await relayBacklogView(root, project, spec, snapshot);
    if (!view) return null;
    // The project already has work going.
    const going = [];
    for (const subdir of ['active', 'inbox', 'waiting']) {
      for (const task of snapshot[subdir]) if (task?.projectId === project && !task.itemReview) going.push({ task, subdir });
    }
    for (const task of snapshot.failed) if (task?.projectId === project && task.runtimeBlockedRetryAt) going.push({ task, subdir: 'failed' });
    // A question waiting for an answer is answered, not replaced.
    const asking = going.find(({ task, subdir }) => subdir === 'waiting' && task.waitingGateId);
    if (asking) return { action: 'project_waiting_for_answer', project, taskId: asking.task.id, itemId: asking.task.backlogItemId ?? null, gateId: asking.task.waitingGateId };
    // Only this conversation's own broad tasks (no item), and only when the
    // request explicitly replaces running work: the item replaces them.
    const ownBroad = Boolean(options.supersedeActive) && going.length === 1 && going.every(({ task, subdir }) => subdir !== 'waiting' && !task.backlogItemId && sameConversation(task, options));
    if (going.length && !ownBroad) {
      const { task, subdir } = going.find(({ task }) => task.backlogItemId) ?? going[0];
      if (subdir === 'waiting' && task.waitingGateId) return { action: 'project_waiting_for_answer', project, taskId: task.id, itemId: task.backlogItemId ?? null, gateId: task.waitingGateId };
      return { action: 'project_already_running', project, taskId: task.id, itemId: task.backlogItemId ?? null, taskSubdir: subdir, ...(task.runtimeBlockedRetryAt ? { retryAt: task.runtimeBlockedRetryAt } : {}) };
    }
    let item = null;
    // The named item as this (locked) read of the backlog has it.
    const named = request.named ? view.byId.get(request.named.id) ?? request.named : null;
    if (named) {
      const blocker = relayItemBlocker(named, view);
      if (blocker) {
        const existing = blocker === 'has_task'
          ? RELAY_TASK_SUBDIRS.flatMap((subdir) => snapshot[subdir].map((task) => ({ task, subdir }))).find(({ task }) => String(task?.body ?? '').startsWith(`[project-relay:${project}/${named.id}]`))
          : null;
        return { action: 'project_item_not_startable', project, itemId: named.id, reason: blocker, ...(existing ? { taskId: existing.task.id, taskSubdir: existing.subdir } : {}) };
      }
      item = named;
    } else {
      item = view.items.find((candidate) => !relayItemBlocker(candidate, view)) ?? null;
    }
    if (!item) {
      // Nothing relay could start: say why, item by item.
      const waiting = {};
      for (const entry of view.items) {
        const reason = relayItemBlocker(entry, view);
        if (reason && reason !== 'already_complete' && reason !== 'cancelled') (waiting[reason] ??= []).push(String(entry.id ?? '?'));
      }
      return { action: Object.keys(waiting).length ? 'project_no_startable_item' : 'project_all_items_complete', project, waiting };
    }
    // This conversation's broad tasks for the project end (a running one is
    // stopped): the item takes over their work.
    const target = ownBroad ? going[0].task : null;
    if (target && await currentSupersedeRequest(root, queue, target)) return { action: 'replacement_pending', project };
    const tx = options[routeTransaction];
    Object.assign(tx, { action: 'project_item_started', target: target?.id ?? null, targetGeneration: target?.requeueGeneration ?? null, kind: target ? 'relay' : 'append' });
    const started = await enqueueRelayItem(root, queue, project, item, source, {
      [routeTransaction]: tx,
      ...(target ? { supersedesTaskId: target.id, supersedeReason: String(options.message).trim() } : {})
    });
    const replaced = target ? [target.id] : [];
    const { task: _task, ...result } = started;
    return { action: 'project_item_started', enqueue: true, ...result, title: item.title, ...(replaced.length ? { replacedTaskIds: replaced } : {}) };
  });
}

// A supersede marker only applies to the run it was written for. An operator
// requeue or verified resume records supersedeClearedAt, and older markers are
// discarded so the restarted task actually runs.
export async function currentSupersedeRequest(root, queue, task) {
  const file = path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json');
  if (!(await exists(file))) return null;
  const request = await readJson(file).catch(() => ({}));
  const clearedAt = Date.parse(task.supersedeClearedAt ?? '');
  const requestedAt = Date.parse(request.requestedAt ?? '');
  if (Number.isFinite(clearedAt) && (!Number.isFinite(requestedAt) || requestedAt <= clearedAt)) {
    await rm(file, { force: true });
    return null;
  }
  return { file, request };
}
