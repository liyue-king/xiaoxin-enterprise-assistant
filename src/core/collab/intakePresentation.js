/**
 * 「新增商机」接入的三段卡展示层（C01 竖切后端）
 *
 * 只做「业务真实结果 → 面向用户的中文展示」这一层：
 *   · 中文字段字典（缺字段 key → 中文名 + 是否必填）
 *   · 人员显示「姓名（部门）」消歧；userid 只进审计不进用户面
 *   · 已识别 / 待补 字段渲染（不机械截断关键字段）
 *   · 三段卡构建：①发起后(collecting) ②就绪确认(ready) ③结果(processing/created/failed)
 *   · 草稿状态 → 卡片 status 的归一（供卡片状态机使用）
 *
 * 关键约束（§一/§三）：
 *   · 用户面绝不出现 cd- 草稿号 / Twenty ID / 英文内部字段键 / ⚠️未识别。
 *   · 动作按钮只能由真实注册动作（含服务器 actionRegistry 生成的 token）构成。
 *   · 详情跳转用 workbenchLinks.objectDeepLink 生成的真实 HTTPS url。
 */
import { identityEntry } from '../authz.js';
import { CATEGORIES, CODE_TO_CATEGORY } from './numberSequence.js';

// ============================================================
// 中文字段字典（key → { label, required }）
// ============================================================
export const FIELD_LABELS = Object.freeze({
  customer: { label: '客户', required: true },
  categoryCode: { label: '业务类型', required: true },
  category: { label: '业务类型', required: true },
  businessType: { label: '业务类型', required: true },
  amountYuan: { label: '金额', required: false },
  amount: { label: '金额', required: false },
  contact: { label: '联系人', required: false },
  contacts: { label: '联系人', required: false },
  source: { label: '来源', required: false },
  closeDate: { label: '落地日', required: false },
  maintenanceOwner: { label: '主维护人', required: true },
  maintenanceOwnerUserid: { label: '主维护人', required: true },
  decisionOwner: { label: '决策负责人', required: true },
  decisionOwnerUserid: { label: '决策负责人', required: true },
  collaboratorUserids: { label: '协作人', required: false },
  requirement: { label: '需求', required: false },
  region: { label: '区域', required: false },
});

/** 取字段中文名（未登记则回退自身，绝不输出英文键作为用户文案时由调用方兜底）。 */
export function labelOfField(key) {
  return FIELD_LABELS[key]?.label || String(key || '');
}
export function isFieldRequired(key) {
  return Boolean(FIELD_LABELS[key]?.required);
}

/**
 * 把 missing（内部 key 数组）转成中文可读文案：例如 ['maintenanceOwner'] → '主维护人（必填）'。
 * 不认识/为空 → 跳过（不输出英文键、不输出 ⚠️未识别）。
 */
export function missingToChinese(missing) {
  const out = [];
  for (const key of Array.isArray(missing) ? missing : []) {
    const def = FIELD_LABELS[key];
    if (!def) continue;
    out.push(def.required ? `${def.label}（必填）` : def.label);
  }
  return out;
}

// ============================================================
// 人员显示：姓名（部门）消歧；userid 不进用户面
// ============================================================
/**
 * @param {string} userid
 * @returns {string} 姓名（部门）；查不到返回「待分配」，绝不返回裸 userid
 */
export function displayPerson(userid) {
  if (!userid) return '待分配';
  const u = identityEntry(userid);
  if (!u) return '待分配';
  return u.dept ? `${u.name}（${u.dept}）` : u.name;
}

/** 多人员显示：'甲（部门）、乙（部门）'；空 → '待分配'。 */
export function displayPeople(userids) {
  const arr = (Array.isArray(userids) ? userids : [])
    .filter(Boolean)
    .map(displayPerson)
    .filter((s) => s && s !== '待分配');
  return arr.length ? arr.join('、') : '待分配';
}

/** 业务类型显示：类别码 → 中文（如 '01' → '工业视觉'）。未知 code → null。 */
export function categoryNameOf(code) {
  if (!code) return null;
  const key = CODE_TO_CATEGORY[code];
  if (!key) return null;
  // 规范键 → 中文（CATEGORIES 注释里给出中文口径）
  const CN = { VISION: '工业视觉', SOP_AI: 'SOP智能化', DASHBOARD: '数据看板', AGV: 'AGV与物流', SMART_PARK: '智慧园区', AI_VISION: 'AI视觉' };
  return CN[key] || key;
}

// ============================================================
// 草稿状态 → 卡片状态（状态机）
// collecting → ready → (pending_approval) → processing → created/cancelled/failed/conflict
// ============================================================
const DRAFT_STATUS_MAP = {
  COLLECTING: 'collecting',
  READY: 'ready',
  PENDING_CONFIRM: 'pending_approval',
  CONFIRMED: 'processing',
  EXECUTING: 'processing',
  SUCCEEDED: 'created',
  CANCELLED: 'cancelled',
  REJECTED: 'cancelled',
  EXPIRED: 'cancelled',
  FAILED: 'failed',
  UNKNOWN: 'conflict',
  PARTIAL: 'conflict',
};
export function cardStatusOf(draftStatus) {
  return DRAFT_STATUS_MAP[String(draftStatus || '').toUpperCase()] || 'collecting';
}

