/**
 * 小新 · 聊天转待办
 *
 * 场景：员工把一段聊天记录（合并转发 / 直接粘贴）发给小新，
 *      小新提取出「事项 / 负责人 / 截止时间」，确认后批量建任务。
 *
 * 设计要点：
 *   ① LLM 只做「文本 → 结构化待办」，不接触数据库
 *   ② 建库前必须在对话里让用户确认（老板要求人工复核）
 *   ③ 信息不全的标注「待确认」，不瞎猜
 *   ④ 负责人匹配不到系统用户时，建任务但不指派，并标注出来
 *
 * 安全边界：
 *   提取结果先存在内存（按 userid 暂存），用户确认后才落库。
 */
import { config } from './config.js';
import { createLogger } from './logger.js';
import { ROLES, listVerifiedUsers } from './permission.js';

const log = createLogger(config.app.logLevel);

/** 待确认的提取结果缓存：userid -> { items, at } */
const pending = new Map();
const PENDING_TTL_MS = 10 * 60 * 1000; // 10 分钟

const EXTRACT_PROMPT = `你是企业待办提取助手。把聊天内容整理成待办清单。

规则：
1. 只提取「明确要做的事」，不要把闲聊、已完成的、正在讨论中的算进去
2. 每项包含：事项(what)、负责人(who)、截止时间(due)
3. 信息没提到的，字段留空字符串，不要编造
4. 截止时间尽量转成 YYYY-MM-DD；只有「下周一」这种相对说法，算出具体日期（今天是 {TODAY}）
5. 最多提取 20 条

严格只输出 JSON，不要 markdown 代码块：
{"items":[{"what":"...","who":"...","due":"YYYY-MM-DD 或空"}]}

示例输入：
"张三：明天把报价单发给客户
李四：我后天处理一下现场问题
王五：这个先放放，下周再说"

输出：
{"items":[
  {"what":"把报价单发给客户","who":"张三","due":"{TOMORROW}"},
  {"what":"处理现场问题","who":"李四","due":"{DAY_AFTER}"}
]}`;

/** 格式化日期为 YYYY-MM-DD */
function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 调用 LLM 提取待办
 * @returns {Promise<Array<{what,who,due}>|null>}
 */
