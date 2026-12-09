/**
 * 跨对象全局搜索：客户、商机、联系人。
 *
 * 联系人结果同时回带该联系人所属客户下的全部可见商机，满足
 * “从联系人能找到其所有商机”；商机结果也带联系人摘要。
 */
import { ensureCustomerWorkspaceSchema, listCustomerWorkspace } from './customerWorkspace.js';
import { listOpportunitiesRaw } from '../repo.js';
import { listPeople } from '../crm/interactions.js';

function contains(value, needle) {
  return String(value || '').toLowerCase().includes(needle);
}

function uniqueById(items) {
  const seen = new Set();
  return items.filter((item) => {
    const id = String(item.id || '');
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export async function searchWorkspace(user, { q = '', limit = 30 } = {}) {
  const keyword = String(q || '').trim().toLowerCase();
  if (!keyword) return { ok: true, keyword: '', customers: [], opportunities: [], contacts: [] };
  const db = ensureCustomerWorkspaceSchema();
  const customerResult = listCustomerWorkspace(user, { scope: 'all', pageSize: 200 });
  const customers = Array.isArray(customerResult?.items) ? customerResult.items : [];
  const customerById = new Map(customers.map((customer) => [String(customer.id), customer]));

  let remotePeople = [];
  try {
    remotePeople = await listPeople(user, q);
  } catch { /* 远端暂不可用时仍可返回本地客户/商机 */ }

  const customerMatches = customers
    .filter((customer) => contains(customer.name, keyword) || contains(customer.industry, keyword))
    .slice(0, limit)
    .map((customer) => ({
      id: customer.id,
      name: customer.name,
      industry: customer.industry || '',
      ownerUserid: customer.ownerUserid || '',
      type: 'customer',
    }));

  let opportunitiesRaw = [];
  try {
    opportunitiesRaw = await listOpportunitiesRaw({ limit: 500, user });
  } catch { /* 远端暂不可用时仍返回本地客户结果 */ }
  const opportunityContacts = (opportunityId) => {
    const profile = db.prepare(
      'SELECT customer_id,entity_id FROM opportunity_profiles WHERE twenty_id=? OR local_id=? LIMIT 1',
    ).get(String(opportunityId), String(opportunityId));
    if (!profile) return [];
    const rows = db.prepare(
      `SELECT cc.name,cc.phone FROM cust_contacts cc
       JOIN cust_entities ce ON ce.id=cc.entity_id
       WHERE ce.customer_id=? OR ce.id=? ORDER BY cc.created_at ASC`,
    ).all(String(profile.customer_id || ''), String(profile.entity_id || ''));
    return rows.map((row) => ({ name: row.name, phone: row.phone || '' }));
  };
  const opportunityMatches = opportunitiesRaw
    .filter((opportunity) => contains(opportunity.name, keyword) || contains(opportunity.company, keyword))
    .slice(0, limit)
    .map((opportunity) => ({
      id: opportunity.id,
      name: opportunity.name || '未命名商机',
      company: opportunity.company || '',
      stage: opportunity.stage || '',
      contacts: opportunityContacts(opportunity.id),
      type: 'opportunity',
    }));

  const contactRows = [];
  const customerIds = customers.map((item) => String(item.id));
  const entityRows = customerIds.length
    ? db.prepare(
      `SELECT id,customer_id FROM cust_entities WHERE customer_id IN (${customerIds.map(() => '?').join(',')})`,
    ).all(...customerIds)
    : [];
  const entityCustomer = new Map(entityRows.map((row) => [String(row.id), String(row.customer_id)]));
  const localContacts = entityRows.length
    ? db.prepare(
      `SELECT id,entity_id,name,phone FROM cust_contacts
       WHERE entity_id IN (${entityRows.map(() => '?').join(',')})`,
    ).all(...entityRows.map((row) => row.id))
    : [];
  for (const contact of localContacts) {
    if (!contains(contact.name, keyword) && !contains(contact.phone, keyword)) continue;
    const customer = customerById.get(entityCustomer.get(String(contact.entity_id)));
    if (!customer) continue;
    contactRows.push({
      id: String(contact.id),
      name: contact.name || '未命名联系人',
      phone: contact.phone || '',
      company: customer.name,
      customerId: customer.id,
      type: 'contact',
      source: 'local',
    });
  }
  for (const person of remotePeople) {
    const customer = customers.find((item) => (
      (item.companyIds || []).map(String).includes(String(person.companyId || ''))
      || (item.memberCompanyIds || []).map(String).includes(String(person.companyId || ''))
    ));
    if (!customer) continue;
    contactRows.push({
      id: String(person.id),
      name: person.name || '未命名联系人',
      phone: person.phones?.primaryPhoneNumber || person.phone || '',
      company: customer.name,
      customerId: customer.id,
      type: 'contact',
    });
  }
  const contactMatches = contactRows.slice(0, limit).map((contact) => {
    const customer = customerById.get(String(contact.customerId));
    const companyIds = new Set([
      String(contact.customerId),
      ...((customer?.companyIds || []).map(String)),
      ...((customer?.memberCompanyIds || []).map(String)),
    ]);
    const opportunityIds = new Set(
      db.prepare(
        `SELECT COALESCE(twenty_id,local_id) AS id FROM opportunity_profiles
         WHERE customer_id IN (${[...companyIds].map(() => '?').join(',')})`,
      ).all(...companyIds).map((row) => String(row.id)),
    );
    const opportunities = opportunitiesRaw
      .filter((opportunity) => companyIds.has(String(opportunity.companyId || opportunity.company_id || '')))
      .concat(opportunitiesRaw.filter((opportunity) => opportunityIds.has(String(opportunity.id))))
      .map((opportunity) => ({
        id: opportunity.id,
        name: opportunity.name || '未命名商机',
        stage: opportunity.stage || '',
      }));
    return { ...contact, opportunities };
  });

  return {
    ok: true,
    keyword,
    customers: uniqueById(customerMatches),
    opportunities: uniqueById(opportunityMatches),
    contacts: uniqueById(contactMatches),
  };
}
