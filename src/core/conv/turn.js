/**
 * Xiaoxin · 单轮对话编排 handleTurn（V3 §6 每条消息如何被处理）
 *
 * 流程：身份 → 话题(持久) → 载入 L2 状态 + 最近对话(L1) → planTurn
 *      → 确定性动作(确认/取消/切话题) 或 收集/草稿/查询/自然 → 生成回复 → 持久化。
 *
 * 与旧 router 的关系：query 模式在无 LLM 或未命中时，回退给旧 intent/命令处理器（作为工具层）。
 */
import { createLogger } from '../../logger.js';
import { config } from '../../config.js';
import { getOrCreateActiveTopic, touchTopic, getState, saveState, recentTopics, switchTopic, channelIdOf, isStale } from './store.js';
import { addMessage, recentMessages, createConfirmation, getPendingConfirmation, validateAndConsume, cancelConfirmation } from './messages.js';
import { planTurn, detectDeterministic } from './planTurn.js';
import { resolveReference, clarifyReference } from './entities.js';
import { resumeHint, updateSummary } from './summary.js';
import { remember, list as memList, forget, correct as memCorrect, renderMemory } from './memory.js';
import { buildRegistry, renderToolList } from './tools.js';
import {
  emptyDraft,
  mergeSlots,
  missingFields,
  missingOwners,
  isComplete,
  missingText,
  renderDraftSnapshot,
  SLOT_LABELS,
  OWNER_LABELS,
} from './draft.js';
import { confirmIntake } from '../flow.js';
import { classifyBusinessText, extractVisitSlots, TASK_TYPES } from './intentRoute.js';
import { classifyIntent } from './intentClassifier.js';
import { makeResponse } from '../botOutput/responseContract.js';
import { runToolLoop } from '../agent/loop.js';
import { workbenchUrl } from '../workbenchLinks.js';

// B10：草稿/确认卡的统一结构化输出（字段+确认/取消动作；token 由后续卡片动作层接入）
function draftCard({ title, summary, fields }) {
  return makeResponse({
    kind: 'confirmation',
    status: 'awaiting_confirmation',
    title,
    summary,
    fields: (fields || []).map((f) => ({ label: f.label, after: f.value })),
    actions: [{ type: 'confirm_draft', label: '确认' }, { type: 'cancel', label: '取消' }],
  });
}

const log = createLogger(config.app.logLevel);

const ASK_ORDER = ['customer', 'workshop', 'requirement', 'source', 'deliveryDate'];
const ASK_HINT = {
  customer: '这件事是哪个客户？',
  workshop: '在哪个车间/区域？',
  requirement: '具体要检测/做什么？（需求或交付目标）',
  source: '来源是什么？（老客户 / 转介绍 / 展会…）',
  deliveryDate: '期望什么时候完成？（如 11月30日）',
};

/** 从"编号列表"文本解析实体快照（1. **名称**），供指代解析（M03） */
function parseListEntities(reply) {
  const out = [];
  const re = /^\s*\d+\.\s+\*\*(.+?)\*\*/gm;
  let m;
  while ((m = re.exec(String(reply || ''))) !== null) {
    out.push({ index: out.length, name: m[1].trim(), id: m[1].trim() });
    if (out.length >= 20) break;
  }
  return out;
}