export async function extractTodos(text) {
  if (!config.llm.ready) {
    throw new Error('未配置 LLM，无法提取待办');
  }

  const today = new Date();
  const tomorrow = new Date(Date.now() + 86400_000);
  const dayAfter = new Date(Date.now() + 2 * 86400_000);

  const sys = EXTRACT_PROMPT.replace('{TODAY}', ymd(today))
    .replace('{TOMORROW}', ymd(tomorrow))
    .replace('{DAY_AFTER}', ymd(dayAfter));

  const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.llm.apiKey}`,
    },
    body: JSON.stringify({
      model: config.llm.model,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: text },
      ],
      temperature: 0,
      max_tokens: 2000,
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`LLM 返回 ${res.status}: ${err.slice(0, 200)}`);
  }

  const json = await res.json();
  const raw = json.choices?.[0]?.message?.content ?? '';
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('LLM 返回的格式无法解析');
  }

  const items = Array.isArray(parsed.items) ? parsed.items : [];
  log.info(`[待办提取] ${items.length} 条`);
  return items.slice(0, 20);
}

/** 按姓名找企微 userid（模糊匹配） */
function matchUser(name) {
  if (!name) return null;
  for (const u of listVerifiedUsers()) {
    const uid = u.userid;
    if (u.name && (u.name === name || u.name.includes(name) || name.includes(u.name))) {
      return { userid: uid, ...u };
    }
  }
  return null;
}

/** 把提取结果存起来等确认 */
export function stashPending(userid, items) {
  pending.set(userid, { items, at: Date.now() });
}

/** 取出待确认结果 */
export function takePending(userid) {
  const p = pending.get(userid);
  if (!p) return null;
  if (Date.now() - p.at > PENDING_TTL_MS) {
    pending.delete(userid);
    return null;
  }
  return p.items;
}

/** 清掉 */
export function clearPending(userid) {
  pending.delete(userid);
}

/**
 * 把提取结果渲染成预览文本
 */
export function renderPreview(items) {
  if (!items.length) {
    return '没从这段内容里提取到待办。可以再发一次，或说明一下哪些是待办。';
  }

  const lines = items.map((it, i) => {
    const who = it.who || '';
    const matched = matchUser(who);
    const whoLine = who
      ? matched
        ? `👤 ${who}`
        : `👤 ${who} ⚠️系统里没这个人`
      : '👤 **待确认**';
    const dueLine = it.due ? `📅 ${it.due}` : '📅 **待确认**';
    return `${i + 1}. **${it.what || '（没说清做什么）'}**\n   ${whoLine} · ${dueLine}`;
  });

  const noWho = items.filter((i) => !i.who).length;
  const noDue = items.filter((i) => !i.due).length;
  const notes = [];
  if (noWho) notes.push(`${noWho} 条缺负责人`);
  if (noDue) notes.push(`${noDue} 条缺截止时间`);

  return (
    `📋 从聊天里提取到 **${items.length}** 条待办：\n\n` +
    lines.join('\n\n') +
    (notes.length ? `\n\n_${notes.join('，')}，已标为待确认_` : '') +
    `\n\n确认无误请回复 **确认建任务**，不想建就回复 **取消**。`
  );
}

/** 查找项目（可选关联） */
async function findProjectIdByName(name) {
  if (!name) return null;
  const { query } = await import('./twenty.js');
  try {
    const d = await query(
      `query($kw: String!){ projects(first:1, filter:{ name:{ like: $kw } }){ edges{ node{ id } } } }`,
      { kw: `%${name}%` },
    );
    return d.projects.edges[0]?.node.id ?? null;
  } catch {
    return null;
  }
}

/**
 * 确认后批量建任务
 * @returns {{created:number, skipped:number, details:Array}}
 */
export async function commitTodos(user, items) {
  const { createTask } = await import('./workflow.js');

  let created = 0;
  const details = [];

  for (const it of items) {
    const title = (it.what || '').trim();
    if (!title) continue;

    const matched = matchUser(it.who);
    const projectId = await findProjectIdByName(it.what);

    try {
      const task = await createTask(user, {
        title,
        projectId,
        assigneeUserid: matched?.userid,
        dueAt: it.due && /^\d{4}-\d{2}-\d{2}$/.test(it.due) ? `${it.due}T10:00:00` : undefined,
      });
      created += 1;
      details.push({
        title,
        assignee: matched?.name ?? null,
        assigneeMissing: Boolean(it.who && !matched),
        due: it.due || null,
        id: task.id,
      });
    } catch (err) {
      log.error(`建任务失败: ${title} - ${err.message}`);
      details.push({ title, error: err.message });
    }
  }

  log.info(`[待办建单] ${user.name} 建了 ${created} 条任务`);
  return { created, details };
}

/** 渲染建单结果 */
export function renderCommitResult(result) {
  if (!result.created) {
    return '⚠️ 一条任务都没建成，请检查内容后重试。';
  }
  const lines = result.details
    .filter((d) => !d.error)
    .map((d, i) => {
      const who = d.assignee ? `→ ${d.assignee}` : d.assigneeMissing ? '→ ⚠️未指派（系统无此人）' : '→ 未指派';
      const due = d.due ? ` · 截止 ${d.due}` : '';
      return `${i + 1}. ${d.title}  ${who}${due}`;
    });

  const failed = result.details.filter((d) => d.error);

  return (
    `✅ 已创建 **${result.created}** 条任务\n\n` +
    lines.join('\n') +
    (failed.length ? `\n\n⚠️ ${failed.length} 条失败：\n` + failed.map((f) => `  · ${f.title}: ${f.error}`).join('\n') : '') +
    `\n\n可在企微说 \`我的任务\` 查看。`
  );
}
