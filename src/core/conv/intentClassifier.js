// 轻量意图分类器（纯 CPU）：字符 n-gram + 朴素贝叶斯 + TF-IDF 余弦，双模型集成。
// 无 GPU、无外部依赖；模型在进程内训练（示例话语），单次推理亚毫秒级。

const INTENTS = [
  { id: 'query_project', examples: ['我的项目','项目','项目列表','看下项目','我有哪些项目','项目进展','查项目','项目到哪一步了','三环那个项目怎么样了','帮我看下项目情况','现在有哪些项目在跑','逾期项目有哪些','项目现在啥情况','帮我查下项目呗'] },
  { id: 'query_opportunity', examples: ['商机','商机列表','我的商机','查商机','有哪些商机','最近商机','商机进展','商机情况','看看商机','商机到哪一步了','有没有新商机','商机都有啥'] },
  { id: 'query_task', examples: ['我的任务','任务','任务列表','我还有哪些没完成','待办任务','查任务','我今天的任务','有哪些任务要做','任务进度','任务还有哪些','我还有多少活没干','手头还有哪些事'] },
  { id: 'query_customer', examples: ['客户','客户列表','我的客户','查客户','客户档案','有哪些客户','客户情况','看看客户','客户资料','找一下客户'] },
  { id: 'query_knowledge', examples: ['知识库','知识库 AGV选型','查资料','找资料','搜一下知识库','有没有AGV资料','技术资料','案例库','查一下选型资料'] },
  { id: 'query_org', examples: ['组织架构','谁负责技术','方案工程师示例负责什么','岗位职责','谁能审批','权限怎么分','公司有哪些人','查组织','公司都谁啊'] },
  { id: 'record_visit', examples: ['记录走访','记录沟通','今天去客户那里走了一趟','我今天去了个客户','昨天跑了趟客户那儿','今天拜访了一个客户','帮我记一下跟客户聊了啥','记录一下这次拜访','去电厂走了一趟','今天接触了一个新客户','见了个客户聊了聊','记一下客户走访','昨天拜访客户了','今天去电厂转了一圈','跟客户聊完帮我记一下'] },
  { id: 'create_customer', examples: ['新建客户','新增客户','建个客户','我想记录一个新客户','帮我建个客户档案','加一个新客户','客户建档','录入一个新客户','创建客户','给我建个新客户','给我整个客户','有个客户要记一下'] },
  { id: 'create_opportunity', examples: ['新加商机','新建商机','新增商机','加个商机','建个商机','创建商机','录一个商机','有个新商机要登记','帮我建个商机','新加一个商机','新加个商机呗'] },
  { id: 'create_intake', examples: ['立项','立个项目','新项目立项','我要立项','给客户立个项','走立项流程','开个项目','项目立项','帮我把这个项目立起来','我要立个项目'] },
  { id: 'daily_report', examples: ['日报','写日报','今天做了什么','记录日报','报一下今天进展','今日工作汇报','提交日报','今天的工作内容','写一下今天的日报'] },
  { id: 'help', examples: ['帮助','help','你能做什么','怎么用','有哪些功能','使用说明','你能干嘛'] },
  { id: 'smalltalk', examples: ['你好','在吗','谢谢','今天天气怎么样','你是谁','讲个笑话','最近怎么样','今天天气如何'] },
  { id: 'cancel', examples: ['取消','算了','不用了','不要了','先不','撤销','算了不弄了'] },
  { id: 'confirm', examples: ['确认','确认登记','确认立项','就这个','可以','好的就这个','确认提交','确认创建','就按这个来'] },
];

const STOP = new Set(['的','了','一个','一下','我','你','他','她','们','这','那','个','吗','呢','啊','呀','吧','有','在','和','跟','给','帮','要','想','去','到','看','查','说','呗','下']);

