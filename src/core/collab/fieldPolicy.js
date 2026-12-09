/**
 * 商机字段策略服务（《商机扁平维护与HITL-DS增补任务书-20261109》§四）
 *
 * 在字段目录（fieldDictionary）之上叠加三层判断：
 *   ① 岗位读/写角色（field.readRoles / field.writeRoles）
 *   ② 对象范围（用户是否为该商机成员/主维护/决策负责人/授权协作人）
 *   ③ 字段状态规则（readonly 派生只读；stateRule 仅在特定阶段才可写，如 LOST 才填 lostReasonCode）
 *
 * 提供：
 *   canRead(user, fieldKey, {opportunity, memberScope})   → {ok,code?}
 *   canWrite(user, fieldKey, {opportunity, memberScope, stage}) → {ok,code?}
 *   filterEditable(fields, user, ctx)   → 可写字段 key 数组
 *   assertPatch(user, patch:[{key,value}], ctx) → {ok,results:[...]} 或 {ok:false,code,field}
 *   stageGate(stage, currentValues) → {ok,missing:[{key,label}]}
 *   canAdvanceTo(stage, values) → {ok,missing:[...]}
 *
 * 纯函数 + 静态数据，可离线单测。数据结构：
 *   user    = { userid, name, roleCode, level }（resolveUser 结果）
 *   opp     = { id?, maintenanceOwnerUserid?, decisionOwnerUserid?, collaboratorUserids?:[], stage? }
 *   memberScope = 'any'|'member'|'global' 或省略=按 opp 判断；可为 true（显式已授权）
 */
import {
  getField,
  hasField,
  validateEnum,
  getRequiredAtStage,
} from './fieldDictionary.js';
import { verifyOwnerUserid } from './opportunityProfile.js';

const ADMIN_LEVEL = 100;
const CONTROL_ACTION_ONLY_FIELDS = new Set(['stage', 'customerId', 'contactIds']);

/**
 * 对象范围判断：用户能否在该商机上动作。
 *  · 管理员/合伙人：全局
 *  · 其他：必须是主维护人 / 决策负责人 / 协作人之一
 *  · memberScope === true 视为调用方已确认在范围内（如路由层已解析）
 *  · 无 opportunity 但 memberScope==='global' → 放行；否则按 user 级
 */
function inScope(user, opportunity, memberScope) {
  if (!user) return false;
  if (user.objectAdmin === true) return true;
  if (['admin', 'commerce'].includes(String(user.roleCode || user.role || '')) || Number(user.level || 0) >= ADMIN_LEVEL) return true;
  if (user.roleCode === 'partner') return true;
  if (memberScope === true || memberScope === 'global') return true;
  if (!opportunity) return false; // 普通岗位且无对象上下文 → 无法证明范围 → 拒绝
  const uid = String(user.userid || '');
  if (!uid) return false;
  if (opportunity.maintenanceOwnerUserid && String(opportunity.maintenanceOwnerUserid) === uid) return true;
  if (opportunity.decisionOwnerUserid && String(opportunity.decisionOwnerUserid) === uid) return true;
  const collabs = opportunity.collaboratorUserids;
  if (Array.isArray(collabs) && collabs.map(String).includes(uid)) return true;
  return false;
}

/** 岗位是否在角色集合内（空集合=沿用默认：以字段存在为准，交由 writeRoles 决定） */
function roleAllows(user, roles) {
  if (!Array.isArray(roles) || roles.length === 0) return false;
  if (!user) return false;
  if (user.objectAdmin === true) return true;
  if (['admin', 'commerce'].includes(String(user.roleCode || user.role || ''))) return true;
  if (Number(user.level || 0) >= ADMIN_LEVEL) return true;
  return roles.includes(user.roleCode);
}

// ============================================================
// 读
// ============================================================
/**
 * @returns {{ok:true}} | {{ok:false, code:'UNKNOWN_FIELD'|'FIELD_FORBIDDEN'}}
 */
export function canRead(user, fieldKey, ctx = {}) {
  const f = getField(fieldKey);
  if (!f) return { ok: false, code: 'UNKNOWN_FIELD', field: fieldKey };
  if (!inScope(user, ctx.opportunity, ctx.memberScope)) return { ok: false, code: 'FIELD_FORBIDDEN', field: fieldKey };
  // 读角色：空数组视为『所有在范围内岗位可读』（派生只读字段也不影响读取，只是不可写）
  const roles = f.readRoles || [];
  if (roles.length > 0 && !roleAllows(user, roles)) return { ok: false, code: 'FIELD_FORBIDDEN', field: fieldKey };
  return { ok: true };
}

/** 字段是否为派生只读（opportunityNumber/contractSummary/implementationStatus 等） */
export function isFieldReadonly(fieldKey) {
  const f = getField(fieldKey);
  return !!(f && (f.readonly === true || (Array.isArray(f.writeRoles) && f.writeRoles.length === 0)));
}

// ============================================================
// 写
// ============================================================
/**
 * @returns {{ok:true}} | {{ok:false, code:'UNKNOWN_FIELD'|'FIELD_READONLY'|'FIELD_FORBIDDEN'|'BAD_STAGE_STATE', field}}
 */
