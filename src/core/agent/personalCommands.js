/**
 * Fast, deterministic commands for the personal notepad and long-term memory.
 *
 * These commands do not need a cloud-model round trip. Business mutations stay
 * in the normal Agent confirmation path, while reminders and explicitly
 * requested memories are small, user-owned records that can be handled here.
 */
import {
  cancelReminder,
  completeReminder,
  createReminder,
  listReminders,
} from '../reminders/userReminders.js';
import {
  forgetFact,
  listRelevantMemory,
  rememberFact,
} from '../conv/longTermMemory.js';
import { createFollowPlan } from '../collab/followPlans.js';
import { listAccounts, listPeople } from '../crm/interactions.js';

const TIMEZONE = process.env.BOT_TIMEZONE || 'Asia/Shanghai';
const PROFILE_SCOPE_PREFIX = 'profile:';

const CHINESE_DIGITS = Object.freeze({
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
});

function parseChineseInteger(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw === '十') return 10;
  if (/^十[一二三四五六七八九]$/.test(raw)) {
    return 10 + CHINESE_DIGITS[raw.slice(1)];
  }
  if (/^[一二两三四五六七八九]十$/.test(raw)) {
    return CHINESE_DIGITS[raw[0]] * 10;
  }
  if (/^[一二两三四五六七八九]十[一二三四五六七八九]$/.test(raw)) {
    return CHINESE_DIGITS[raw[0]] * 10 + CHINESE_DIGITS[raw[2]];
  }
  if (/^[零〇一二两三四五六七八九]$/.test(raw)) return CHINESE_DIGITS[raw];
  return null;
}

function shanghaiDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    weekday: get('weekday'),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
  };
}

function shanghaiMidnightUtcMs(year, month, day) {
  return Date.UTC(year, month - 1, day) - 8 * 60 * 60 * 1000;
}

function dateAtShanghaiOffset(offset) {
  const base = shanghaiDateParts();
  const midday = new Date(shanghaiMidnightUtcMs(base.year, base.month, base.day) + 12 * 60 * 60 * 1000);
  midday.setUTCDate(midday.getUTCDate() + offset);
  return shanghaiDateParts(midday);
}

function nextWeekdayInShanghai(target) {
  const current = shanghaiDateParts();
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const currentDay = dayMap[current.weekday] ?? new Date().getDay();
  let delta = (target - currentDay + 7) % 7;
  if (delta === 0) delta = 7;
  return dateAtShanghaiOffset(delta);
}

function parseDatePart(text) {
  const full = text.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?/);
  if (full) {
    return {
      year: Number(full[1]),
      month: Number(full[2]),
      day: Number(full[3]),
      raw: full[0],
    };
  }

  const monthDay = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if (monthDay) {
    const current = shanghaiDateParts();
    return {
      year: current.year,
      month: Number(monthDay[1]),
      day: Number(monthDay[2]),
      raw: monthDay[0],
    };
  }

  const relative = text.match(/大后天|后天|明天|今天/);
  if (relative) {
    const offset = { 今天: 0, 明天: 1, 后天: 2, 大后天: 3 }[relative[0]];
    return { ...dateAtShanghaiOffset(offset), raw: relative[0] };
  }

  const weekday = text.match(/(?:下)?(?:周|星期|礼拜)([一二三四五六日天])/);
  if (weekday) {
    const targetMap = {
      一: 1,
      二: 2,
      三: 3,
      四: 4,
      五: 5,
      六: 6,
      日: 0,
      天: 0,
    };
    let next = nextWeekdayInShanghai(targetMap[weekday[1]]);
    if (/^下周/.test(weekday[0])) {
      const current = shanghaiDateParts();
      const currentDay = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[current.weekday];
      let delta = (targetMap[weekday[1]] - currentDay + 7) % 7;
      if (delta < 1) delta += 7;
      if (delta < 7) delta += 7;
      next = dateAtShanghaiOffset(delta);
    }
    return { ...next, raw: weekday[0] };
  }

  return null;
}