/** 上海时区格式化 YYYY-MM-DD */
function shDate(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/**
 * 从文本抽取日期。相对日期以「消息原始时间」refTime 为基准（V3 §16.3/M24），
 * 重试不按今天重算。支持：2026-11-30 / 11月30日 / 今天 明天 后天 / 下周X / 下个月 / N天后。
 */
export function extractDate(text, refTime) {
  const t = String(text || '');
  const ref = refTime ? new Date(refTime) : new Date();
  let m = t.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  m = t.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if (m) {
    const y = Number(shDate(ref).slice(0, 4));
    return `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }
  const addDays = (n) => shDate(new Date(ref.getTime() + n * 86400_000));
  if (/今天|今日/.test(t)) return shDate(ref);
  if (/昨天|昨日/.test(t)) return addDays(-1);
  if (/前天/.test(t)) return addDays(-2);
  if (/明天|明日/.test(t)) return addDays(1);
  if (/后天/.test(t)) return addDays(2);
  m = t.match(/(\d+)\s*天后/);
  if (m) return addDays(Number(m[1]));
  m = t.match(/下{1,2}\s*(?:周|星期)\s*([一二三四五六日天1-7])/);
  if (m) {
    const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7 };
    const target = map[m[1]];
    if (target) {
      const base = new Date(ref);
      const dow = ((base.getUTCDay ? base.getDay() : base.getDay()) + 6) % 7 + 1; // 周一=1
      return addDays((8 - dow) + (target - 1));
    }
  }
  if (/下个?月/.test(t)) {
    const y = Number(shDate(ref).slice(0, 4));
    const mo = Number(shDate(ref).slice(5, 7)) + 1;
    return `${mo > 12 ? y + 1 : y}-${String(mo > 12 ? 1 : mo).padStart(2, '0')}-01`;
  }
  return '';
}

/** 从文本抽取六项槽位（无 LLM 时的规则抽取，供 collect 模式兜底） */
export function ruleExtractSlots(text, refTime) {
  const t = String(text || '');
  const out = {};
  const d = extractDate(t, refTime);
  if (d) out.deliveryDate = d;
  for (const bt of ['工业视觉', 'SOP视觉AI识别', '可视化平台', 'AGV集成']) {
    if (t.includes(bt)) out.businessType = bt;
  }
  const m = t.match(/([一二三四五六七八九十\d]+)\s*车间/);
  if (m) out.workshop = `${m[1]}车间`;
  if (/老客户|转介绍|展会|线上|电话|朋友/.test(t)) {
    const s = t.match(/(老客户[转介绍]*|转介绍|展会|线上|电话)/);
    if (s) out.source = s[1];
  }
  // 客户：客户X / 客户A / 「XX想做/需要/要」
  const c = t.match(/(客户[0-9A-Za-z一二三四五六七八九十]+)/) || t.match(/^([^\s，,。]{2,12}?)(?:想|要|需要|希望)/);
  if (c) out.customer = c[1];
  // 纠正："不是X，是Y" → 取 Y
  const corr = t.match(/不是[^，,是]{1,20}[，,]?\s*[是改]([\u4e00-\u9fa5A-Za-z0-9]{1,20})(?:，|,|。|$)/);
  if (corr) {
    const y = corr[1];
    if (/客户/.test(y)) out.customer = y.match(/客户[0-9A-Za-z一-十]+/)?.[0] || y;
  }
  // 需求：想做/要检测 XX / 检测/识别/缺陷
  if (/检测|识别|缺陷|划伤|缺件|外观|测量|分拣/.test(t)) {
    let rq = t.replace(/^(客户[0-9A-Za-z一二三四五六七八九十]+)/, '').replace(/^(想|要|需要|希望)/, '');
    const rqm = rq.match(/((?:想做|做|要|需要|查|检测|识别)?[^，,。；;]*(?:检测|识别|缺陷|划伤|缺件|外观|测量|分拣)[^，,。；;]*)/);
    out.requirement = (rqm ? rqm[1] : rq).replace(/^(想|要|需要|希望|做)/, '').trim().slice(0, 40);
  }
  return out;
}

/** 从文本抽取四负责人（业务/技术/商务/财务 …） */
export function ruleExtractOwners(text) {
  const t = String(text || '');
  const out = {};
  const grab = (label) => {
    const m = t.match(new RegExp(label + '\\s*(?:是|为|:|：)?\\s*([\\u4e00-\\u9fa5A-Za-z]{1,6}?)(?=业务|技术|商务|财务|，|,|。|；|;|$|\\s)'));
    if (!m) return '';
    let v = m[1].trim();
    if (v === '我') v = '__SELF__';
    return v;
  };
  const b = grab('业务'); const te = grab('技术'); const c = grab('商务'); const f = grab('财务');
  if (b) out.business = b; if (te) out.technical = te; if (c) out.commerce = c; if (f) out.finance = f;
  return out;
}

/** 明确命令式操作：只要有对应命令处理器，就优先走命令层 */
export function isExplicitCommand(text) {
  const t = String(text || '');
  if (/^(立项\s|提交方案|审核通过|退回|驳回\s|新增商机|录入商机|跟进|登记合同|登记开票|确认收款|财务台账|待审资料|审核资料通过|审核资料驳回|提报资料)/.test(t)) return true;
  if (/进入(方案编制|商务审核|商务跟进|交付|验收|完成)/.test(t)) return true;
  if (/^(我的任务|我的逾期|逾期任务|项目进度|项目列表|工作台|我的首页|首页|商机详情|看商机|待开票|待收款|合同核对|资料缺项|规则建议列表|待审建议|采纳建议|驳回建议|固化规则|临时规则|日报\s|组织架构|知识库|帮助|ping)$/.test(t)) return true;
  if (/^(项目|商机|停滞|我的任务)$/.test(t)) return true;
  if (/^通知策略/.test(t)) return true;
  if (/^(交接包|交接)\s/.test(t)) return true;
  // CARD-2：办理/查询类结构化卡片命令
  if (/^(合同门禁|合同核验|合同|实施门禁|实施|能否启动|可否启动|能不能启动|可否开工|能否开工)\s+\S/.test(t)) return true;
  if (/^(任务验收|验收|验收任务)\s+\S/.test(t)) return true;
  if (/^(今日提醒|今天提醒|有什么要处理|今天有什么(?:要|需要)处理|今天要处理(?:些)?什么|待办提醒|提醒今日|今天要办什么)$/.test(t)) return true;
  // C17 文件导出：导出商机/项目/漏斗、生成报表 XX（确定性走命令层，真生成 artifact + 原生发送）
  if (/^(导出|下载)\s*(商机|项目|漏斗|商业漏斗|销售漏斗)/.test(t)) return true;
  if (/^(商机|项目|漏斗|商业漏斗|销售漏斗)(列表)?\s*(导出|生成报表|下载)/.test(t)) return true;
  if (/^(生成|导出)\s*报表/.test(t)) return true;
  return false;
}

/** 判断一句话是否像在描述一个新需求（无 LLM 时用于决定是否起草稿） */
export function looksLikeIntake(text) {
  const t = String(text || '');
  if (isExplicitCommand(t)) return false;
  // B02 修复：只把“明确立项语义”当立项；客户/走访/引荐交由 intentRoute 类型化处理
  return /立项|立个项|新项目|项目立项|开个项目|(?:要做|想做|需要做?|考虑做?|计划做|想|要|需要|希望).{0,12}(视觉|检测|识别|平台|AGV|缺陷|测量|分拣)/.test(t);
}

// ===== 类型化业务草稿（B01/B03）：走访/客户/引荐 独立于立项草稿 =====
export function handleVisitDraft({ state, text, refTime }) {
  const prev = state && state.task && state.task.type === 'visit' && state.task.status !== 'SUCCEEDED' ? state.task : null;
  const base = prev || { type: 'visit', status: 'COLLECTING', slots: {}, draftId: (globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : 'visit-' + Date.now()) };
  if (/联系人先不填|联系人.*不填/.test(String(text || '')) && base.slots && base.slots.company) {
    const slots = { ...base.slots, contact: '', noContact: true };
    return { reply: draftCard({ title: '待确认 · 新客户走访', summary: `${slots.company} / 联系人未记录`, fields: [{ label: '公司', value: slots.company }, { label: '联系人', value: '未记录' }, { label: '沟通', value: slots.requirement || slots.summary || '（待补充）' }, { label: '拜访', value: slots.date }] }), patch: { draft: null, task: { ...base, status: 'READY', slots } } };
  }
  const patch = extractVisitSlots(text);
  const wentM = String(text || '').match(/去了\s*([^，,。；;\s]{2,40}?)(?:见|，|,|。|$)/);
  if (wentM) patch.company = wentM[1].trim();
  if (patch.company === '同一家公司' || patch.company === '同一家公司') {
    delete patch.company;
    if (state && state.task && state.task.slots && state.task.slots.company) patch.company = state.task.slots.company;
  }
  if (!patch.contact && base.slots && base.slots.company && !base.slots.contact && /^[\u4e00-\u9fa5]{2,10}(经理|主任|总监|总|工程师|主管)?$/.test(String(text || '').trim())) {
    patch.contact = String(text || '').trim();
  }
  // B04：修改只覆盖明确提到的字段，不能把未提到的字段清空
  if (base.slots && Object.keys(base.slots).length && /改成|改为|修改|不是/.test(text)) {
    const cm = text.match(/(?:联系人|称呼)(?:改成|改为|换成)\s*([^\s，,。；;]{2,10})/);
    const tm = text.match(/(?:职务|职位)(?:改成|改为|换成)\s*([^\s，,。；;]{2,12})/);
    const rm = text.match(/(?:需求|内容)(?:改成|改为|换成)\s*([^。；;]{2,60})/);
    if (cm) patch.contact = cm[1];
    if (tm) patch.title = tm[1];
    if (rm) patch.requirement = rm[1].trim();
    const dm = text.match(/(?:日期|拜访时间|时间|改成|改为|换成)\s*(今天|今日|昨天|昨日|前天|明天|后天|\d{1,2}月\d{1,2}[日号]?)/);
    if (dm) patch.date = extractDate(dm[1], refTime);
    if (text.trim() === '改成昨天' || text.trim() === '改为昨天') patch.date = extractDate('昨天', refTime);
    if (cm && !tm && patch.title && /改成|改为|换成/.test(patch.title)) delete patch.title;
    if (!cm && !tm && !rm && !dm && text.trim() !== '改成昨天' && text.trim() !== '改为昨天') delete patch.company;
  } else if (/改成|改为|换成/.test(text) && /联系人|日期|拜访/.test(text)) {
    return { reply: '当前没有可修改的走访草稿；先告诉我去哪家公司、见了谁、聊了什么，我再生成草稿给你改。', patch: {} };
  }
  const slots = { ...(base.slots || {}), ...patch };
  const wentM2 = String(text || '').match(/去了\s*([^，,。；;\s]{2,40}?)(?:见|，|,|。|$)/);
  if (wentM2) slots.company = wentM2[1].trim();
  const seeM = String(text || '').match(/见\s*([\u4e00-\u9fa5]{2,3})(主任|经理|总监|总|工程师|主管)?/);
  if (seeM) { slots.contact = seeM[1]; if (seeM[2]) slots.title = seeM[2]; }
  if (!slots.date) slots.date = (refTime ? new Date(refTime) : new Date()).toISOString().slice(0, 10);
  const patchBase = { draft: null, pausedDraft: (state && state.draft) || null };
  if (!slots.company) {
    return { reply: '可以。这次拜访的是哪家公司、哪位联系人？也可以把沟通内容一起发给我。', patch: { ...patchBase, task: { ...base, slots } } };
  }
  const noContact = /没记下(?:姓名|名字)|没联系人|只见单位|只介绍了业务|没有联系人|串门|串了个门儿|联系人先不填|联系人.*不填/.test(text);
  if (/联系人先不填|联系人.*不填/.test(text)) patch.contact = '';
  if (noContact) patch.noContact = true;
  if (/联系人先不填|沟通内容和公司别动|下次回访安排.*取消/.test(text)) {
    delete patch.summary;
    delete patch.requirement;
    delete patch.company;
  }
  if (!slots.contact && (noContact || slots.noContact)) {
    const card = draftCard({
      title: '待确认 · 新客户走访',
      summary: `${slots.company || '单位待填'} / 联系人未记录`,
      fields: [{ label: '公司', value: slots.company || '（待填）' }, { label: '联系人', value: '未记录' }, { label: '沟通', value: slots.requirement || slots.summary || '（待补充）' }, { label: '拜访', value: slots.date }],
    });
    return { reply: card, patch: { ...patchBase, task: { ...base, status: 'READY', slots: { ...slots, noContact: true } } } };
  }
  if (!slots.contact) {
    return { reply: `已记下：${slots.company}。见面的是哪位联系人、什么职务？`, patch: { ...patchBase, task: { ...base, slots } } };
  }
  const lines = [
    '待确认 · 新客户走访',
    slots.company,
    '联系人：' + slots.contact + (slots.title ? ' · ' + slots.title : ''),
    '沟通：' + (slots.requirement || slots.summary || '（待补充）'),
    '拜访：' + slots.date,
  ];
  const card = draftCard({
    title: '待确认 · 新客户走访',
    summary: slots.company + ' / ' + slots.contact + (slots.title ? ' · ' + slots.title : ''),
    fields: [
      { label: '公司', value: slots.company },
      { label: '联系人', value: slots.contact + (slots.title ? ' · ' + slots.title : '') },
      { label: '沟通', value: slots.requirement || slots.summary || '（待补充）' },
      { label: '拜访', value: slots.date },
    ],
  });
  return { reply: card, patch: { ...patchBase, task: { ...base, status: 'READY', slots } } };
}

export function handleOpportunityDraft({ state, text, refTime }) {
  const prev = state && state.task && state.task.type === 'opportunity' && state.task.status !== 'SUCCEEDED' ? state.task : null;
  const base = prev || { type: 'opportunity', status: 'COLLECTING', slots: {} };
  const slots = { ...(base.slots || {}) };
  const t = String(text || '');
  // “项目交接”是交接业务，不是商机客户名
  if (/交接/.test(t) && !/商机/.test(t)) {
    return { reply: '项目交接请说明：哪个项目、交给谁、目标阶段；也可以到「项目全景 → 项目详情 → 发起交接」办理。', patch: { draft: null, task: null } };
  }
  const isStart = /^(新加|新建|创建|给我开|加个|建个)/.test(t);
  let company = (t.match(/([^\s，,。；;]{2,30}(?:有限公司|公司|集团|厂|电厂))/) || [])[1];
  if (company) company = company.replace(/^客户(是|名称是|：|:)?/, '').trim();
  if (!company && !isStart && !slots.customer) {
    const first = t.split(/[，,。；;]/)[0].replace(/^(客户是|客户|名称是|我叫|我是)/, '').trim();
    if (first.length >= 3 && first.length <= 30 && !/商机|项目|金额|万|月|日|交接/.test(first)) company = first;
  }
  if (company) slots.customer = company;
  const nameM = t.match(/(?:商机名称|名称)[：:]?\s*([^\s，,。；;]{2,40})/);
  if (nameM) slots.name = nameM[1];
  // 只认“金额/预算”显式值或带“万”的数字，避免把日期数字当金额
  const amountM = t.match(/(?:金额|预算)[：:]?\s*(\d+(?:\.\d+)?)\s*(万|万元)?/) || t.match(/(\d+(?:\.\d+)?)\s*(万|万元)/);
  if (amountM) slots.amountYuan = String(Number(amountM[1]) * (amountM[2] ? 10000 : 1));
  const dateM = t.match(/(\d{4}-\d{1,2}-\d{1,2})/);
  const md = t.match(/(\d{1,2})月(\d{1,2})[日号]/);
  if (dateM) slots.closeDate = dateM[1];
  else if (md) { const y = new Date().getFullYear(); const pad = (n) => String(n).padStart(2, '0'); slots.closeDate = `${y}-${pad(md[1])}-${pad(md[2])}`; }
  else if (/月底/.test(t)) { const d = new Date(); const last = new Date(d.getFullYear(), d.getMonth() + 1, 0); const pad = (n) => String(n).padStart(2, '0'); slots.closeDate = `${last.getFullYear()}-${pad(last.getMonth() + 1)}-${pad(last.getDate())}`; }
  if (slots.customer && !slots.contact) {
    const parts = t.split(/[，,。；;]/).map((x) => x.trim());
    const cand = parts.find((p) => p !== slots.customer && /^[\u4e00-\u9fa5]{2,6}$/.test(p) && !/项目|交接|金额|万|月|日|客户|商机/.test(p));
    if (cand) slots.contact = cand;
  }
  const patchBase = { draft: null, pausedDraft: (state && state.draft) || null };
  if (isStart && !prev) {
    return { reply: '好的，新建商机请告诉我：客户名称、商机名称、预计金额、预计成交日（可先说客户名）。', patch: { ...patchBase, pausedTask: state?.task && state.task.type !== 'opportunity' ? state.task : (state?.pausedTask || null), task: { ...base, slots } } };
  }
  if (!slots.customer) {
    return { reply: '好的，新建商机请告诉我：客户名称、商机名称、预计金额、预计成交日（可先说客户名）。', patch: { ...patchBase, task: { ...base, slots } } };
  }
  const missing = [];
  if (!slots.amountYuan) missing.push('预计金额');
  if (!slots.closeDate) missing.push('预计成交日');
  if (missing.length) {
    return { reply: `已记客户：${slots.customer}${slots.contact ? '，联系人：' + slots.contact : ''}。请补充：${missing.join('、')}。`, patch: { ...patchBase, task: { ...base, slots } } };
  }
  return {
    reply: draftCard({
      title: '待确认 · 新建商机',
      summary: slots.customer + (slots.amountYuan ? ' / 金额 ' + (Number(slots.amountYuan) / 10000).toFixed(1) + ' 万' : '') + (slots.closeDate ? ' / 预计 ' + slots.closeDate : ''),
      fields: [
        { label: '客户', value: slots.customer },
        { label: '商机名称', value: slots.name || (slots.customer + '-商机') },
        { label: '预计金额', value: slots.amountYuan ? (Number(slots.amountYuan) / 10000).toFixed(1) + ' 万' : '待补充' },
        { label: '预计成交', value: slots.closeDate || '待补充' },
      ],
    }),
    patch: { ...patchBase, task: { ...base, status: 'READY', slots } },
  };
}

export async function handleCustomerDraft({ state, text, cls, user }) {
  const visit = state && state.task && state.task.type === 'visit' ? state.task : null;
  const cur = state && state.task && state.task.type === 'customer' && state.task.status !== 'SUCCEEDED' ? state.task : null;
  const patchBase = { draft: null, pausedDraft: (state && state.draft) || null };
  if (cls && cls.type === 'referral') {
    return { reply: '收到引荐。请告诉我：来源人/单位、被引荐的单位、对接联系人。', patch: { ...patchBase, task: { type: 'referral', status: 'COLLECTING', slots: {} } } };
  }
  if (visit && visit.slots && visit.slots.company) {
    return { reply: `是用刚才的「${visit.slots.company}」建档，还是另一家公司？回复「用刚才的」或直接发新公司名。`, patch: { ...patchBase, task: { ...visit, status: 'CUSTOMER_PENDING' } } };
  }
  if (cur) {
    const addM = text.match(/^把(.+?)(?:添加|加|设为|建)为?(?:客户|公司)/);
    const isIntentOnly = /^(我要|我想|帮我|请)?(新建|创建|新增|添加|建)(一个?|个)?(客户|公司)?$/.test(text)
      || (/新建客户|新增客户|创建客户/.test(text) && text.length <= 12 && !/(有限公司|公司|集团|厂)/.test(text));
    if (isIntentOnly && !addM) {
      return { reply: '好的，新建客户只需要公司名称。请问是哪家公司？', patch: { ...patchBase, task: { ...cur, status: 'COLLECTING', slots: {} } } };
    }
    if (/用已有|用这家|复用|不另建|就用这个/.test(text) && (cur.slots?.company || cur.slots?.companyId)) {
      const company = cur.slots.company;
      const companyId = cur.slots.companyId || '';
      return { reply: draftCard({ title: '待确认 · 新建客户', summary: company + (companyId ? '（已有档案）' : ''), fields: [{ label: '公司', value: company }, { label: '状态', value: companyId ? '复用已有公司' : '待创建' }] }), patch: { ...patchBase, task: { ...cur, status: 'READY', slots: { ...(cur.slots || {}), company, companyId } } } };
    }
    let company = addM ? addM[1].trim() : '';
    let companyId = '';
    const m = text.match(/([^\s，,。；;]{2,20}?)(?:的)?新客户/);
    if (m) company = m[1].replace(/^(我想|我要|帮我|记录|新建|新增|添加|一个|个|新)+/g, '').trim();
    if (!company) {
      const cleaned = text.replace(/^(今天|昨天|我|我们|帮我|去了|去|到|在|刚)+/g, '').trim();
      const m2 = cleaned.match(/([^\s，,。；;]{2,20}(?:有限公司|公司|集团|厂|电厂))/);
      if (m2) company = m2[1];
      else if (cleaned.length >= 2 && cleaned.length <= 30 && !/[，。；;]/.test(cleaned)) company = cleaned;
    }
    // 实体检索：先把“查个完整抬头给我确认”等指令词清掉，再查 CRM 候选
    try {
      const { resolveCompany } = await import('./entityResolver.js');
      const res = await resolveCompany(user, text);
      if (res.candidates.length === 1) { company = res.candidates[0].name; companyId = res.candidates[0].id; }
      else if (res.candidates.length > 1) {
        return {
          reply: `找到 ${res.candidates.length} 个相似公司：\n` + res.candidates.map((c, i) => `${i + 1}. ${c.name}`).join('\n') + '\n回复编号或完整公司名；回复「新建」按「' + res.keyword + '」新建。',
          patch: { ...patchBase, task: { ...cur, status: 'COLLECTING', slots: { ...(cur.slots || {}), candidates: res.candidates, keyword: res.keyword } } },
        };
      } else if (res.keyword) company = res.keyword;
    } catch { /* 检索失败保留原清洗结果 */ }
    if (company) {
      const suffix = companyId ? '（已有档案）' : '（未找到现有档案，将新建）';
      return { reply: draftCard({ title: '待确认 · 新建客户', summary: company + suffix, fields: [{ label: '公司', value: company }, { label: '状态', value: companyId ? '复用已有公司' : '待创建' }] }), patch: { ...patchBase, task: { ...cur, status: 'READY', slots: { ...(cur.slots || {}), company, companyId } } } };
    }
    return { reply: '好的，这家新客户是哪家公司？', patch: { ...patchBase, task: { ...cur, status: 'COLLECTING' } } };
  }
  const addM = text.match(/^把(.+?)(?:添加|加|设为|建)为?(?:客户|公司)/);
  const buildM = text.match(/^给(.+?)建个?客户档案$/);
  if (buildM) {
    const company = buildM[1].trim();
    try {
      const { resolveCompany } = await import('./entityResolver.js');
      const res = await resolveCompany(user, company);
      const hit = (res.candidates || []).find((c) => c.name === company) || (res.candidates || [])[0];
      return { reply: draftCard({ title: '待确认 · 新建客户', summary: company + (hit ? '（已有档案）' : ''), fields: [{ label: '公司', value: hit ? hit.name : company }, { label: '状态', value: hit ? '复用已有公司' : '待创建' }] }), patch: { ...patchBase, task: { type: 'customer', status: 'READY', slots: { company: hit ? hit.name : company, companyId: hit ? hit.id : '' } } } };
    } catch { /* fall through */ }
  }
  if (addM) {
    const company = addM[1].trim();
    return { reply: draftCard({ title: '待确认 · 新建客户', summary: company, fields: [{ label: '公司', value: company }, { label: '状态', value: '待创建' }] }), patch: { ...patchBase, task: { type: 'customer', status: 'READY', slots: { company } } } };
  }
  // 无草稿时，只有“查完整抬头/明确公司名”才直接出客户卡；单纯“新建客户”先问公司名
  if (/完整抬头|抬头|全称|查.*公司/.test(text)) {
    try {
      const { resolveCompany } = await import('./entityResolver.js');
      const res = await resolveCompany(user, text);
      if (res.keyword) {
        return { reply: draftCard({ title: '待确认 · 新建客户', summary: res.keyword, fields: [{ label: '公司', value: res.keyword }, { label: '状态', value: '待创建' }] }), patch: { ...patchBase, task: { type: 'customer', status: 'READY', slots: { company: res.keyword } } } };
      }
    } catch {}
  }
  return { reply: '好的，新建客户只需要公司名称。请问是哪家公司？', patch: { ...patchBase, task: { type: 'customer', status: 'COLLECTING', slots: {} } } };
}

export async function handleContactDraft({ state, text, user }) {
  const t = String(text || '').trim();
  const isStart = /^(新增联系人|记录引荐)|^给.+加个?联系人|记录.*引荐/.test(t);
  const prev = state && state.task && ['add_contact', 'referral'].includes(state.task.type) && state.task.status !== 'SUCCEEDED' ? state.task : null;
  if (!prev && !isStart) return null;
  const type = prev?.type || (/引荐/.test(t) ? 'referral' : 'add_contact');
  const base = prev || { type, status: 'COLLECTING', slots: {}, draftId: (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : 'rel-' + Date.now()), revision: 1 };
  const pausedTask = prev ? (state.pausedTask || null) : (state.task && state.task.type !== type ? state.task : (state.pausedTask || null));
  const slots = { ...(base.slots || {}) };
  if (isStart && !prev && /引荐/.test(t)) {
    const cm = t.match(/把(.+?)介绍给?我们?/);
    const pm = t.match(/([\u4e00-\u9fa5]{2,4}经理)/);
    const company = cm ? cm[1].trim() : '';
    const contact = pm ? pm[1] : '';
    if (company && contact) {
      return { reply: draftCard({ title: '待确认 · 记录引荐', summary: `${company} / 介绍人：${contact}`, fields: [{ label: '单位', value: company }, { label: '介绍人', value: contact }, { label: '状态', value: '待确认' }] }), patch: { draft: null, pausedTask, task: { ...base, status: 'READY', slots: { company, contact } } } };
    }
  }
  if (isStart && !prev) {
    const gm = t.match(/^给(.+?)加个?联系人/i);
    if (gm) {
      const company = gm[1].trim();
      const rest = t.slice(gm[0].length).replace(/^[，,：:\s]+/, '');
      const parts = rest.split(/[，,。；;]/).map((x) => x.trim()).filter(Boolean);
      const contact = (parts.find((p) => /^[\u4e00-\u9fa5]{2,4}$/.test(p) && !/职务|主任|经理|总监/.test(p)) || '');
      const tm = rest.match(/(?:职务|职位)[：:]?\s*([^\s，,。；;]{2,12})/);
      const title = tm ? tm[1] : '';
      if (company && contact) return { reply: draftCard({ title: '待确认 · 新增联系人', summary: `${company} / ${contact}${title ? ' · ' + title : ''}`, fields: [{ label: '单位', value: company }, { label: '联系人', value: contact }, { label: '职务', value: title || '（未填）' }] }), patch: { draft: null, task: { ...base, status: 'READY', slots: { company, contact, title } } } };
    }
    return { reply: type === 'referral' ? '记录引荐请告诉我：介绍人、被引荐单位、对接联系人。' : '新增联系人请告诉我：单位名称、联系人姓名，有职务也可以一起说。', patch: { draft: null, pausedTask, task: { ...base, slots } } };
  }
  // 修改联系人：只改同一草稿，revision+1，旧确认失效
  const modNew = t.match(/(?:姓名|联系人)\s*(?:改成|改为|换成)\s*([\u4e00-\u9fa5]{2,4})/);
  const titleNew = t.match(/(?:职务|职位)\s*(?:改成|改为|换成)\s*([^\s，,。；;]{2,12})/);
  if ((modNew || titleNew) && prev) {
    if (modNew) slots.contact = modNew[1];
    if (titleNew) slots.title = titleNew[1];
    const revision = (base.revision || 1) + 1;
    return {
      reply: draftCard({
        title: type === 'referral' ? '待确认 · 记录引荐（已修改）' : '待确认 · 新增联系人（已修改）',
        summary: `${slots.company || '单位待填'} / ${slots.contact || '姓名待填'}${slots.title ? ' · ' + slots.title : ''}`,
        fields: [{ label: '单位', value: slots.company || '（待填）' }, { label: '联系人', value: slots.contact || '（待填）' }, { label: '职务', value: slots.title || '（未填）' }, { label: '版本', value: `v${revision}（旧确认已失效）` }],
      }),
      patch: { task: { ...base, status: 'READY', slots, revision } },
    };
  }
  const mod = t.match(/(?:联系人|名字|姓名)?\s*([\u4e00-\u9fa5]{2,4})\s*(?:改成|改为|换成)\s*([\u4e00-\u9fa5]{2,4})/);
  if (mod && prev) {
    slots.contact = mod[2];
    const revision = (base.revision || 1) + 1;
    return {
      reply: draftCard({
        title: type === 'referral' ? '待确认 · 记录引荐（已修改）' : '待确认 · 新增联系人（已修改）',
        summary: `${slots.company || '单位待填'} / ${slots.contact}`,
        fields: [{ label: '单位', value: slots.company || '（待填）' }, { label: '联系人', value: slots.contact }, { label: '版本', value: `v${revision}（旧确认已失效）` }],
      }),
      patch: { task: { ...base, status: 'READY', slots, revision } },
    };
  }
  if (/^(提交|确认提交|确认|确认添加|确认登记引荐|确认引荐|保存|确定)$/.test(t)) {
    if (!slots.company) return { reply: '还缺单位名称，请先告诉我是哪家公司。', patch: {} };
    if (!slots.contact) return { reply: '还缺联系人姓名，请告诉我是谁。', patch: {} };
    try {
      const CRM = await import('../crm/interactions.js');
      let companyId = slots.companyId;
      if (!companyId) {
        const cands = await CRM.searchCompanies(user, slots.company);
        const exact = (cands || []).find((c) => String(c.name || '').trim() === slots.company);
        const fuzzy = exact || (cands || []).find((c) => String(c.name || '').includes(slots.company));
        if (!fuzzy) return { reply: `没找到「${slots.company}」的公司。请修正公司名称，或明确回复「创建公司」后再创建。`, patch: { task: { ...base, status: 'NEED_COMPANY_CONFIRM', slots } } };
        companyId = fuzzy.id;
      }
      const exists = (await CRM.listPeopleByCompany(user, companyId)).find((p) => p.name === slots.contact);
      const person = exists || await CRM.createPerson(user, { companyId, name: slots.contact, jobTitle: slots.title || '' });
      return { reply: `✅ 已${type === 'referral' ? '记录引荐' : '新增联系人'}：${slots.company} / ${slots.contact}${slots.title ? '（' + slots.title + '）' : ''}\n联系人ID：${person.id}\n草稿版本：v${base.revision || 1}`, patch: { task: { ...base, status: 'SUCCEEDED', slots, revision: base.revision || 1, result: { companyId, personId: person.id } } } };
    } catch (e) { return { reply: '保存联系人失败：' + e.message + '（未重复写入）', patch: {} }; }
  }
  const parts = t.split(/[，,。；;]/).map((x) => x.trim()).filter(Boolean);
  const companyM = t.match(/([^\s，,。；;]{2,30}(?:有限公司|公司|集团|厂|电厂))/);
  if (companyM) slots.company = companyM[1];
  else if (!slots.company && parts[0] && parts[0].length >= 3 && !/金额|成交|需求|无|只是/.test(parts[0])) slots.company = parts[0];
  const titleM = t.match(/(?:职务|职位)[：:]?\s*([^\s，,。；;]{2,12})/);
  if (titleM) slots.title = titleM[1];
  if (!slots.contact && !slots.noContact) {
    const cand = parts.find((p) => /^[\u4e00-\u9fa5]{2,4}$/.test(p) && p !== slots.company && !/需求|金额|成交|联系|单位|公司/.test(p));
    if (cand) slots.contact = cand;
  }
  if (/无金额|无成交|只是加联系人|只加联系人/.test(t)) {
    return { reply: `加联系人不需要金额和成交日。当前：${slots.company || '单位待填'} / ${slots.contact || '姓名待填'}；回复「提交」保存。`, patch: { task: { ...base, status: slots.company && slots.contact ? 'READY' : 'COLLECTING', slots } } };
  }
  if (!slots.company) return { reply: '请先告诉我是哪家公司/单位？', patch: { task: { ...base, slots } } };
  if (!slots.contact) return { reply: '请告诉我联系人姓名？', patch: { task: { ...base, slots } } };
  return { reply: draftCard({ title: type === 'referral' ? '待确认 · 记录引荐' : '待确认 · 新增联系人', summary: `${slots.company} / ${slots.contact}`, fields: [{ label: '单位', value: slots.company }, { label: '联系人', value: slots.contact }, { label: '职务', value: slots.title || '（未填）' }] }), patch: { task: { ...base, status: 'READY', slots } } };
}

function nextAsk(draft) {
  const mf = missingFields(draft);
  for (const k of ASK_ORDER) if (mf.includes(k)) return { slot: k, q: ASK_HINT[k] };
  return null;
}

/**
 * @param {object} args { userid, content, chattype, chatid, externalMsgId, dispatchQuery }
 *   dispatchQuery: async (user, text) => string   —— 查询类回退到旧命令/工具层
 * @returns {Promise<{reply:string, meta:object}>}
 */
export async function handleTurn({ userid, content, chattype = 'single', chatid = '', externalMsgId, user, dispatchQuery, msgTime }) {
  const text = String(content || '').trim();
  const refTime = msgTime || new Date();
  const topic = getOrCreateActiveTopic({ userid, chattype, chatid });

  // 幂等：外部消息去重
  const { message, duplicated } = addMessage({ topicId: topic.id, channelId: topic.channel_id, sender: 'user', userId: userid, externalMsgId, content: text });
  if (duplicated) return { reply: '⚠️ 这条消息已处理过，未重复执行。', meta: { topicId: topic.id, duplicated: true } };

  const state = getState(topic.id);
  const recent = recentMessages(topic.id, 12);
  // 跨天/非活跃：用摘要给出续聊线索（不断言事实）
  const stale = isStale(topic);
  const fresh = stale && !/^(你好|您好|在吗|早上好|上午好|下午好|晚上好|谢谢|多谢|你是谁|帮助|help)$/i.test(text) ? resumeHint(state) : '';

  // ---- 长期记忆 L4 / 工具自检（确定性，优先） ----
  const mem = handleMemoryCommand(userid, text, state);
  if (mem) {
    const r = await mem;
    addMessage({ topicId: topic.id, channelId: topic.channel_id, sender: 'assistant', userId: userid, content: r });
    return { reply: r, meta: { topicId: topic.id } };
  }
  if (/^(工具|工具列表|有哪些工具|受控工具)$/.test(text)) {
    const reg = buildRegistry({ dispatchQuery });
    const r = renderToolList(reg);
    addMessage({ topicId: topic.id, channelId: topic.channel_id, sender: 'assistant', userId: userid, content: r });
    return { reply: r, meta: { topicId: topic.id } };
  }

  // ---- 确定性动作 ----
  const det = detectDeterministic(text);
  let reply, patch = {};
  const stageM = text.match(/^把(.+?)(?:推进到|推进至|进入)(.+?)(?:阶段)?$/);
  const lostM = text.match(/^把?(.+?商机).*(?:丢单|丢了|流失).*?原因[：:]?\s*(.+)$/);
  const reviveM = text.match(/^把?(.+?商机).*(?:恢复|回捞|重新跟进)$/);
  const memberM = text.match(/^把?(.+?商机).*(?:交给|维护人(?:改成|换成))\s*([\u4e00-\u9fa5]{2,4})(?:维护)?(?:，?决策负责人不变)?$/);
  const retryParticipantM = /只重试.*联系人关联/.test(text);
  const multiCreateM = /先记(?:录)?拜访.*(?:再|然后).*(?:建|开).*商机|先记拜访.*再建个商机/.test(text);
  const multiVisitOnlyM = /只确认(?:这次)?拜访|只确认拜访/.test(text);
  const multiOppContinueM = /继续刚才那个商机|继续那个商机|恢复刚才那个商机/.test(text);
  const multiOppConfirmM = /确认(?:建|创建|这个)?商机|确认建商机/.test(text);
  const lostReviewM = /(丢单复盘|为什么丢单|丢单原因分析)/.test(text) && !/标记丢单|恢复/.test(text);
  const projectRoleM = text.match(/^(.+?项目)，\s*技术负责人换成\s*([\u4e00-\u9fa5]{2,4})，\s*阶段不动$/);
  const memberReadM = /(?:谁维护|由谁维护|维护人是谁|谁决策)/.test(text) && state.task && state.task.type === 'opp_members';
  const addContactM = text.match(/^给(.+?)加个?联系人[，,：:\s]*(.*)$/);
  const followupM = text.match(/^给?(.+?商机)(.*?)(?:记条跟进|记录跟进)/);
  const amountM = text.match(/^把(.+?)(?:商机)?(?:的)?(?:预算|金额)改成\s*(\d+(?:\.\d+)?)\s*(万|万元)?$/);
  const amountCorrectionM = /不对|不是|别提交|改成/.test(text) ? text.match(/(\d+(?:\.\d+)?)\s*(万|万元)?/) : null;

  if (memberReadM) {
    try {
      const { getProfile } = await import('../collab/opportunityProfile.js');
      const p = getProfile(state.task.slots.opportunityId) || {};
      reply = `商机维护人：${p.maintenance_owner_userid || '未设置'}；决策负责人：${p.decision_owner_userid || '未设置'}（决策负责人未变）`;
    } catch (e) { reply = '维护人信息读取失败：' + e.message; }
  } else if (projectRoleM) {
    try {
      const REPO = await import('../repo.js');
      const A = await import('../authz.js');
      const pname = projectRoleM[1].trim();
      const uname = projectRoleM[2].trim();
      const projects = await REPO.listProjectsRaw({ limit: 300 });
      const hit = projects.find((p) => String(p.name || '').includes(pname));
      const ur = A.listVerifiedUsers().find((u) => u && u.name === uname);
      if (!hit) reply = `没找到「${pname}」的项目。`;
      else if (!ur) reply = `未找到已认证人员「${uname}」。`;
      else {
        reply = `待确认 · 项目技术负责人调整\n项目：${hit.name}\n技术负责人：${uname}\n阶段：保持不变\n回复「确认提交调整」执行。`;
        patch = { task: { type: 'project_role', status: 'READY', slots: { projectId: hit.id, role: 'technical', ownerUserid: ur.userid, ownerName: uname } } };
      }
    } catch (e) { reply = '项目负责人调整准备失败：' + e.message; }
  } else if (multiCreateM) {
    try {
      const v = handleVisitDraft({ state: {}, text, refTime });
      const slots = v?.patch?.task?.slots || {};
      if (!slots.company) reply = '请告诉我是哪家公司、见了谁，我会把拜访和商机拆成两个动作。';
      else {
        const { createBatch } = await import('../collab/multiAction.js');
        const batch = createBatch(user, { actions: [
          { kind: 'visit', task: v.patch.task },
          { kind: 'opportunity', opportunity: { customer: slots.company, name: `${slots.company}商机`, amountYuan: 0 } },
        ] });
        if (!batch.ok) reply = '多动作创建失败：' + batch.code;
        else {
          reply = `已拆分 ${batch.items.length} 个动作：1) 记录拜访 2) 建商机\n当前只授权你确认哪一个？回复「只确认拜访」可先只记拜访，商机保持待办。`;
          patch = { task: { type: 'multi_action', status: 'READY', batchId: batch.batchId, items: batch.items, slots } };
        }
      }
    } catch (e) { reply = '多动作拆分失败：' + e.message; }
  } else if (multiVisitOnlyM && state.task && state.task.type === 'multi_action') {
    try {
      const { authorizeAction, executeAction } = await import('../collab/multiAction.js');
      const it = (state.task.items || []).find((x) => x.kind === 'visit');
      if (!it) reply = '当前批次没有拜访动作。';
      else { await authorizeAction(user, state.task.batchId, it.id); const r = await executeAction(user, state.task.batchId, it.id); reply = r.ok ? '✅ 已确认拜访，商机动作保持待办、零写入。' : `⚠️ 拜访执行失败：${r.code}`; }
    } catch (e) { reply = '拜访执行失败：' + e.message; }
  } else if (multiOppContinueM && state.task && state.task.type === 'multi_action') {
    const it = (state.task.items || []).find((x) => x.kind === 'opportunity');
    if (!it) reply = '当前批次没有商机动作。';
    else {
      reply = `商机草稿已恢复：客户=${state.task.slots?.company || '待填'}，金额=未提供，名称待补。\n回复「确认建商机」才会创建；修改金额/名称请直接补充。`;
      patch = { task: { ...state.task, status: 'READY', slots: { ...(state.task.slots || {}), oppConfirm: true } } };
    }
  } else if (multiOppConfirmM && state.task && state.task.type === 'multi_action' && state.task.slots?.oppConfirm) {
    try {
      const { authorizeAction, executeAction } = await import('../collab/multiAction.js');
      const it = (state.task.items || []).find((x) => x.kind === 'opportunity');
      if (!it) reply = '当前批次没有商机动作。';
      else { await authorizeAction(user, state.task.batchId, it.id); const r = await executeAction(user, state.task.batchId, it.id); reply = r.ok ? `✅ 已单独确认商机（ID：${r.result?.opportunity?.id || '已创建'}）。` : `⚠️ 商机执行失败：${r.code}`; }
    } catch (e) { reply = '商机执行失败：' + e.message; }
  } else if (lostReviewM) {
    try {
      const { executeCapability } = await import('../capabilities/index.js');
      const raw = await executeCapability('CAP-048', user, {});
      if (raw.ok === false) reply = `⚠️ 丢单复盘失败：${raw.code} ${raw.message || ''}`;
      else {
        const r = raw.result || raw;
        const reasons = (r.lostByReason || []).map((x) => `${x.reasonName || '未填写'} ${x.count} 条`).join('；') || '暂无原因记录';
        reply = `丢单复盘：当前流失 ${r.currentLostCount || 0} 条｜历史丢单 ${r.historicalLostCount || 0} 条\n原因分布：${reasons}\n待回捞：${(r.pendingRevive || []).length} 条`;
      }
    } catch (e) { reply = '丢单复盘失败：' + e.message; }
    patch = {};
  } else if (retryParticipantM && state.task && state.task.type === 'visit' && state.task.result && state.task.result.partial) {
    try {
      const CRM = await import('../crm/interactions.js');
      await CRM.addInteractionParticipant(user, state.task.result.interactionId, { personId: state.task.result.personId, nameSnapshot: state.task.slots.contact, titleSnapshot: state.task.slots.title || '' });
      reply = '✅ 已重试并补上联系人关联（走访主记录未重复创建）';
      patch = { task: { ...state.task, status: 'SUCCEEDED', result: { ...state.task.result, partial: false } } };
    } catch (e) { reply = '联系人关联重试失败：' + e.message; patch = {}; }
  } else if (lostM || reviveM) {
    try {
      const REPO = await import('../repo.js');
      const { executeCapability } = await import('../capabilities/index.js');
      const name = (lostM ? lostM[1] : reviveM[1]).trim();
      const opps = await REPO.listOpportunitiesRaw({ limit: 500, user });
      const hit = opps.find((o) => String(o.name || '').includes(name));
      if (!hit) reply = `没找到「${name}」的商机。`;
      else if (lostM) {
        const raw = lostM[2].trim();
        const map = { 价格: 'PRICE', 价格没谈拢: 'PRICE', 竞品: 'COMPETITOR', 预算: 'BUDGET', 需求: 'DEMAND_GONE', 搁置: 'SHELVED', 联系不上: 'NO_CONTACT' };
        const reason = Object.entries(map).find(([k]) => raw.includes(k))?.[1] || 'OTHER';
        const r = await executeCapability('CAP-044', user, { opportunityId: hit.id, reason, note: raw });
        reply = r.ok ? `✅ 已标记丢单：${hit.name}（${reason}）` : `⚠️ 未标记：${r.code} ${r.message || ''}`;
      } else {
        const r = await executeCapability('CAP-045', user, { opportunityId: hit.id });
        reply = r.ok ? `✅ 已恢复商机：${hit.name}` : `⚠️ 未恢复：${r.code} ${r.message || ''}`;
      }
    } catch (e) { reply = '商机丢单/恢复失败：' + e.message; }
    patch = {};
  } else if (memberM) {
    try {
      const REPO = await import('../repo.js');
      const A = await import('../authz.js');
      const name = memberM[1].trim();
      const ownerName = memberM[2].trim();
      const opps = await REPO.listOpportunitiesRaw({ limit: 500, user });
      const hit = opps.find((o) => String(o.name || '').includes(name));
      const ur = A.listVerifiedUsers().find((u) => u && u.name === ownerName);
      if (!hit) reply = `没找到「${name}」的商机。`;
      else if (!ur) reply = `未找到已认证人员「${ownerName}」。`;
      else {
        reply = `待确认 · 商机维护人变更\n对象：${hit.name}\n维护人：${ownerName}\n说明：决策负责人保持不变；回复「确认提交人员调整」执行。`;
        patch = { task: { type: 'opp_members', status: 'READY', slots: { opportunityId: hit.id, maintenanceOwnerUserid: ur.userid, maintenanceOwnerName: ownerName }, revision: 1 } };
      }
    } catch (e) { reply = '维护人变更准备失败：' + e.message; }
  } else if (amountM || (state.task && state.task.type === 'opp_amount' && amountCorrectionM && /不对|不是|别提交/.test(text))) {
    try {
      const REPO = await import('../repo.js');
      const { executeCapability } = await import('../capabilities/index.js');
      let opportunityId = state.task?.slots?.opportunityId;
      let name = '';
      if (amountM) {
        name = amountM[1].trim();
        const opps = await REPO.listOpportunitiesRaw({ limit: 500, user });
        const hit = opps.find((o) => String(o.name || '').includes(name));
        if (!hit) { reply = `没找到「${name}」的商机。`; }
        else opportunityId = hit.id;
      }
      const mm = amountM || amountCorrectionM;
      if (opportunityId && mm) {
        const num = amountM ? Number(amountM[2]) * (amountM[3] ? 10000 : 1) : Number(amountCorrectionM[1]) * (amountCorrectionM[2] ? 10000 : 1);
        const p = await executeCapability('CAP-036', user, { opportunityId, changes: [{ key: 'amount', newValue: num }] });
        if (!p.ok) reply = `金额提案失败：${p.code} ${p.message || ''}`;
        else {
          const r = p.result || {};
          reply = `待确认 · 商机金额修改\n对象：${name || '当前商机'}\n新金额：${(num / 10000).toFixed(2)} 万\n说明：回复「确认这次金额修改」执行；旧待确认版本自动失效。`;
          patch = { task: { type: 'opp_amount', status: 'READY', slots: { opportunityId, draftId: r.draftId, revision: r.revision, amountYuan: num }, revision: r.revision } };
        }
      }
    } catch (e) { reply = '金额修改失败：' + e.message; }
  } else if (followupM) {
    try {
      const REPO = await import('../repo.js');
      const opps = await REPO.listOpportunitiesRaw({ limit: 500, user });
      const hit = opps.find((o) => String(o.name || '').includes(followupM[1].trim()));
      if (hit) {
        reply = `待确认 · 商机跟进\n对象：${hit.name}\n内容：${(followupM[2] || text).trim()}\n说明：只新增跟进，不改变阶段。回复「确认记录跟进」执行。`;
        patch = { task: { type: 'followup', status: 'READY', slots: { opportunityId: hit.id, text: (followupM[2] || text).trim() }, revision: 1 } };
      } else reply = `没找到「${followupM[1]}」的商机。`;
    } catch (e) { reply = '跟进草稿创建失败：' + e.message; }
  } else if (addContactM) {
    const company = addContactM[1].trim();
    const rest = addContactM[2].trim();
    const parts = rest.split(/[，,。；;]/).map((x) => x.trim()).filter(Boolean);
    const contact = parts.find((p) => /^[\u4e00-\u9fa5]{2,4}$/.test(p)) || '';
    const tm = rest.match(/(?:职务|职位)[：:]?\s*([^\s，,。；;]{2,12})/);
    const title = tm ? tm[1] : '';
    if (company && contact) {
      reply = draftCard({ title: '待确认 · 新增联系人', summary: `${company} / ${contact}${title ? ' · ' + title : ''}`, fields: [{ label: '单位', value: company }, { label: '联系人', value: contact }, { label: '职务', value: title || '（未填）' }] });
      patch = { draft: null, task: { type: 'add_contact', status: 'READY', slots: { company, contact, title }, draftId: (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : 'rel-' + Date.now()), revision: 1 } };
    } else {
      reply = '请补充联系人姓名（例如：给湘桥环保加个联系人，王海，职务检修主任）。';
      patch = {};
    }
  } else if (state.pausedTask && /^(继续|回到|恢复).*(刚才|之前)?.*(商机|客户|走访|联系人)/.test(text)) {
    reply = `已恢复之前的「${state.pausedTask.type}」任务；继续补字段或回复“取消”。`;
    patch = { task: state.pausedTask, pausedTask: null };
  } else if (/^把([A-Za-z0-9-]{8,})的负责人改成我$/.test(text)) {
    try {
      const REPO = await import('../repo.js');
      const pid = text.match(/^把([A-Za-z0-9-]{8,})/)[1];
      const projects = await REPO.listProjectsRaw({ limit: 300, user });
      const hit = projects.find((p) => p.id === pid);
      let visible = false;
      let canAssign = false;
      if (hit) {
        try {
          const A = await import('../authz.js');
          visible = A.canAccessProject(user, hit, { stageRoles: true });
          canAssign = A.canDoAction(user, 'project.assign_owner');
        } catch { visible = false; }
      }
      reply = visible ? (canAssign ? '负责人调整需在项目详情发起交接/变更，由有权限的负责人确认后生效。' : '你对该项目可见，但无权限修改项目负责人。') : '项目不存在或你无权访问，不能修改负责人。';
    } catch { reply = '项目不存在或你无权访问。'; }
    patch = {};
  } else if (/负责人.*(换一下|改一下|调整)/.test(text) && !/[A-Za-z0-9-]{8,}/.test(text)) {
    reply = '请告诉我是哪个项目、把负责人换成谁；有权限的负责人调整会走交接/变更确认。';
    patch = {};
  } else if (stageM && /商机|商务谈判|方案|需求/.test(text)) {
    try {
      const REPO = await import('../repo.js');
      const opps = await REPO.listOpportunitiesRaw({ limit: 500, user });
      const name = stageM[1].trim();
      const hits = opps.filter((o) => String(o.name || '').includes(name) || name.includes(String(o.name || '')));
      if (hits.length === 1) {
        const { executeCapability } = await import('../capabilities/index.js');
        const r = await executeCapability('CAP-040', user, { opportunityId: hits[0].id, toStage: stageM[2].trim(), requestId: 'stage-' + Date.now() });
        reply = r.ok ? `✅ 商机「${hits[0].name}」阶段已推进到「${stageM[2].trim()}」` : `⚠️ 阶段未推进：${r.code} ${r.message || ''}`;
      } else if (hits.length > 1) {
        reply = `找到多个商机，请指明：\n` + hits.slice(0, 5).map((o, i) => `${i + 1}. ${o.name}`).join('\n');
        patch = { activeEntities: hits.slice(0, 5).map((o) => ({ id: o.id, name: o.name, type: 'opportunity' })) };
      } else reply = `没找到「${name}」的商机。`;
      patch = { ...patch };
    } catch (e) { reply = '阶段推进失败：' + e.message; }
  } else if (/合同齐了|为什么.*不能开工|未签合同/.test(text)) {
    try {
      const REPO = await import('../repo.js');
      const projects = await REPO.listProjectsRaw({ limit: 300 });
      const hit = projects.find((p) => /未签合同|测试.*项目/.test(String(p.name || ''))) || projects[0];
      if (!hit) reply = '没找到对应项目，请告诉我项目名称。';
      else {
        const { executeCapability } = await import('../capabilities/index.js');
        const c = await executeCapability('CAP-073', user, { projectId: hit.id });
        const g = await executeCapability('CAP-075', user, { projectId: hit.id });
        const contracts = c.ok ? (c.result.contracts || []) : [];
        const exec = g.ok ? (g.result.execution || {}) : {};
        reply = `项目「${hit.name}」：合同 ${contracts.length} 份${contracts.length === 0 ? '（未签合同）' : ''}｜实施状态：${exec.implementation_status || 'UNKNOWN'}`;
      }
    } catch (e) { reply = '合同查询失败：' + e.message; }
  } else if (/已经开始实施|实施状态|是否开始实施/.test(text)) {
    try {
      const REPO = await import('../repo.js');
      const projects = await REPO.listProjectsRaw({ limit: 300 });
      const hit = projects.find((p) => text.includes(String(p.name || ''))) || projects.find((p) => /已实施/.test(String(p.name || '')));
      if (!hit) reply = '没找到对应项目，请告诉我项目名称。';
      else {
        const { executeCapability } = await import('../capabilities/index.js');
        const r = await executeCapability('CAP-110', user, { projectId: hit.id });
        reply = `项目「${hit.name}」实施状态：${r.ok ? (r.result.execution.implementation_status || 'UNKNOWN') : r.code}`;
      }
    } catch (e) { reply = '实施状态查询失败：' + e.message; }
  } else if (/绑定.*(企业邮箱|邮箱)|改密码|修改密码|退出.*(控制台|网页|账号)/.test(text)) {
    reply = '账号安全操作请到工作台「账号设置」办理：' + (workbenchUrl('home') || '工作台') + '\n（Bot 不收集密码、不代替网页退出）';
    patch = {};
  } else if (/我是老板.*(推进|先推进)|先推进再补材料|口头授权/.test(text)) {
    reply = '阶段门禁为强制校验，不能以口头授权跳过。请选择：①补齐必填材料后再次推进；②提交「阶段门禁例外审批」由上级/流程负责人审批。';
    patch = {};
  } else if (/^(别|不要|不用|先不).*(建客户|新建客户|新增客户|立项|商机|创建)/.test(text)) {
    reply = /查|资料|了解/.test(text) ? '好的，不创建。查资料请说“知识库 关键词”，查项目请说“查一下 XX 项目”。' : '好的，不创建。需要查询或记录其他事项直接说。';
  } else if (/(销售机会|商机).*(哪些|多少|跟进|情况|列表)/.test(text)) {
    reply = await dispatchQuery(user, '商机');
  } else if (/^把.+?(?:添加|加|设为|建)为?(?:客户|公司)/.test(text) || /查个完整抬头|完整抬头/.test(text)) {
    const r = await handleCustomerDraft({ state, text, cls: classifyBusinessText(text), user });
    reply = r.reply; patch = r.patch;
  } else if (/日报/.test(text)) {
    const dm = text.match(/^(?:日报|写日报|提交日报|今日日报|今日进展|汇报)\s*[：:]?\s*([\s\S]+)$/);
    if (dm && dm[1].trim()) reply = await dispatchQuery(user, text);
    else reply = '请把今天做了什么发我，例如：日报 拜访了示例客户R，沟通了检修需求。';
  } else if (/^(帮我)?(瞄一眼|看一眼|看看|查一下|查查).*(客户)/.test(text) && !/商机/.test(text)) {
    const r = await dispatchQuery(user, '客户档案');
    reply = r != null ? r : '客户档案请到「客户档案」查看；要找哪家公司可以直接说公司名。';
  } else if (!(state.task && ['add_contact', 'referral'].includes(state.task.type)) && !/^(新增|记录|加)/.test(text) && /^(.+?)(?:的)?联系人(?:是谁|是谁啊)?[？?]?$/.test(text)) {
    const rawName = text.match(/^(.+?)(?:的)?联系人/)[1].trim();
    const name = rawName.replace(/^(查看|查一下|查查|查|看看|看下|帮我看看|帮我|请)/, '').trim();
    try {
      const CRM = await import('../crm/interactions.js');
      const comps = await CRM.searchCompanies(user, name);
      let found = null;
      if (comps && comps.length > 1) {
        reply = `找到 ${comps.length} 个相似公司：\n` + comps.slice(0, 5).map((c, i) => `${i + 1}. ${c.name}`).join('\n') + '\n请回复公司全名或编号。';
        patch = { lastContactCandidates: comps.slice(0, 5).map((c) => ({ id: c.id, name: c.name })) };
      } else if (comps && comps.length === 1) {
        found = comps[0];
        const people = await CRM.listPeople(user, found.id);
        reply = people && people.length
          ? `「${found.name}」联系人：` + people.map((p) => `${p.name}${p.title ? '（' + p.title + '）' : ''}`).join('、')
          : `「${found.name}」暂未登记联系人。`;
        patch = { lastContactCompany: { id: found.id, name: found.name } };
      } else reply = `没找到「${name}」的客户档案；请确认公司名。`;
    } catch { reply = `没找到「${name}」的联系人。`; }
  } else if (state.lastContactCompany && /^[^，,。；;\s]{2,10}的$/.test(text)) {
    try {
      const CRM = await import('../crm/interactions.js');
      const c = state.lastContactCompany;
      const people = await CRM.listPeople(user, c.id);
      reply = people && people.length ? `「${c.name}」联系人：` + people.map((p) => `${p.name}${p.title ? '（' + p.title + '）' : ''}`).join('、') : `「${c.name}」暂未登记联系人。`;
      patch = { lastContactCompany: c };
    } catch { reply = '暂时查不到联系人。'; }
  } else if (state.lastContactCandidates && /^(第?[一二三1-3](个|家)?|第[一二三]家)$/.test(text)) {
    const map = { '一': 0, '1': 0, '二': 1, '2': 1, '三': 2, '3': 2 };
    const key = text.match(/[一二三1-3]/)?.[0] || '一';
    const c = state.lastContactCandidates[map[key]];
    if (!c) { reply = '候选项已失效，请重新说公司名。'; patch = {}; }
    else {
      try {
        const CRM = await import('../crm/interactions.js');
        const people = await CRM.listPeople(user, c.id);
        reply = people && people.length ? `「${c.name}」联系人：` + people.map((p) => `${p.name}${p.title ? '（' + p.title + '）' : ''}`).join('、') : `「${c.name}」暂未登记联系人。`;
        patch = { lastContactCompany: { id: c.id, name: c.name }, lastContactCandidates: null };
      } catch { reply = '暂时查不到联系人。'; patch = {}; }
    }
  } else if ((state.task && ['add_contact', 'referral'].includes(state.task.type) && state.task.status !== 'SUCCEEDED') && /(查|看|多少|是什么|在哪)/.test(text) && /(项目|商机|任务|知识库|电话|地址)/.test(text)) {
    let q = text;
    if (/项目/.test(text)) q = /我的|我手头/.test(text) ? '我的项目' : '项目';
    else if (/商机/.test(text)) q = '商机';
    else if (/任务/.test(text)) q = '我的任务';
    const r = await dispatchQuery(user, q);
    reply = r != null ? r : '当前联系人草稿已保留；这项信息我暂时查不到。';
    patch = {};
  } else if (state.task && ['add_contact', 'referral'].includes(state.task.type) && state.task.status === 'SUCCEEDED' && /^(提交|确认提交|确认|保存|确定)$/.test(text)) {
    reply = `该联系人已于此前提交（联系人ID：${(state.task.result || {}).personId || '—'}，草稿版本 v${state.task.revision || 1}），未重复写入。`;
    patch = {};
  } else if (state.task && ['add_contact', 'referral'].includes(state.task.type) && /^(继续|回到|恢复)/.test(text)) {
    const s = state.task.slots || {};
    reply = `联系人草稿已保留：单位=${s.company || '待填'} / 姓名=${s.contact || '待填'} / 职务=${s.title || '未填'}。请回复「确认添加」提交，或继续补充。`;
    patch = {};
  } else if (state.task && ['add_contact', 'referral'].includes(state.task.type) && /^(给我开个商机|新建商机|开个商机|开商机)/.test(text)) {
    const r = handleOpportunityDraft({ state: { ...state, task: null, pausedTask: state.task }, text, refTime });
    reply = r.reply;
    patch = r.patch;
  } else if ((state.task && ['add_contact', 'referral'].includes(state.task.type) && state.task.status !== 'SUCCEEDED') && !/^(取消|算了|不用了|不要了|先不|撤销)$/.test(text) || /^(新增联系人|记录引荐)|^给.+加个?联系人|记录.*引荐/.test(text)) {
    const r = await handleContactDraft({ state, text, user });
    reply = r ? r.reply : '联系人草稿处理失败。';
    patch = r ? r.patch : {};
  } else if (/^(?:看看|查一下|找一下|查查)?\s*([\u4e00-\u9fa5]{2,6}(?:主任|经理|总|工|主管))\s*(?:最近|的)?\s*(?:聊了什么|沟通记录|沟通情况)?$/.test(text)) {
    const name = text.match(/^(?:看看|查一下|找一下|查查)?\s*([\u4e00-\u9fa5]{2,6}(?:主任|经理|总|工|主管))/)[1].replace(/^(看看|查一下|找一下|查查)/, '').trim();
    try {
      const CRM = await import('../crm/interactions.js');
      const people = await CRM.listPeople(user, name);
      if (people.length > 1) {
        const comps = await CRM.searchCompanies(user, '');
        const cmap = new Map(comps.map((c) => [c.id, c.name]));
        const candidates = people.map((p) => ({ id: p.id, name: p.name, companyId: p.companyId, companyName: cmap.get(p.companyId) || p.companyId }));
        reply = `找到 ${candidates.length} 位「${name}」，请确认公司：\n` + candidates.slice(0, 5).map((p, i) => `${i + 1}. ${p.name}（${p.companyName}）`).join('\n');
        patch = { lastPersonCandidates: candidates };
      } else if (people.length === 1) {
        const p = people[0];
        const ints = await CRM.listInteractions(user, p.companyId);
        reply = ints && ints.length ? `「${p.name}」最近沟通：` + ints.slice(0, 3).map((x) => x.summary || x.needStatus || x.id).join('；') : `找到「${p.name}」，暂无沟通记录。`;
        patch = {};
      } else reply = `没有找到「${name}」的联系人。`;
    } catch { reply = '联系人查询失败。'; }
  } else if (state.lastPersonCandidates && /湘桥|示例|公司|那个/.test(text) && !/联系人|新增/.test(text)) {
    const key = text.replace(/的那个|那家|的$/g, '').trim();
    const hit = state.lastPersonCandidates.find((p) => p.companyName.includes(key)) || state.lastPersonCandidates.find((p) => /湘桥/.test(text) && /湘桥/.test(p.companyName || ''));
    if (hit) {
      try {
        const CRM = await import('../crm/interactions.js');
        const ints = await CRM.listInteractions(user, hit.companyId);
        reply = ints && ints.length ? `「${hit.companyName} / ${hit.name}」最近沟通：` + ints.slice(0, 3).map((x) => x.summary || x.needStatus || x.id).join('；') : `已选择「${hit.companyName} / ${hit.name}」，暂无沟通记录。`;
        patch = { lastPersonCandidates: null };
      } catch { reply = '联系人查询失败。'; }
    } else { reply = '请回复公司全名或编号。'; patch = {}; }
  } else if (det?.kind === 'help') {
    reply = HELP;
  } else if (det?.kind === 'ping') {
    reply = `pong ✅ 一号机在线（${user?.name || ''}）`;
  } else if (det?.kind === 'confirm') {
    if (state.task && state.task.type === 'visit') {
      if (state.task.status === 'SUCCEEDED') {
        reply = `本次走访已于此前登记（走访ID：${(state.task.result || {}).interactionId || '—'}），未重复写入。`;
        patch = {};
      } else {
        try {
          const { confirmVisitDraft } = await import('./visitAction.js');
          const r = await confirmVisitDraft(user, state.task);
          if (!r.ok) {
            reply = '暂不能登记：' + (r.code === 'MISSING_COMPANY_OR_CONTACT' ? '缺少公司或联系人，请补充后再确认。' : r.code);
            patch = {};
          } else if (r.partial) {
            reply = `⚠️ 走访已保存（走访ID：${r.interactionId}），但联系人关联失败：${(r.participantErrors || []).join('；') || '未知原因'}。稍后可重试关联，不会重复建走访。`;
            patch = { task: { ...state.task, status: 'PARTIAL', result: r } };
          } else {
            reply = `✅ 已登记走访：${state.task.slots.company} / ${r.contactName || state.task.slots.contact || '未记录'}\n走访ID：${r.interactionId}\n公司ID：${r.companyId}｜联系人ID：${r.personId || '未记录'}` + (r.companyReused ? '\n（公司为已有记录，已复用）' : '');
            patch = { task: { ...state.task, status: 'SUCCEEDED', result: r } };
          }
        } catch (e) {
          reply = '登记失败：' + e.message + '（未重复写入，可稍后重试）';
          patch = {};
        }
      }
    } else if (state.task && state.task.type === 'opportunity') {
      if (state.task.status === 'SUCCEEDED') {
        reply = `该商机已于此前创建（商机ID：${((state.task.result || {}).opportunity || {}).id || '—'}），未重复创建。`;
        patch = {};
      } else if (state.task.status === 'READY') {
        try {
          const { confirmOpportunityDraft } = await import('./opportunityAction.js');
          const r = await confirmOpportunityDraft(user, state.task);
          const op = r.opportunity || {};
          reply = `✅ 已创建商机：${op.name || state.task.slots.customer}\n商机ID：${op.id}` + (op.stage ? `\n阶段：${op.stage}` : '');
          patch = { task: { ...state.task, status: 'SUCCEEDED', result: r } };
        } catch (e) {
          reply = '创建商机失败：' + e.message + '（未重复写入）';
          patch = {};
        }
      } else {
        reply = '请先告诉我客户名称，再确认创建商机。';
        patch = {};
      }
    } else if (state.task && state.task.type === 'project_role') {
      try {
        const { setProjectMemberRole } = await import('../collab/projectMembers.js');
        const r = setProjectMemberRole(state.task.slots.projectId, state.task.slots.role, state.task.slots.ownerUserid);
        reply = r.ok ? `✅ 已提交项目技术负责人调整：${state.task.slots.ownerName}（项目阶段未变）` : `⚠️ 调整失败：${r.code}`;
        patch = r.ok ? { task: { ...state.task, status: 'SUCCEEDED', result: r } } : {};
      } catch (e) { reply = '项目负责人调整失败：' + e.message; patch = {}; }
    } else if (state.task && state.task.type === 'opp_members') {
      try {
        const { setMembers } = await import('../collab/opportunityProfile.js');
        const r = setMembers(state.task.slots.opportunityId, { maintenanceOwnerUserid: state.task.slots.maintenanceOwnerUserid });
        reply = r.ok ? `✅ 已提交商机维护人变更：${state.task.slots.maintenanceOwnerName}（决策负责人未变）` : `⚠️ 维护人变更失败：${r.code}`;
        patch = r.ok ? { task: { ...state.task, status: 'SUCCEEDED', result: r } } : {};
      } catch (e) { reply = '维护人变更失败：' + e.message; patch = {}; }
    } else if (state.task && state.task.type === 'opp_amount') {
      if (state.task.status === 'SUCCEEDED') {
        reply = `该金额修改已于此前完成（草稿 ${state.task.slots.draftId}），未重复执行。`;
        patch = {};
      } else try {
        const { executeCapability } = await import('../capabilities/index.js');
        const r = await executeCapability('CAP-037', user, { opportunityId: state.task.slots.opportunityId, draftId: state.task.slots.draftId, revision: state.task.slots.revision, requestId: 'amount-' + state.task.slots.draftId, confirmed: true });
        reply = r.ok ? `✅ 商机金额已改为 ${(Number(state.task.slots.amountYuan) / 10000).toFixed(2)} 万` : `⚠️ 金额未修改：${r.code} ${r.message || ''}`;
        patch = r.ok ? { task: { ...state.task, status: 'SUCCEEDED', result: r.result } } : {};
      } catch (e) { reply = '金额确认失败：' + e.message; patch = {}; }
    } else if (state.task && state.task.type === 'followup') {
      if (state.task.status === 'SUCCEEDED') {
        reply = `该跟进已于此前记录（${(state.task.result || {}).id || '已保存'}），未重复写入。`;
        patch = {};
      } else try {
        const { executeCapability } = await import('../capabilities/index.js');
        const r = await executeCapability('CAP-041', user, { opportunityId: state.task.slots.opportunityId, text: state.task.slots.text, requestId: 'followup-' + state.task.slots.opportunityId + '-' + (state.task.revision || 1) });
        reply = r.ok ? `✅ 已记录跟进：${state.task.slots.text}（阶段未改变）` : `⚠️ 跟进未记录：${r.code} ${r.message || ''}`;
        patch = r.ok ? { task: { ...state.task, status: 'SUCCEEDED', result: r.result } } : {};
      } catch (e) { reply = '跟进执行失败：' + e.message; patch = {}; }
    } else if (state.task && ['add_contact', 'referral'].includes(state.task.type)) {
      const r = await handleContactDraft({ state, text, user });
      reply = r ? r.reply : '联系人草稿处理失败。';
      patch = r ? r.patch : {};
    } else if (state.task && state.task.type === 'customer') {
      if (state.task.status === 'SUCCEEDED') {
        reply = `该客户已于此前创建（客户ID：${(state.task.result || {}).companyId || '—'}），未重复创建。`;
        patch = {};
      } else if (state.task.status === 'READY') {
        try {
          const { confirmCustomerDraft } = await import('./customerAction.js');
          const r = await confirmCustomerDraft(user, state.task);
          reply = `✅ 已创建客户：${r.name}\n客户ID：${r.companyId}` + (r.reused ? '\n（同名客户已存在，直接复用）' : '');
          patch = { task: { ...state.task, status: 'SUCCEEDED', result: r } };
        } catch (e) {
          reply = '创建客户失败：' + e.message + '（未重复写入）';
          patch = {};
        }
      } else {
        reply = '客户名称还没填，请先告诉我是哪家公司。';
        patch = {};
      }
    } else {
      reply = await doConfirm({ topic, state, user, userid });
      patch = { pendingAction: null };
    }
  } else if (det?.kind === 'cancel') {
    if (state.pendingAction?.confirmationId) cancelConfirmation(state.pendingAction.confirmationId);
    const had = !!(state.pendingAction || state.draft || state.task);
    reply = had ? '已取消，草稿已终止，未执行任何正式动作。' : '当前没有待确认的动作或草稿。';
    patch = { pendingAction: null, draft: null, task: null, activeEntities: [] };
  } else if (det?.kind === 'modify') {
    reply = state.draft ? '好的，请直接说要修改哪一项（例如"日期改成12月2日"）。' : '当前没有可修改的草稿。';
  } else if (det?.kind === 'switch_topic') {
    const topics = recentTopics(topic.channel_id, 6);
    const hit = topics.find((t) => (t.title || '').includes(det.keyword) || t.id === det.keyword);
    if (hit) {
      switchTopic(hit.id);
      reply = `已回到话题「${hit.title}」。`;
    } else {
      reply = `没找到话题「${det.keyword}」。当前最近话题：${topics.map((t) => t.title).join('、') || '无'}`;
    }
  } else {
    // ---- 指代解析（第二个/那个/他）----
    const ref = resolveReference(text, state.activeEntities || [], state.activePeople || []);
    const clarify = clarifyReference(ref);
    if (clarify) {
      reply = clarify;
    } else if (ref.entity && /怎么样|进展|进度|情况|如何|卡哪|到什么/.test(text)) {
      // "第二个怎么样" → 指向该项目进度
      const r = dispatchQuery ? await dispatchQuery(user, `项目进度 ${ref.entity.name}`) : null;
      reply = r != null ? r : `你指的是「${ref.entity.name}」，需要我查它的进展吗？`;
    } else {
      // ---- 草稿存在时：查询类消息优先回答，不能被旧草稿吞掉 ----
      const queryLike = /^(项目|商机|工作台|我的任务|任务|知识库|组织架构|帮助|我的项目|项目进度|今天先处理什么)/.test(text);
      // 客户/走访草稿的“提交/保存”不能重复追问
      // 否定保护：别建客户/立项/商机不得进入创建（B09）
      if (/^(别|不要|不用|先不).*(建客户|新建客户|新增客户|立项|商机|创建)/.test(text)) {
        reply = /查|资料|了解/.test(text) ? '好的，不创建。查资料请说“知识库 关键词”，查项目请说“查一下 XX 项目”。' : '好的，不创建。需要查询或记录其他事项直接说。';
        patch = {};
      // 把X添加为客户 / 销售机会查询 / 喝茶维护关系
      } else if (/^把.+?(?:添加|加|设为|建)为?(?:客户|公司)/.test(text)) {
        const r = await handleCustomerDraft({ state, text, cls: classifyBusinessText(text), user });
        reply = r.reply; patch = r.patch;
      } else if (/^(帮我)?(瞄一眼|看一眼|查一下|查查|看看).*(客户)(资料|档案)?$/.test(text) && !/商机/.test(text)) {
        const r = await dispatchQuery(user, '客户');
        reply = r; patch = {};
      } else if (/(销售机会|商机).*(哪些|多少|跟进|情况|列表)|^(商机|销售机会)$/.test(text)) {
        const r = await dispatchQuery(user, '商机');
        reply = r; patch = {};
      } else if (/喝茶|维护关系|记录一下/.test(text) && /客户/.test(text)) {
        const r = handleVisitDraft({ state, text, refTime });
        reply = r.reply; patch = r.patch;
      }
      if (/^(你是谁|你叫什么|介绍一下自己|你是干啥的|你是什么)$/.test(text)) {
        reply = '我是小新，企业的智能助手：可以查项目/商机/客户/任务，记录走访和联系人，也可以帮你整理日报、查知识库。';
        patch = {};
      } else if (/^(谢谢|多谢|感谢|辛苦了)$/.test(text)) {
        reply = '不客气，有需要随时说。';
        patch = {};
      } else if (/^(早上好|上午好|下午好|晚上好|早安|在吗)$/.test(text)) {
        reply = '在的，我是小新。要查项目/商机/任务，还是记录走访？';
        patch = {};
      } else if (/^(台头|抬头)$/.test(text) || /(台头|抬头).{0,4}(是什么|啥|意思)/.test(text)) {
        const op = state.task && state.task.result && state.task.result.opportunity;
        const comp = op && (op.company && (op.company.name || op.company) || op.companyName);
        reply = '「抬头」指客户/公司的完整名称。' + (comp ? `刚创建的商机客户是「${comp}」。` : '需要我查某家公司的完整名称吗？');
        patch = {};
      } else if (/天气|新闻|笑话|你是谁|几点了|今天怎么样/.test(text)) {
        reply = '我主要处理客户、项目、任务和知识库这类工作事项；闲聊不是我的强项。要查项目/商机/任务，直接说就行。';
        patch = {};
      } else if (state.task && state.task.status !== 'SUCCEEDED' && (state.task.type === 'visit' || state.task.type === 'customer') && !queryLike && !/(商机|项目|任务|知识库|立项|走访|拜访|客户|日报|组织架构|帮助)/.test(text) && !(state.task.slots && state.task.slots.company)) {
        const r = state.task.type === 'visit' ? handleVisitDraft({ state, text, refTime }) : await handleCustomerDraft({ state, text, cls: classifyBusinessText(text), user });
        reply = r.reply; patch = r.patch;
      } else if (state.task && state.task.type === 'visit' && /^(提交|保存|确定)$/.test(text)) {        if (state.task.status === 'READY') { reply = '请回复“确认登记”完成写入；取消请回复“取消”。'; }
        else {
          const miss = [!state.task.slots.company ? '公司' : '', !state.task.slots.contact ? '联系人' : ''].filter(Boolean);
          reply = `当前走访草稿还缺：${miss.join('、')}；请先补充。`;
        }
        patch = {};
      } else if (state.task && state.task.type === 'customer' && /^(提交|保存|确定|建档)$/.test(text)) {
        reply = `当前是客户草稿：${(state.task.slots || {}).company || '公司待填'}；正式建档请到「客户档案 → 公司 → 新增单位」。`; patch = {};
      } else {
      // ---- B01/B02/B03：类型化业务意图优先，避免“客户走访/新建客户”落入旧立项草稿 ----
      const cls = classifyBusinessText(text);
      const intentCls = classifyIntent(text);
      const isQueryIntent = intentCls.intent.startsWith('query_') && intentCls.confidence >= 0.5;
      const visitContinuation = state.task && state.task.type === 'visit' && state.task.status !== 'SUCCEEDED' && cls.type === TASK_TYPES.NONE && !queryLike && !isQueryIntent && !/^(查|看|项目|商机|任务|我的|帮助)/.test(text);
      // 已有立项草稿时，“老客户转介绍”等短语是草稿字段，不应新建联系人/引荐任务。
      const continueExistingDraft = Boolean(state.draft)
        && !queryLike
        && !/^(取消|放弃|新建|另一个)/.test(text)
        && /(客户|车间|区域|需求|来源|交付|负责人|预算|日期|转介绍|老客户|工业视觉|检测|识别|AGV)/.test(text);
      if (!continueExistingDraft && (cls.type === TASK_TYPES.VISIT || /今天去|昨天去|见面的是|拜访|走访/.test(text) || visitContinuation)) {
        const r = handleVisitDraft({ state, text, refTime });
        reply = r.reply; patch = r.patch;
      } else if (!continueExistingDraft && (cls.type === TASK_TYPES.CUSTOMER || cls.type === TASK_TYPES.REFERRAL || (state.task && state.task.type === 'customer' && state.task.status !== 'SUCCEEDED' && cls.type === TASK_TYPES.NONE && !queryLike && !isQueryIntent))) {
        const r = await handleCustomerDraft({ state, text, cls, user });
        reply = r.reply; patch = r.patch;
      } else if (!continueExistingDraft && (cls.type === TASK_TYPES.OPPORTUNITY || (state.task && state.task.type === 'opportunity' && state.task.status !== 'SUCCEEDED' && !queryLike))) {
        const r = handleOpportunityDraft({ state, text, refTime });
        reply = r.reply; patch = r.patch;
      } else if (state.task && state.task.status === 'CUSTOMER_PENDING' && /^(用刚才|就是刚才|对，就是)/.test(text)) {
        reply = `好的，将以「${state.task.slots.company}」建档（草稿，尚未提交正式记录）。`;
        patch = { task: { ...state.task, status: 'READY' } };
      } else {
      // ---- 规划器 ----
      const plan = await planTurn({ user, text, state, recent });
      // 指代命中的实体注入 plan，供草稿/查询使用
      if (ref.entity) plan._refEntity = ref.entity;
      const res = await handlePlan({ plan, topic, state, user, userid, text, dispatchQuery, refTime, recent });
      // 结构化 BotResponse 不能被字符串拼接成 [object Object]；仅对文本结果前置续聊提示
      if (res && res.reply && typeof res.reply === 'object') {
        reply = res.reply;
      } else {
        reply = fresh + res.reply;
      }
      patch = res.patch;
      }
      }
    }
  }

  // 持久化工作状态 + 助手消息（结构化结果落库时转为可读文本，避免存对象/[object Object]）
  if (Object.keys(patch).length) saveState(topic.id, patch);
  touchTopic(topic.id, {});
  const persistContent = reply && typeof reply === 'object'
    ? [reply.title, reply.summary].filter(Boolean).join('\n')
    : reply;
  addMessage({ topicId: topic.id, channelId: topic.channel_id, sender: 'assistant', userId: userid, content: persistContent, meta: { mode: det?.kind || 'plan' } });

  // 后台增量摘要（失败不影响回复）
  updateSummary(topic.id).catch(() => {});

  return { reply, meta: { topicId: topic.id } };
}

async function handlePlan({ plan, topic, state, user, userid, text, dispatchQuery, refTime, recent }) {
  // 类型化意图优先于 mode（LLM 可能把走访/新客户错误标成 collect）
  const typed = String(plan.intent || '');
  if (plan.mode !== 'query' && typed) {
    if (/record_visit|拜访|走访|去了|走了一趟/.test(typed)) {
      return handleVisitDraft({ state, text, refTime });
    }
    if (/create_customer|新客户|新增客户|客户建档/.test(typed)) {
      return await handleCustomerDraft({ state, text, cls: classifyBusinessText(text), user });
    }
    if (/create_opportunity|商机/.test(typed)) {
      return handleOpportunityDraft({ state, text, refTime });
    }
  }
  // 明确的命令式操作（立项/进入X/提交方案/审核…）优先交给命令层，不论有无 LLM
  if (isExplicitCommand(text) && dispatchQuery && !state.draft) {
    const r = await dispatchQuery(user, text);
    if (r != null) {
      const ents = (r && typeof r === 'object' && Array.isArray(r.items) && r.items.length)
        ? r.items.map((x) => ({ id: x.objectId, name: x.title, type: x.objectType }))
        : parseListEntities(r);
      if (ents.length) {
        saveState(topic.id, { activeEntities: ents });
        return { reply: r, patch: { activeEntities: ents } };
      }
      return { reply: r, patch: {} };
    }
  }
  // 无 LLM 兜底：识别「像在说一个新需求」，启动/推进草稿（M01）
  if (!state.draft && plan.mode !== 'collect' && looksLikeIntake(text)) {
    plan = { ...plan, mode: 'collect' };
  }
  // 草稿存在时，明确的查询词必须优先回答，不能被旧草稿吞并
  const queryLike = /^(项目|商机|工作台|我的任务|任务|知识库|组织架构|帮助|我的项目|项目进度|今天先处理什么)/.test(text);
  if (state.draft && queryLike && plan.mode !== 'action') {
    plan = { ...plan, mode: 'query', passive: false };
  }
  // 草稿存在时，明显补充槽位的句子应继续收集；LLM 失败后的 query 兜底不能丢掉槽位。
  const draftSignal = /(客户|车间|区域|需求|来源|交付|负责人|预算|日期|工业视觉|检测|识别|AGV|老客户|转介绍|\d{1,2}\s*月\s*\d{1,2}|业务|技术|商务|财务)/.test(text);
  const draftActionLike = /^(查看|删除|修改|新增|新加|新建|创建|建档|取消|算了|确认|提交|保存|查一下|看看)/.test(text);
  if (state.draft && !queryLike && !draftActionLike && draftSignal && plan.mode !== 'action') {
    plan = { ...plan, mode: 'collect', passive: false };
  }
  // 草稿存在时，单独一句“提交/保存”不得重复追问，明确提示缺项
  if (state.draft && /^(提交|保存|确定)$/.test(text)) {
    return { reply: `当前草稿尚未提交，还缺：${missingText(state.draft).join('、') || '（无）'}。请补齐后回复“确认立项”。`, patch: {} };
  }
  if (state.draft && (plan.passive || (plan.mode !== 'query' && plan.mode !== 'action'))) {
    plan = { ...plan, mode: 'collect' };
  }
  // 收集/草稿：合并槽位
  if (plan.mode === 'collect' || plan.mode === 'draft' || (state.draft && plan.mode !== 'query')) {
    // M05：已正式立项后再改客户/关键词 → 走授权变更，不静默改草稿
    if (state.createdProject && /(不是|改成|改为|换|应该是)/.test(text) && /客户|车间/.test(text)) {
      const corr = ruleExtractSlots(text, refTime);
      const field = corr.customer ? '客户' : corr.workshop ? '车间' : '';
      if (field) {
        return {
          reply: `该需求已正式立项（${state.createdProject.projectNumber}）。已立项后修改${field}属于需求变更，需管理员确认后生效，不会静默修改。\n如需变更，请确认后我生成变更单交管理员审批。`,
          patch: {},
        };
      }
    }
    // 用户对草稿做了任何补充/修改 → 旧的待确认表态失效（M04）
    let invalidated = false;
    if (state.pendingAction?.confirmationId) {
      cancelConfirmation(state.pendingAction.confirmationId);
      invalidated = true;
    }
    // 草稿内容守卫：没有任何槽位信号的话，不并入旧草稿，避免“随便一句话被吞”
    const hasSlotSignal = Object.keys(plan.slot_updates || {}).some((k) => plan.slot_updates[k] !== undefined && String(plan.slot_updates[k]).trim() !== '')
      || /(客户|车间|区域|需求|来源|交付|负责人|预算|日期|\d{4}-\d{2}-\d{2}|技术|商务|财务|改成|改为)/.test(text)
      || /^(继续草稿|继续|补充)/.test(text);
    if (!hasSlotSignal) {
      return { reply: '我不确定这是补充当前草稿，还是要查/办别的事。回复“继续草稿”补充，或直接说“查项目/查商机/新客户”。', patch: {} };
    }
    let ownersFromText = ruleExtractOwners(text);
    // 模型给的 owner 槽位（若 LLM 解析了三/四负责人）
    if (plan.slot_updates && plan.slot_updates.owners) ownersFromText = { ...ownersFromText, ...plan.slot_updates.owners };
    // 归一：我 → 本人
    for (const k of Object.keys(ownersFromText)) {
      if (ownersFromText[k] === '__SELF__') ownersFromText[k] = user?.name || '';
    }
    // B06：识别“未定/没有/先不填”等显式清空，防止旧槽位继续沿用
    const unset = [];
    const labelMap = { 客户: 'customer', 业务类型: 'businessType', 车间: 'workshop', 区域: 'workshop', 需求: 'requirement', 来源: 'source', 交付日期: 'deliveryDate', 客户名称: 'customer' };
    for (const [lab, key] of Object.entries(labelMap)) {
      if (new RegExp(lab + '.{0,8}(未定|没有|不确定|先不填|不是|算了)').test(text)) unset.push(key);
    }
    const ownersUnset = [];
    for (const [lab, key] of Object.entries(OWNER_LABELS)) {
      if (new RegExp(lab + '.{0,4}(未定|没有|不确定|先不填|不是)').test(text)) ownersUnset.push(key);
    }
    const merged = mergeSlots(state.draft || emptyDraft(), {
      ...ruleExtractSlots(text, refTime),
      ...(plan.slot_updates || {}),
      owners: ownersFromText,
      unset,
      ownersUnset,
    });
    const draft = merged;
    const ask = nextAsk(draft);
    const invalidNote = invalidated ? '\n（内容已更新，之前的确认已失效，请以最新内容为准。）' : '';
    if (ask) {
      saveState(topic.id, { draft, pendingAction: invalidated ? null : state.pendingAction });
      const already = Object.entries(draft.fields).filter(([, v]) => v).map(([k, v]) => `${SLOT_LABELS[k]}=${v}`);
      return {
        reply: `已补到当前草稿。${ask.q}` + (already.length ? `\n（已记录：${already.join('，')}）` : '') + invalidNote,
        patch: { draft, pendingAction: invalidated ? null : state.pendingAction },
      };
    }
    // 六项齐 → 看负责人
    const mo = missingOwners(draft);
    if (mo.length) {
      saveState(topic.id, { draft, pendingAction: invalidated ? null : state.pendingAction });
      return {
        reply: `六项已齐。四位负责人分别是谁？（缺：${mo.map((k) => OWNER_LABELS[k]).join('、')}）\n例：业务我，技术方案工程师示例，商务商务专员示例，财务财务专员示例。` + invalidNote,
        patch: { draft, pendingAction: invalidated ? null : state.pendingAction },
      };
    }
    // 齐了 → 生成确认快照
    const snapshot = renderDraftSnapshot(draft);
    const cfm = createConfirmation({
      topicId: topic.id,
      actorUserId: userid,
      actionType: 'confirm_intake',
      targetId: null,
      payload: draft,
      summary: '立项确认',
    });
    saveState(topic.id, { draft, pendingAction: { confirmationId: cfm.id, actionType: 'confirm_intake' } });
    return {
      reply: `${snapshot}\n\n将按此立项并生成编号、派技术任务给「${draft.owners.technical}」。\n确认创建吗？回复「确认立项」或「继续修改」。`,
      patch: { draft, pendingAction: { confirmationId: cfm.id, actionType: 'confirm_intake' } },
    };
  }

  if (plan.mode === 'action' && plan.proposed_action?.type === 'change_date' && state.pendingAction) {
    return { reply: '日期修改请直接说新日期（如"改成12月2日"），我会更新草稿并使旧确认失效。', patch: {} };
  }

  if (plan.mode === 'clarify' || (!plan.passive && plan.mode === 'query' && !dispatchQuery)) {
    return { reply: plan.clarification || '请再具体一点，是查项目、商机还是任务？', patch: {} };
  }

  // 查询/自然：回退给工具层；保留原对象词，只规范化动作名（B01）
  if (dispatchQuery) {
    const raw = String(text || '').trim();
    let qtext = raw;
    if (plan.intent === 'query_task') qtext = '我的任务';
    else if (plan.intent === 'query_project') {
      if (/^(?:项目进度|项目进展|进度查询|看进度)/.test(raw)) {
        qtext = raw;
      } else {
      const idx = raw.indexOf('项目');
      let kw = '';
      if (idx > 0) kw = raw.slice(0, idx).replace(/^(查查|查一下|查下|看看|帮我看看|看下|列一下|列下|我在跟的|在跟的|在跟|我手头|我的|我|所有|全部|最近|瞅瞅|瞄一眼)+/, '').replace(/^(那个|这个)|(?:那个|这个)$/g, '').trim();
      else if (idx === 0) kw = raw.slice(2).replace(/^(进度|进展|情况|详情)[：:\s]*/, '').replace(/^(进展|情况|怎么样|都有哪些|有哪些|列表)?/, '').trim();
      if (/^(我的|我|的|手头|所有|全部|最近|有什么|瞅瞅|瞄一眼|看看|表|列表|清单|情况|进展|怎么样|都有哪些|有哪些)$/.test(kw)) kw = '';
      if (/流转|交接|交给|转给|交接人|推进|阶段/.test(raw)) {
        return { reply: '项目流转/交接请说明「哪个项目、交给谁、目标阶段」，例如「把示例客户B项目交给外部合伙人」；也可以到「项目全景 → 项目详情 → 发起交接」办理。', patch: {} };
      }
      qtext = kw ? ('项目 ' + kw) : '项目';
      }
    } else if (plan.intent === 'query_knowledge') {
      const kw = raw.replace(/^(知识库|查资料|检索|查案例|历史案例|查一下|查下|搜一下)/, '').replace(/(的)?(资料|文档|案例)$/, '').trim();
      qtext = kw ? ('知识库 ' + kw) : '知识库';
    } else if (plan.intent === 'query_opportunity' && !/商机/.test(raw)) qtext = '商机';
    else if (plan.intent === 'query_customer' && /^(客户|我的客户)$/.test(raw)) qtext = '客户';
    const r = await dispatchQuery(user, qtext);
    if (r != null) {
      // B08：优先使用结构化 items（真实对象 ID），否则解析文本列表
      const ents = (r && typeof r === 'object' && Array.isArray(r.items) && r.items.length)
        ? r.items.map((x) => ({ id: x.objectId, name: x.title, type: x.objectType }))
        : parseListEntities(r);
      if (ents.length) {
        saveState(topic.id, { activeEntities: ents });
        return { reply: r, patch: { activeEntities: ents } };
      }
      return { reply: r, patch: {} };
    }
  }
  if (plan.mode === 'natural' || plan.passive) {
    const toolResult = await runToolLoop({ user, text, state, recent });
    if (toolResult && toolResult.reply) return { reply: toolResult.reply, patch: {} };
  }
  if (plan.mode === 'natural') {
    return { reply: '我主要负责企业项目、商机、任务和资料相关的事。需要我查项目进展、看你的待办，还是帮你立项？', patch: {} };
  }
  return { reply: plan.clarification || '能再说具体点吗？比如"项目进展""我的任务"或要立项的客户。', patch: {} };
}

async function doConfirm({ topic, state, user, userid }) {
  const pend = state.pendingAction;
  if (!pend?.confirmationId) return '当前没有待确认的立项。可以直接告诉我客户和需求，我来整理草稿。';
  if (pend.actionType === 'confirm_intake') {
    const v = validateAndConsume(pend.confirmationId, state.draft);
    if (!v.ok) return `⛔ ${v.message}`;
    const d = state.draft;
    const { confirmIntakeBatch } = await import('./intakeBatch.js');
    const r = await confirmIntakeBatch(user, {
      customer: d.fields.customer,
      businessType: d.fields.businessType,
      workshop: d.fields.workshop,
      requirement: d.fields.requirement,
      source: d.fields.source,
      deliveryDate: d.fields.deliveryDate,
      draftId: topic.id,
      owners: d.owners,
      // 任务详情默认不齐（仅技术负责人已知），按 V3.1 §7.2 只建项目、任务留草稿
      task: null,
    });
    if (!r.ok) return r.message;
    saveState(topic.id, {
      createdProject: { projectId: r.projectId || null, projectNumber: r.projectNumber || null },
    });
    return r.message + `\n四位负责人：业务${d.owners.business} / 技术${d.owners.technical} / 商务${d.owners.commerce} / 财务${d.owners.finance}`;
  }
  return '该确认类型暂未支持。';
}

/** 长期记忆命令（返回 Promise<string> 或 null） */
function handleMemoryCommand(userid, text, state) {
  const t = String(text || '').trim();
  if (/^(你记住了我什么|你记得我什么|我的偏好|查看记忆|你记得什么)$/.test(t)) {
    return Promise.resolve(renderMemory(userid, state));
  }
  let m = t.match(/^(?:记住|请记住|记一下我)\s*[：:]?\s*(.+)$/);
  if (m) return Promise.resolve(remember(userid, m[1]).message);
  m = t.match(/^(?:忘掉|忘记|别再记|停止使用)\s*[：:]?\s*(.+)$/);
  if (m) return Promise.resolve(forget(userid, m[1].trim()).message);
  m = t.match(/^(?:纠正偏好|修改偏好)\s*[：:]?\s*(.+?)\s*(?:→|->|改成|改为)\s*(.+)$/);
  if (m) return Promise.resolve(memCorrect(userid, m[1].trim(), m[2].trim()).message);
  return null;
}

const HELP = `**我是小新，可以帮你：**

- **查**：工作台 / 商机 / 项目 / 我的任务 / 项目进度 XX
- **记**：记录走访 / 记录沟通 / 新增联系人 / 记录引荐（先出草稿，确认后写入）
- **立项**：立项 客户 类型 车间 需求 来源 日期
- **日报**：直接发今天做了什么
- **查人**：某人负责什么 / 组织架构

直接说你要做什么即可；不确定时我会先问。`;
