// E3：走访草稿的真实写入链（公司→联系人→走访）。与网页共用同一 CRM 服务，禁止机器人专用副本。
import * as CRM from '../crm/interactions.js';

export async function confirmVisitDraft(user, task) {
  const slots = (task && task.slots) || {};
  const companyName = String(slots.company || '').trim();
  const personName = String(slots.contact || '').trim();
  if (!companyName) return { ok: false, code: 'MISSING_COMPANY_OR_CONTACT' };
  if (!personName && !slots.noContact) return { ok: false, code: 'MISSING_COMPANY_OR_CONTACT' };
  // 1) 公司：精确同名复用，否则新建（createCompany 已带权限+同名去重+scope 授权）
  let companyId = null; let companyReused = false;
  const cands = await CRM.searchCompanies(user, companyName);
  const exact = cands.find(c => String(c.name || '').trim() === companyName);
  const fuzzy = exact || cands.find(c => String(c.name || '').includes(companyName));
  if (fuzzy) { companyId = fuzzy.id; companyReused = true; }
  else { const c = await CRM.createCompany(user, companyName, {}); companyId = c.id; }
  // 2) 联系人：有姓名才复用/创建；无联系人走访跳过
  let personId = null;
  if (personName) {
    const people = await CRM.listPeople(user, '', companyId);
    const pe = people.find(p => String(p.name || '').trim() === personName);
    if (pe) personId = pe.id;
    else { const p = await CRM.createPerson(user, { name: personName, companyId, jobTitle: slots.title || '' }); personId = p.id; }
  }
  // 3) 走访记录（参与人关联联系人；externalKey 幂等）
  const summary = String(slots.requirement || slots.summary || ('走访 ' + companyName)).slice(0, 500);
  const draftId = (task && task.draftId) || ('visit-' + companyId + '-' + personId + '-' + Date.now());
  const extKey = 'visit:' + draftId;
  const needStatus = /明确|确定|已定|成熟/.test(summary) ? '已有明确需求' : (/需求|想法|初步|了解|意向|可能/.test(summary) ? '有初步想法待了解' : '暂无具体需求');
  const occurredAt = slots.date ? new Date(slots.date + 'T00:00:00+08:00').toISOString() : undefined;
  const it = await CRM.createInteraction(user, {
    companyId, summary, needStatus,
    occurredAt,
    sourceType: 'bot',
    sourceMessageId: (task && task.sourceMessageId) || undefined,
    participants: personName ? [{ personId, nameSnapshot: personName, titleSnapshot: slots.title || '' }] : [],
    externalKey: extKey,
  });
  return { ok: true, partial: it.partial === true, participantErrors: it.participantErrors || [], companyId, personId, contactName: personName || '未记录', interactionId: it.id, companyReused, summary, date: slots.date || '', draftId, needStatus };
}
