/**
 * 商机字段目录服务（《商机扁平维护与HITL-DS增补任务书-20261109》§三）
 *
 * 只读封装 config/opportunity-fields.json，提供：
 *   getFields()           全部字段定义
 *   getField(key)         单字段定义（未知 → null）
 *   getOptions(source)    某 optionSource 的候选值数组 [{code,label}]（categoryCode 走动态号段类目）
 *   getRequiredAtStage(stage)  到某阶段（含）为止必须已填的字段（LEAD 起累计）
 *   validateEnum(key,value)    枚举校验（非枚举字段恒通过）
 *
 * 纯数据 + 纯函数，不读数据库。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { CODE_TO_CATEGORY } from './numberSequence.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dirname, '..', '..', '..', 'config', 'opportunity-fields.json');

let _doc = null;
function doc() {
  if (_doc) return _doc;
  _doc = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  return _doc;
}

export const STAGES = ['LEAD', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION', 'SIGNED', 'LOST', 'CLOSED'];

/** 全部字段定义（返回副本，防外部改动缓存） */
export function getFields() {
  return doc().fields.map((f) => ({ ...f }));
}

/** 单字段定义；未知返回 null */
export function getField(key) {
  const f = doc().fields.find((x) => x.key === String(key));
  return f ? { ...f } : null;
}

/** 是否已知字段 */
export function hasField(key) {
  return doc().fields.some((x) => x.key === String(key));
}

/**
 * 取某 optionSource 的候选值。
 * optionSource='categoryCode' → 用 numberSequence 的 CODE_TO_CATEGORY 动态生成（权威来源）。
 * optionSource='stage' → 用商机阶段码表 STAGES_CN。
 * optionSource='user' → 返回 null（由调用方从 authz.USERS 取，避免此处耦合人员表）。
 * 其它 → 读 config.options[source] 或 [].
 */
export function getOptions(optionSource) {
  if (!optionSource) return [];
  if (optionSource === 'categoryCode') {
    return Object.entries(CODE_TO_CATEGORY).map(([code, label]) => ({ code, label }));
  }
  if (optionSource === 'stage') {
    const CN = { LEAD: '线索', CONTACTED: '初步对接', QUALIFIED: '需求确认', PROPOSAL: '方案阶段', NEGOTIATION: '商务谈判', SIGNED: '合同签订', LOST: '丢失', CLOSED: '项目关闭' };
    return STAGES.map((code) => ({ code, label: CN[code] || code }));
  }
  if (optionSource === 'user') return null;
  const group = doc().options?.[optionSource];
  return Array.isArray(group) ? group.map((o) => ({ ...o })) : [];
}

/** 取某 optionSource 的合法 code 集合（供枚举校验快速命中） */
export function optionCodes(optionSource) {
  return new Set(getOptions(optionSource).map((o) => o.code));
}

/**
 * 某阶段必须已填的字段（LEAD 起逐阶段累计）。
 * 语义：走到 stage 这一阶段之前，所有在 requiredAtStage[阶段] 为 true（对该阶段及其之前阶段）
 * 的字段都应当已填。实现：遍历从 LEAD 到 stage 的每个阶段，收集 requiredAtStage[s]===true 的字段并去重。
 * CLOSED 视为终态，取 CLOSED 列的必填（另叠加之前阶段）。
 */
export function getRequiredAtStage(stage) {
  const target = String(stage || 'LEAD');
  const order = ['LEAD', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION', 'SIGNED', 'LOST', 'CLOSED'];
  const idx = order.indexOf(target);
  const upto = idx >= 0 ? order.slice(0, idx + 1) : ['LEAD'];
  const seen = new Set();
  const out = [];
  for (const f of doc().fields) {
    const req = f.requiredAtStage || {};
    const needed = upto.some((s) => req[s] === true);
    if (needed && !seen.has(f.key)) {
      seen.add(f.key);
      out.push({ key: f.key, label: f.label });
    }
  }
  return out;
}

/**
 * 枚举校验。返回 {ok:true} 或 {ok:false, code:'BAD_ENUM', allowed:[...codes]}。
 * - 非枚举字段（optionSource 为空 / user / stage 之外的 text 等）→ 恒通过。
 * - 值为空（null/''）→ 通过（缺填由 stageGate 负责）。
 * - multiselect → 每个元素都必须在候选内。
 */
export function validateEnum(key, value) {
  const f = getField(key);
  if (!f) return { ok: false, code: 'UNKNOWN_FIELD', field: key };
  const src = f.optionSource;
  if (!src || src === 'user') return { ok: true }; // 非枚举
  if (value == null || value === '') return { ok: true };
  const allowed = optionCodes(src);
  if (f.type === 'multiselect') {
    const arr = Array.isArray(value) ? value : safeJsonArr(value);
    if (!arr) return { ok: false, code: 'BAD_ENUM', field: key, allowed: [...allowed] };
    for (const v of arr) {
      if (!allowed.has(String(v))) return { ok: false, code: 'BAD_ENUM', field: key, allowed: [...allowed], bad: String(v) };
    }
    return { ok: true };
  }
  if (!allowed.has(String(value))) return { ok: false, code: 'BAD_ENUM', field: key, allowed: [...allowed], bad: String(value) };
  return { ok: true };
}

function safeJsonArr(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.startsWith('[')) {
    try { const a = JSON.parse(v); return Array.isArray(a) ? a : null; } catch { return null; }
  }
  return null;
}

/** 测试用：清空缓存（配置热更新后重读） */
export function __reloadFieldDictionaryForTest() {
  _doc = null;
  return true;
}
