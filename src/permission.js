/**
 * 小新 · 权限引擎（门面）
 *
 * 本文件保留原有导出名（向后兼容 business.js / reminder.js / todo.js / workflow.js），
 * 实际实现已迁移到 core/authz.js —— 七岗位、字段默认拒绝、项目范围、动作授权。
 *
 * ★ 与旧版差异（对应《完整实施方案》§3.2/§7.2/§9 修复）：
 *   · 岗位从 5 个宽泛角色改为 §3.2 的七岗位
 *   · 字段权限改为「矩阵默认拒绝」，不再用 level + 通配符放行（旧版 tech_lead '*' 过宽）
 *   · 新增项目范围（canAccessProject）与动作授权（canDoAction）
 *   · filterOutput 不再对任何含数字文本一律拒绝，改为仅对真正越权的金额正文拦截
 */
import {
  ROLES,
  FIELD_MATRIX,
  USERS,
  SENSITIVE_FIELDS,
  Unauthorized,
  Forbidden,
  resolveUser,
  canReadField,
  canAccessProject,
  assertProjectAccess,
  canDoAction,
  assertAction,
  sanitize,
  sanitizeRows,
  filterOutput,
  DENIED_REPLY,
  isGlobalRole,
  isPartner,
  identityEntry,
  listVerifiedUsers,
  resolveUserByEmail,
  findUserByEmail,
} from './core/authz.js';

// ---- 兼容旧导出 ----
export {
  ROLES,
  FIELD_MATRIX,
  USERS,
  SENSITIVE_FIELDS,
  Unauthorized,
  Forbidden,
  resolveUser,
  canAccessProject,
  assertProjectAccess,
  canDoAction,
  assertAction,
  sanitize,
  sanitizeRows,
  filterOutput,
  DENIED_REPLY,
  isGlobalRole,
  isPartner,
  identityEntry,
  listVerifiedUsers,
  resolveUserByEmail,
  findUserByEmail,
};

// 旧代码用 canRead(user, 'opportunity.amount') 这种「权限键」调用形式
export function canRead(user, fieldKey) {
  return canReadField(user, fieldKey);
}

// 旧常量：达到该等级视为全量（管理员）
export const LEVEL_FULL_ACCESS = 100;

export { canReadField };