// ============================================================
// 三段卡 —— 统一构建（renderer.buildCard 消费）
// ============================================================
/**
 * 已识别字段（中文）：客户/业务类型/联系人/来源/金额/落地日 等，完整关键字段全展示（不截断）。
 * @param {object} v 视图对象
 */
function recognizedFields(v = {}) {
  const fields = [];
  if (v.name) fields.push({ label: '商机名称', after: String(v.name) });
  if (v.customer) fields.push({ label: '客户', after: String(v.customer) });
  const cat = v.categoryName || categoryNameOf(v.categoryCode);
  if (cat) fields.push({ label: '业务类型', after: cat });
  if (v.contact) fields.push({ label: '联系人', after: String(v.contact) });
  if (v.source) fields.push({ label: '来源', after: String(v.source) });
  if (v.amountYuan != null && v.amountYuan !== '') {
    const wan = Number(v.amountYuan) / 10000;
    fields.push({ label: '金额', after: `${Number.isFinite(wan) ? wan.toFixed(1) : v.amountYuan}万` });
  }
  if (v.closeDate) fields.push({ label: '落地日', after: String(v.closeDate).slice(0, 10) });
  return fields;
}

/** 阶段①：发起后待补全卡。标题「<客户> · 商机待补全」。 */
export function buildCollectingCardView(v = {}) {
  const customer = v.customer || '新商机';
  const recognized = recognizedFields(v);
  const missingCn = missingToChinese(v.missing);
  const fields = [...recognized];
  if (missingCn.length) fields.push({ label: '待补', after: missingCn.join('、') });
  if (v.maintenanceOwnerUserid) fields.push({ label: '主维护人', after: displayPerson(v.maintenanceOwnerUserid) });
  if (v.decisionOwnerUserid) fields.push({ label: '决策负责人', after: displayPerson(v.decisionOwnerUserid) });

  const summaryLines = [];
  if (missingCn.length) summaryLines.push(`还差：${missingCn.join('、')}，补全后即可确认建档。`);
  else summaryLines.push('信息已齐全，请确认后建档。');

  return {
    stage: 'collecting',
    cardStatus: 'collecting',
    title: `${customer} · 商机待补全`,
    summary: summaryLines.join('\n'),
    fields,
    view: v,
  };
}

/** 阶段②：就绪确认卡。标题「请确认新商机」。 */
export function buildReadyCardView(v = {}) {
  const customer = v.customer || '新商机';
  const fields = recognizedFields(v);
  if (v.maintenanceOwnerUserid) fields.push({ label: '主维护人', after: displayPerson(v.maintenanceOwnerUserid) });
  if (v.decisionOwnerUserid) fields.push({ label: '决策负责人', after: displayPerson(v.decisionOwnerUserid) });
  return {
    stage: 'ready',
    cardStatus: 'ready',
    title: '请确认新商机',
    summary: `客户：${customer}\n确认后建档并通知负责人。`,
    fields,
    view: v,
  };
}

/**
 * 阶段③：结果卡。
 * @param {'processing'|'created'|'failed'|'cancelled'|'conflict'} status
 * @param {object} v { number, amountYuan, maintenanceOwnerUserid, twentyId, customer, failedReason }
 */
export function buildResultCardView(status, v = {}) {
  const base = { stage: 'result', cardStatus: status, view: v };
  if (status === 'processing') {
    return { ...base, title: '正在建档', summary: '正在预留项目编号并写入商机库，请稍候…', fields: [] };
  }
  if (status === 'created') {
    const fields = [];
    if (v.number) fields.push({ label: '项目编号', after: String(v.number) });
    if (v.amountYuan != null && v.amountYuan !== '') {
      const wan = Number(v.amountYuan) / 10000;
      fields.push({ label: '金额', after: `${Number.isFinite(wan) ? wan.toFixed(1) : v.amountYuan}万` });
    }
    fields.push({ label: '负责人', after: displayPerson(v.maintenanceOwnerUserid) });
    return { ...base, title: '商机已建档', summary: '商机已建档。', fields };
  }
  if (status === 'cancelled') {
    return { ...base, title: '已取消建档', summary: '本次商机草稿已取消，未建档、未发号。', fields: [] };
  }
  // failed / conflict
  return {
    ...base,
    title: '建档未完成',
    summary: `${v.failedReason || '建档未完成，草稿已保留。'}${v.number ? `（已发号 ${v.number}）` : ''}可重试（同请求幂等，不会重复发号）。`,
    fields: [],
  };
}

/** 统一入口：按卡片阶段/状态构建视图。 */
export function buildIntakeCardView(stage, view = {}, status) {
  if (stage === 'result') return buildResultCardView(status, view);
  if (stage === 'ready') return buildReadyCardView(view);
  return buildCollectingCardView(view);
}

// 供外部核对（avoid 死代码 lint）
export const __categoriesForDisplay = CATEGORIES;