function parseTimePart(text) {
  const matched = text.match(
    /(上午|早上|下午|晚上|中午)?\s*(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*(?:[:：]|点|时)\s*(半|\d{1,2}|[零〇一二两三四五六七八九十]{1,3})?\s*分?/,
  );
  if (!matched) return null;
  let hour = parseChineseInteger(matched[2]);
  let minute = matched[3] === '半' ? 30 : parseChineseInteger(matched[3] || '0');
  if (hour == null || minute == null) return null;
  const period = matched[1] || '';
  if (['下午', '晚上'].includes(period) && hour < 12) hour += 12;
  if (period === '中午' && hour < 11) hour += 12;
  if (hour === 24) hour = 0;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { error: '提醒时间不是有效时刻', raw: matched[0] };
  }
  return { hour, minute, raw: matched[0] };
}

function normalizeNowMinute(parts) {
  return parts.hour * 60 + parts.minute;
}

function isoForShanghai({ year, month, day, hour, minute }) {
  const value = shanghaiMidnightUtcMs(year, month, day) + (hour * 60 + minute) * 60 * 1000;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseDue(text, now = new Date()) {
  const date = parseDatePart(text, now);
  const time = parseTimePart(text);
  if (time?.error) return { error: time.error };
  if (!date && !time) return null;

  const nowParts = shanghaiDateParts(now);
  let year = date?.year ?? nowParts.year;
  let month = date?.month ?? nowParts.month;
  let day = date?.day ?? nowParts.day;
  let hour = time?.hour ?? 9;
  let minute = time?.minute ?? 0;

  if (!date && time) {
    const candidate = shanghaiMidnightUtcMs(year, month, day) + (hour * 60 + minute) * 60 * 1000;
    if (candidate <= now.getTime()) {
      const tomorrow = dateAtShanghaiOffset(1);
      year = tomorrow.year;
      month = tomorrow.month;
      day = tomorrow.day;
    }
  }

  const iso = isoForShanghai({ year, month, day, hour, minute });
  if (!iso) return { error: '提醒时间无法识别，请换一种说法。' };
  if (Date.parse(iso) <= now.getTime()) return { error: '提醒时间已经过去，请指定未来时间。' };

  const rawParts = [date?.raw, time?.raw].filter(Boolean);
  return {
    iso,
    raw: rawParts.join(' '),
    rawParts,
    hasDate: Boolean(date),
    hasTime: Boolean(time),
    display: formatDateTime(iso),
  };
}

function parseRecurrence(text) {
  if (/每天|每日/.test(text)) return { frequency: 'daily', interval: 1 };
  if (/每周|每星期/.test(text)) return { frequency: 'weekly', interval: 1 };
  if (/每月/.test(text)) return { frequency: 'monthly', interval: 1 };
  if (/每年/.test(text)) return { frequency: 'yearly', interval: 1 };
  return null;
}

function cleanCommandSubject(value) {
  return String(value || '')
    .replace(/^[\s,，。；;:：、-]+/, '')
    .replace(/^(?:请|麻烦|帮我|到时候|准时)\s*/, '')
    .replace(/^提醒我\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractReminderParts(text) {
  const recurrence = parseRecurrence(text);
  const due = parseDue(text);
  if (due?.error) return due;
  if (!due) {
    return {
      error: '请补充提醒时间，例如“明天下午3点回访客户”。',
    };
  }
  let subject = String(text || '')
    .replace(/(?:请)?(?:到时候|按时)?提醒我/, '')
    .replace(/(?:帮我)?记(?:一下|个|一条|一条?(?:事|事项|备忘))?/, '')
    .replace(/备忘(?:录)?/, '')
    .replace(/(?:每天|每日|每周|每星期|每月|每年)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  subject = subject.replace(due.raw, '');
  for (const part of [...(due.rawParts || [])].sort((a, b) => b.trim().length - a.trim().length)) {
    const needle = part.trim();
    if (needle) subject = subject.split(needle).join(' ');
  }
  subject = subject.replace(/\s+/g, ' ').trim();
  subject = cleanCommandSubject(subject);
  if (!subject) subject = '查看记事板';
  return { due, recurrence, subject };
}

export function formatDateTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value || '');
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function response({ title, summary, status = 'ok', fields = [], kind = 'result' }) {
  return {
    kind,
    status,
    title,
    summary,
    fields,
    actions: [],
    links: [],
  };
}

function profileScope(userid) {
  return PROFILE_SCOPE_PREFIX + String(userid || '');
}

function activeReminderRows({ userid, scopeKey, limit = 20 }) {
  return listReminders({
    ownerUserId: userid,
    scopeKey,
    status: ['SCHEDULED', 'CLAIMED', 'FAILED', 'UNKNOWN'],
    limit,
  });
}

function reminderListText(rows) {
  if (!rows.length) return '暂无待办提醒。';
  return rows.map((item, index) => {
    const repeated = item.recurrence
      ? ` · ${item.recurrence.frequency === 'daily' ? '每天' : item.recurrence.frequency === 'weekly' ? '每周' : item.recurrence.frequency === 'monthly' ? '每月' : '每年'}`
      : '';
    return `${index + 1}. ${formatDateTime(item.remindAt)}${repeated}\n   ${item.title}${item.content ? '：' + item.content : ''}`;
  }).join('\n');
}

function findReminder(rows, fragment) {
  const needle = String(fragment || '').trim().toLowerCase();
  if (!needle) return null;
  return rows.find((item) => (
    String(item.id).toLowerCase() === needle
    || String(item.id).toLowerCase().endsWith(needle)
    || String(item.title || '').toLowerCase().includes(needle)
    || String(item.content || '').toLowerCase().includes(needle)
  )) || null;
}

function memoryTypeOf(content) {
  return /(?:以后|默认|每次|一律|始终|不要|必须)/.test(content) ? 'instruction' : 'preference';
}

function memoryListText(items) {
  if (!items.length) return '还没有保存长期记忆。可以说“记住：以后汇报先给结论”。';
  return items.map((item, index) => `${index + 1}. ${item.content}`).join('\n');
}

/**
 * 把提醒里提到的公司/联系人解析成 CRM 实体。
 * 返回 ambiguous/missing 时由调用方让用户补充上下文，绝不猜测写入。
 */
async function resolveReminderContext(user, subject) {
  const text = String(subject || '').trim();
  if (!text || !/(客户|公司|联系人|商机|项目|跟进|拜访|联系|合同|打电话|回访|沟通|对接|约见|见面)/.test(text)) return null;
  let accounts = [];
  let people = [];
  try {
    [accounts, people] = await Promise.all([
      listAccounts(user, ''),
      listPeople(user, ''),
    ]);
  } catch {
    return null;
  }
  const accountMatches = (accounts || []).filter((account) => {
    const names = [account?.name, ...(account?.memberNames || [])].filter(Boolean);
    return names.some((name) => {
      const raw = String(name);
      const short = raw.replace(/(?:股份有限公司|有限责任公司|有限公司|集团|科技|实业|股份)/g, '').trim();
      return text.includes(raw) || (short.length >= 2 && text.includes(short));
    });
  });
  const peopleMatches = (people || []).filter((person) => (
    person?.name && text.includes(String(person.name))
  ));
  const dedupe = (items, keyOf) => {
    const seen = new Set();
    return items.filter((item) => {
      const key = String(keyOf(item) || '');
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const accountHits = dedupe(accountMatches, (account) => account.id);
  const peopleHits = dedupe(peopleMatches, (person) => person.id);
  if (peopleHits.length > 1) {
    return {
      ambiguous: true,
      message: `我听到「${text}」，匹配到多位联系人：${peopleHits.slice(0, 5).map((p) => p.name).join('、')}。请补充是哪一位联系人。`,
    };
  }
  if (accountHits.length > 1) {
    return {
      ambiguous: true,
      message: `我听到「${text}」，匹配到多个客户：${accountHits.slice(0, 5).map((a) => a.name).join('、')}。请补充完整公司名。`,
    };
  }
  if (peopleHits.length === 1) {
    const person = peopleHits[0];
    return {
      entityType: 'contact',
      entityId: String(person.id),
      label: person.name,
      companyName: person.companyName || '',
    };
  }
  if (accountHits.length === 1) {
    const account = accountHits[0];
    const companyId = account.memberCompanyIds?.[0] || account.crmObjectId || account.id;
    return {
      entityType: 'company',
      entityId: String(companyId),
      label: account.name,
    };
  }
  if (/(客户|公司|联系人|商机|项目|合同|打电话|回访|沟通|对接|约见|见面)/.test(text)) {
    return {
      missing: true,
      message: `我还没有在 CRM 中找到「${text}」对应的公司或联系人。请补充完整公司名，或告诉我是哪位联系人。`,
    };
  }
  return null;
}

/**
 * @returns {Promise<object|null>} null means the request belongs to the normal
 * business Agent path.
 */
export async function handlePersonalCommand({
  user,
  scopeKey,
  text,
  requestKey = '',
}) {
  const raw = String(text || '').trim();
  if (!raw || !user?.userid || !scopeKey) return null;
  if (
    String(scopeKey).startsWith('group:')
    && /(?:记事板|提醒|记住|记得|忘掉|记忆)/.test(raw)
  ) {
    return response({
      kind: 'clarification',
      status: 'awaiting_input',
      title: '请在私聊使用记事板',
      summary: '提醒、记事和个人长期记忆只在本人私聊中办理，避免把个人安排发送到群里。',
    });
  }

  if (/^(?:(?:查看|打开|看看)\s*)?(?:我的\s*)?(?:记事板|提醒列表|提醒事项|提醒)(?:列表)?[。.!！]?$/.test(raw)) {
    const rows = activeReminderRows({ userid: user.userid, scopeKey });
    return response({
      title: '我的提醒',
      summary: reminderListText(rows),
      fields: rows.slice(0, 6).map((item) => ({
        label: formatDateTime(item.remindAt),
        value: item.title,
      })),
    });
  }

  const close = raw.match(/^(完成|取消)(?:提醒)?\s*[:：]?\s*(.+)$/);
  const explicitlyTargetsReminder = /^(?:完成|取消)(?:提醒|提醒事项|备忘)/.test(raw);
  const referencesBusinessObject = /(?:商机|客户|公司|联系人|项目|合同|任务|审批|草稿)/
    .test(raw);
  if (close && (explicitlyTargetsReminder || !referencesBusinessObject)) {
    const rows = activeReminderRows({ userid: user.userid, scopeKey });
    const hit = findReminder(rows, close[2]);
    if (!hit) {
      return response({
        kind: 'clarification',
        status: 'awaiting_input',
        title: '没有找到对应提醒',
        summary: '请回复提醒序号中的标题关键词，或先发送“记事板”查看完整列表。',
      });
    }
    const result = close[1] === '完成'
      ? completeReminder({
        id: hit.id,
        ownerUserId: user.userid,
        actorUserId: user.userid,
        scopeKey,
      })
      : cancelReminder({
        id: hit.id,
        ownerUserId: user.userid,
        actorUserId: user.userid,
        scopeKey,
      });
    if (!result.ok) {
      return response({
        kind: 'error',
        status: 'retryable_error',
        title: '提醒状态未更新',
        summary: result.message || result.code || '请稍后重试。',
      });
    }
    return response({
      title: close[1] === '完成' ? '提醒已完成' : '提醒已取消',
      summary: `${hit.title}\n${formatDateTime(hit.remindAt)}`,
    });
  }

  const recallMemory = /^(?:你记得(?:我)?什么|查看|打开|我的)?\s*(?:长期记忆|记忆|偏好)(?:列表)?[。.!！]?$/.test(raw)
    || /^你记得(?:我)?什么[？?。.!！]?$/.test(raw);
  if (recallMemory) {
    const items = listRelevantMemory({
      ownerUserId: user.userid,
      actorUserId: user.userid,
      scopeKey: profileScope(user.userid),
      limit: 30,
    });
    return response({
      title: '我记住的长期信息',
      summary: memoryListText(items),
      fields: items.slice(0, 6).map((item) => ({ label: '记忆', value: item.content })),
    });
  }

  const forget = raw.match(/^(?:忘掉|忘记|删除记忆)\s*[:：]?\s*(.+)$/);
  if (forget) {
    const items = listRelevantMemory({
      ownerUserId: user.userid,
      actorUserId: user.userid,
      scopeKey: profileScope(user.userid),
      limit: 100,
    });
    const needle = forget[1].trim().toLowerCase();
    const hit = items.find((item) => (
      String(item.id).toLowerCase() === needle
      || String(item.id).toLowerCase().endsWith(needle)
      || String(item.content).toLowerCase().includes(needle)
    ));
    if (!hit) {
      return response({
        kind: 'clarification',
        status: 'awaiting_input',
        title: '没有找到对应记忆',
        summary: '先发送“你记得什么”查看已保存内容，再用其中一段关键词删除。',
      });
    }
    const result = forgetFact({
      id: hit.id,
      ownerUserId: user.userid,
      actorUserId: user.userid,
      scopeKey: profileScope(user.userid),
    });
    return response({
      title: result.ok ? '长期记忆已删除' : '长期记忆未删除',
      summary: result.ok ? hit.content : result.message || result.code,
      status: result.ok ? 'ok' : 'retryable_error',
      kind: result.ok ? 'result' : 'error',
    });
  }

  const remember = raw.match(/^(?:请)?(?:记住|帮我记住|还要记住)\s*[:：,，]?\s*(.+)$/);
  if (remember) {
    const content = remember[1].trim();
    const result = rememberFact({
      ownerUserId: user.userid,
      actorUserId: user.userid,
      scopeKey: profileScope(user.userid),
      type: memoryTypeOf(content),
      content,
      confidence: 0.9,
      source: {
        type: 'user_confirmation',
        turnId: requestKey || null,
        channel: String(scopeKey).split(':')[0] || 'bot',
        actorUserId: user.userid,
      },
    });
    if (!result.ok) {
      return response({
        kind: 'error',
        status: 'retryable_error',
        title: '没有保存这条记忆',
        summary: result.message || result.code,
      });
    }
    return response({
      title: result.created ? '已记住' : '这条信息已经在记忆中',
      summary: content,
    });
  }

  const reminderRequest = /提醒我|提醒一下|到时候提醒|到.{0,40}提醒|(?:记一下|记个事|记事|备忘)/.test(raw);
  if (reminderRequest) {
    const parsed = extractReminderParts(raw);
    if (parsed.error) {
      return response({
        kind: 'clarification',
        status: 'awaiting_input',
        title: '请补充提醒时间',
        summary: parsed.error,
      });
    }
    const context = await resolveReminderContext(user, parsed.subject);
    if (context?.ambiguous || context?.missing) {
      return response({
        kind: 'clarification',
        status: 'awaiting_input',
        title: '请补充提醒对象',
        summary: context.message,
      });
    }
    if (context?.entityType && context?.entityId) {
      const plan = createFollowPlan(user, {
        requestId: requestKey ? `bot-follow-plan:${requestKey}` : `bot-follow-plan:${Date.now()}`,
        title: parsed.subject,
        description: `${parsed.subject}（由小新根据当前对话创建）`,
        remindAt: parsed.due.iso,
        timezone: TIMEZONE,
        entityType: context.entityType,
        entityId: context.entityId,
        source: {
          type: 'bot_message',
          actorUserId: user.userid,
          channel: String(scopeKey).split(':')[0] || 'bot',
        },
      });
      if (!plan?.ok) {
        return response({
          kind: 'error',
          status: 'retryable_error',
          title: '跟进提醒没有创建',
          summary: plan?.message || plan?.code || '跟进计划服务暂时不可用',
        });
      }
      return response({
        kind: 'answer',
        title: plan.created === false ? '跟进提醒已经存在' : '跟进提醒已创建',
        summary: `${parsed.subject}\n对象：${context.label}${context.companyName ? `（${context.companyName}）` : ''}\n提醒时间：${parsed.due.display}`,
        fields: [
          { label: '事项', value: parsed.subject },
          { label: '客户/联系人', value: context.label },
          { label: '时间', value: parsed.due.display },
        ],
      });
    }
    const result = createReminder({
      ownerUserId: user.userid,
      actorUserId: user.userid,
      scopeKey,
      idempotencyKey: requestKey ? `personal-reminder:${requestKey}` : `personal-reminder:${Date.now()}`,
      kind: 'memo',
      title: parsed.subject,
      content: parsed.subject,
      remindAt: parsed.due.iso,
      timezone: TIMEZONE,
      recurrence: parsed.recurrence,
      sourceTurnId: requestKey || null,
      source: {
        type: 'user_message',
        actorUserId: user.userid,
        channel: String(scopeKey).split(':')[0] || 'bot',
      },
    });
    return response({
      title: result.created ? '提醒已记下' : '提醒已经存在',
      summary: `${parsed.subject}\n提醒时间：${parsed.due.display}`,
      fields: [
        { label: '事项', value: parsed.subject },
        { label: '时间', value: parsed.due.display },
      ],
    });
  }

  return null;
}
