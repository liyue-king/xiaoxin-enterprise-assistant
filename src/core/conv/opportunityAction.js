// B03：商机口语草稿 → 真实创建（与固定命令共用 core/crm.createOpportunity）
import { createOpportunity } from '../crm.js';

export async function confirmOpportunityDraft(user, task) {
  const s = (task && task.slots) || {};
  const customer = String(s.customer || '').trim();
  if (!customer) return { ok: false, code: 'MISSING_CUSTOMER' };
  const r = await createOpportunity(user, {
    customer,
    name: s.name || undefined,
    amountYuan: s.amountYuan || undefined,
    closeDate: s.closeDate || undefined,
    source: s.source || 'bot',
  });
  if (!r || r.ok === false) throw Object.assign(new Error((r && r.message) || '创建商机失败'), { code: (r && r.code) || 'CREATE_FAILED' });
  return { ok: true, opportunity: r.opportunity, message: r.message };
}
