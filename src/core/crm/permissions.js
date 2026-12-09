// CRM 行级权限：deny-by-default。
// scope: 管理员 -> {admin:true, companyIds:null}（全量）；其他用户 -> 仅授权公司集合；无授权 -> 空集。
import { readFileSync, existsSync } from 'node:fs';

export function isAdminUser(user) {
  return !!(user && ['admin', 'commerce'].includes(String(user.roleCode || user.role || '')));
}

export function resolveScope(user, scopeMap) {
  if (!user) return { admin: false, companyIds: new Set() };
  if (isAdminUser(user)) return { admin: true, companyIds: null };
  const ids = (scopeMap && scopeMap[user.userid]) || [];
  return { admin: false, companyIds: new Set(ids) };
}

export function loadScopeMap(file) {
  const f = file || process.env.CRM_SCOPE_FILE || 'data/crm_scope.json';
  try {
    if (!existsSync(f)) return {};
    const s = readFileSync(f, 'utf8');
    return JSON.parse(s || '{}');
  } catch { return {}; }
}

export function scopeFor(user, file) { return resolveScope(user, loadScopeMap(file)); }

export function filterByScope(scope, items, getId) {
  if (!scope) return [];
  if (scope.admin) return items.slice();
  return items.filter(x => scope.companyIds.has(getId(x)));
}

export function canAccessCompany(scope, companyId) {
  if (!scope) return false;
  return scope.admin || scope.companyIds.has(companyId);
}