function tokens(text) {
  const s = String(text || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ').trim();
  const chars = [...s.replace(/\s+/g, '')];
  const grams = [];
  for (let i = 0; i < chars.length - 1; i += 1) grams.push(chars[i] + chars[i + 1]);
  return [...new Set([...chars, ...grams])].filter((t) => !STOP.has(t));
}

// ---------- 训练：文档集 ----------
const DOCS = [];
for (const it of INTENTS) for (const ex of it.examples) DOCS.push({ intent: it.id, tokens: tokens(ex) });

// TF-IDF
const df = new Map();
for (const d of DOCS) for (const t of d.tokens) df.set(t, (df.get(t) || 0) + 1);
const N = DOCS.length;
const idf = new Map([...df.entries()].map(([t, n]) => [t, Math.log((N + 1) / (n + 0.5)) + 1]));
const TFIDF = DOCS.map((d) => {
  const tf = new Map();
  for (const t of d.tokens) tf.set(t, (tf.get(t) || 0) + 1);
  const norm = Math.sqrt([...tf.entries()].reduce((s, [t, n]) => s + Math.pow(n * (idf.get(t) || 1), 2), 0)) || 1;
  return { intent: d.intent, vec: new Map([...tf.entries()].map(([t, n]) => [t, (n * (idf.get(t) || 1)) / norm])) };
});

// 多项式朴素贝叶斯（Laplace）
const VOCAB = new Set();
const CLASS_COUNT = new Map();
const CLASS_TOKENS = new Map();
for (const d of DOCS) {
  CLASS_COUNT.set(d.intent, (CLASS_COUNT.get(d.intent) || 0) + 1);
  if (!CLASS_TOKENS.has(d.intent)) CLASS_TOKENS.set(d.intent, new Map());
  const m = CLASS_TOKENS.get(d.intent);
  for (const t of d.tokens) { VOCAB.add(t); m.set(t, (m.get(t) || 0) + 1); }
}
const V = VOCAB.size;
const NB_INTENTS = [...CLASS_TOKENS.keys()];
const NB_TOTAL = new Map([...CLASS_TOKENS.entries()].map(([k, m]) => [k, [...m.values()].reduce((a, b) => a + b, 0)]));

function nbScores(toks) {
  const scores = new Map();
  for (const intent of NB_INTENTS) {
    let s = Math.log((CLASS_COUNT.get(intent) || 0) / DOCS.length);
    const m = CLASS_TOKENS.get(intent);
    const total = NB_TOTAL.get(intent) || 0;
    for (const t of toks) s += Math.log(((m.get(t) || 0) + 1) / (total + V));
    scores.set(intent, s);
  }
  // log-sum-exp softmax
  const mx = Math.max(...scores.values());
  let z = 0; for (const v of scores.values()) z += Math.exp(v - mx);
  const probs = new Map();
  for (const [k, v] of scores) probs.set(k, Math.exp(v - mx) / z);
  return probs;
}

function cosine(a, b) { let d = 0; for (const [t, v] of a) if (b.has(t)) d += v * b.get(t); return d; }

function tfidfScores(toks) {
  const tf = new Map();
  for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
  const norm = Math.sqrt([...tf.entries()].reduce((s, [t, n]) => s + Math.pow(n * (idf.get(t) || 1), 2), 0)) || 1;
  const q = new Map([...tf.entries()].map(([t, n]) => [t, (n * (idf.get(t) || 1)) / norm]));
  const scores = new Map();
  for (const d of TFIDF) { const s = cosine(q, d.vec); if (s > (scores.get(d.intent) || 0)) scores.set(d.intent, s); }
  return scores;
}

export function classifyIntent(text) {
  const toks = tokens(text);
  if (!toks.length) return { intent: 'unknown', confidence: 0, margin: 0, top: [] };
  const nb = nbScores(toks);
  const tf = tfidfScores(toks);
  const ids = new Set([...nb.keys(), ...tf.keys()]);
  const combined = new Map();
  for (const id of ids) combined.set(id, 0.65 * (nb.get(id) || 0) + 0.35 * (tf.get(id) || 0));
  const top = [...combined.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([intent, score]) => ({ intent, score: Number(score.toFixed(3)) }));
  return { intent: top[0]?.intent || 'unknown', confidence: top[0]?.score || 0, margin: (top[0]?.score || 0) - (top[1]?.score || 0), top };
}

export function listIntents() { return INTENTS.map((i) => i.id); }
export { INTENTS, tokens };
