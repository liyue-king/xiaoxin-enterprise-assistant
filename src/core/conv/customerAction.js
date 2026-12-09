// B02：客户草稿确认 → 真实建档（与网页共用 CRM createCompany）
import * as CRM from '../crm/interactions.js';

export async function confirmCustomerDraft(user, task) {
  const name = String((task && task.slots && task.slots.company) || '').trim();
  if (!name) return { ok: false, code: 'MISSING_COMPANY' };
  if (task.slots.companyId) return { ok: true, reused: true, companyId: task.slots.companyId, name };
  const cands = await CRM.searchCompanies(user, name);
  const exact = (cands || []).find((c) => String(c.name || '').trim() === name);
  if (exact) return { ok: true, reused: true, companyId: exact.id, name: exact.name };
  const c = await CRM.createCompany(user, name, {});
  return { ok: true, reused: false, companyId: c.id, name: c.name || name };
}