export function canWrite(user, fieldKey, ctx = {}) {
  const f = getField(fieldKey);
  if (!f) return { ok: false, code: 'UNKNOWN_FIELD', field: fieldKey };
  if (CONTROL_ACTION_ONLY_FIELDS.has(fieldKey)) {
    return {
      ok: false,
      code: 'CONTROL_ACTION_REQUIRED',
      field: fieldKey,
      message: fieldKey === 'stage'
        ? '阶段变更必须通过统一阶段接口'
        : '客户与联系人关系必须通过关联操作维护',
    };
  }
  if (isFieldReadonly(fieldKey)) return { ok: false, code: 'FIELD_READONLY', field: fieldKey };
  if (!inScope(user, ctx.opportunity, ctx.memberScope)) return { ok: false, code: 'FIELD_FORBIDDEN', field: fieldKey };
  if (!roleAllows(user, f.writeRoles)) return { ok: false, code: 'FIELD_FORBIDDEN', field: fieldKey };
  // 状态规则：某字段只在特定阶段可写（如 lostReasonCode 仅 LOST）
  const rule = f.stateRule;
  if (rule && Array.isArray(rule.onlyWhenStage) && rule.onlyWhenStage.length > 0) {
    const stage = ctx.stage || ctx.opportunity?.stage || null;
    if (!stage || !rule.onlyWhenStage.includes(stage)) {
      return { ok: false, code: 'BAD_STAGE_STATE', field: fieldKey, onlyWhenStage: rule.onlyWhenStage };
    }
  }
  return { ok: true };
}

/** 返回可写字段 key 子集（后端按此过滤，而不只前端隐藏） */
export function filterEditable(fields, user, ctx = {}) {
  const keys = (fields || []).map((f) => (typeof f === 'string' ? f : f && f.key)).filter(Boolean);
  return keys.filter((k) => canWrite(user, k, ctx).ok);
}

// ============================================================
// 批量断言
// ============================================================
/**
 * 逐字段校验（canWrite + enum + validation）。
 * @param patch [{key, value}]
 * @returns {ok:true, results:[{key,value,ok}]} 或
 *          {ok:false, code, field, results:[...]}（code 取第一条非法：FIELD_FORBIDDEN|FIELD_READONLY|UNKNOWN_FIELD|BAD_ENUM|VALIDATION）
 */
export function assertPatch(user, patch, ctx = {}) {
  const items = Array.isArray(patch) ? patch : [];
  const results = [];
  for (const it of items) {
    const key = it && (it.key ?? it.field);
    const value = it ? it.value : undefined;
    // ① 未知字段
    if (!hasField(key)) {
      const r = { key, ok: false, code: 'UNKNOWN_FIELD', field: key };
      results.push(r);
      return { ok: false, code: 'UNKNOWN_FIELD', field: key, results };
    }
    // ② 可写（含只读/范围/岗位/阶段状态）
    const w = canWrite(user, key, ctx);
    if (!w.ok) {
      const r = { key, ok: false, code: w.code, field: key };
      results.push(r);
      return { ok: false, code: w.code, field: key, results };
    }
    // ③ 枚举
    const e = validateEnum(key, value);
    if (!e.ok) {
      const r = { key, ok: false, code: e.code, field: key, allowed: e.allowed };
      results.push(r);
      return { ok: false, code: 'BAD_ENUM', field: key, results };
    }
    // ④ 数值/长度校验
    const v = validateFieldValue(key, value);
    if (!v.ok) {
      const code = v.code || 'VALIDATION';
      const r = { key, ok: false, code, field: key, reason: v.reason };
      results.push(r);
      return { ok: false, code, field: key, results };
    }
    results.push({ key, value, ok: true });
  }
  return { ok: true, results };
}

/** 依据字段 validation 校验数值/长度 */
export function validateFieldValue(key, value) {
  const f = getField(key);
  if (!f) return { ok: true };
  const val = f.validation || {};
  if (value == null || value === '') {
    if (['name', 'amount', 'closeDate'].includes(key)) {
      return {
        ok: false,
        code: 'FIELD_REQUIRED',
        reason: '该字段必须保留有效值，暂不支持清空',
      };
    }
    return { ok: true };
  }
  if (f.optionSource === 'user' || f.type === 'user') {
    const users = f.type === 'multiselect'
      ? (Array.isArray(value) ? value : String(value).split(/[,，、]/).map((item) => item.trim()).filter(Boolean))
      : [String(value).trim()];
    for (const userid of users) {
      const verified = verifyOwnerUserid(userid);
      if (!verified.ok) {
        return {
          ok: false,
          code: 'OWNER_UNVERIFIED',
          reason: `人员 ${userid} 未通过认证校验（${verified.reason}）`,
        };
      }
    }
  }
  if (val.maxLen != null && typeof value === 'string' && value.length > Number(val.maxLen)) {
    return { ok: false, reason: `超出最大长度 ${val.maxLen}` };
  }
  if (val.min != null && (f.type === 'amount' || f.type === 'number')) {
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, reason: '不是合法数值' };
    if (n < Number(val.min)) return { ok: false, reason: `不得小于 ${val.min}` };
  }
  return { ok: true };
}

// ============================================================
// 阶段准入
// ============================================================
function isEmpty(v) {
  if (v == null) return true;
  if (typeof v === 'string' && v.trim() === '') return true;
  if (Array.isArray(v) && v.length === 0) return true;
  return false;
}

/** 当前阶段缺失的必填字段 */
export function stageGate(stage, currentValues = {}) {
  const required = getRequiredAtStage(stage);
  const missing = [];
  for (const { key, label } of required) {
    if (isEmpty(currentValues[key])) missing.push({ key, label });
  }
  return { ok: missing.length === 0, stage: String(stage), missing };
}

/** 能否推进到某阶段（必填齐全） */
export function canAdvanceTo(stage, values = {}) {
  const g = stageGate(stage, values);
  return { ok: g.ok, missing: g.missing, stage: g.stage };
}

export function __resetFieldPolicyForTest() {
  /* 无内部可变状态；保留占位以统一测试接口 */
  return true;
}
