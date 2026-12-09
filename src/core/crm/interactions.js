// CRM 服务（Phase B/T01/T02）：显式接收 user，deny-by-default 行级过滤；作者取会话；externalKey 幂等；参与人 PARTIAL。
import { config } from '../../config.js';
import { scopeFor, filterByScope, canAccessCompany } from './permissions.js';
import { canSeeOpportunity } from '../collab/visibility.js';
import { canDoAction } from '../authz.js';
import {
  findCrmRecordByRemoteOperationKey,
  getOpportunityById,
  ensureCrmOperationField,
  memberIdOf,
} from '../repo.js';

const BASE = config.twenty.baseUrl;
const KEY = config.twenty.apiKey;
const CAP = 2000;
const REST_CACHE_TTL_MS = Math.max(1_000, Number(process.env.TWENTY_REST_CACHE_MS || 15_000));
const REST_MAX_RETRIES = Math.max(0, Math.min(4, Number(process.env.TWENTY_REST_RETRIES || 3)));
const REST_CACHE_ENABLED = process.env.NODE_ENV === 'production' || process.env.TWENTY_REST_CACHE === '1';
const restCache = new Map();

function headers() { const h = { 'Content-Type': 'application/json' }; if (KEY) h.Authorization = 'Bearer ' + KEY; return h; }
function restSignal(options = {}) {
  const timeout = AbortSignal.timeout(20000);
  return options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
}
function aborted(error, options = {}) {
  return options.signal?.aborted === true
    || error?.name === 'AbortError'
    || String(error?.code || '') === 'ABORT_ERR';
}
async function optionalRest(path, options = {}) {
  try {
    return await rest(path, 'GET', undefined, options);
  } catch (error) {
    if (aborted(error, options)) throw error;
    return {};
  }
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(response, attempt) {
  const retryAfter = Number(response?.headers?.get?.('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(5_000, retryAfter * 1_000);
  }
  return Math.min(4_000, 250 * (2 ** attempt));
}

async function rest(path, method = 'GET', body, options = {}) {
  const isRead = String(method).toUpperCase() === 'GET';
  const cacheKey = isRead && REST_CACHE_ENABLED ? path : null;
  if (cacheKey) {
    const cached = restCache.get(cacheKey);
    if (cached && Date.now() - cached.at < REST_CACHE_TTL_MS) return cached.data;
  }

  let lastError = null;
  for (let attempt = 0; attempt <= REST_MAX_RETRIES; attempt += 1) {
    let r;
    try {
      r = await fetch(BASE + path, {
        method,
        headers: headers(),
        body: body ? JSON.stringify(body) : undefined,
        signal: restSignal(options),
      });
    } catch (error) {
      lastError = error;
      if (aborted(error, options) || attempt >= REST_MAX_RETRIES) throw error;
      await sleep(retryDelayMs(null, attempt));
      continue;
    }
    const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; }
    if (r.status === 429 || r.status === 503) {
      const m = d && (d.message || d.error) ? (Array.isArray(d.message) ? d.message.join('; ') : (d.message || d.error)) : t;
      lastError = new Error('Twenty ' + r.status + ': ' + m);
      lastError.status = r.status;
      lastError.body = d;
      if (attempt < REST_MAX_RETRIES) {
        await sleep(retryDelayMs(r, attempt));
        continue;
      }
      throw lastError;
    }
    if (!r.ok) {
      const m = d && (d.message || d.error) ? (Array.isArray(d.message) ? d.message.join('; ') : (d.message || d.error)) : t;
      const e = new Error('Twenty ' + r.status + ': ' + m);
      e.status = r.status;
      e.body = d;
      throw e;
    }
    if (cacheKey) restCache.set(cacheKey, { at: Date.now(), data: d });
    else restCache.clear();
    return d;
  }
  throw lastError || new Error('Twenty request failed');
}
const listOf = (d, k) => (d && d.data && Array.isArray(d.data[k])) ? d.data[k] : [];
const idOf = (d) => d && (d.id || (d.data && (d.data.id || Object.values(d.data)[0]?.id)));
function fmtName(n) { if (!n) return ''; if (typeof n === 'string') return n; return (((n.firstName || '') + (n.lastName || '')).trim()); }
function forb() { const e = new Error('FORBIDDEN'); e.code = 'FORBIDDEN'; return e; }

async function resolveInteractionOccurrences(user, {
  companyId,
  interactionId,
  interactionType,
  occurredAt,
  sourceType,
  sourceMessageId,
  replay = false,
} = {}) {
  try {
    const occurrences = await import('../reminders/occurrence.js');
    const baseEvidence = {
      interactionId,
      interactionType,
      sourceType,
      sourceMessageId: sourceMessageId || null,
      replay,
    };
    occurrences.resolveOccurrencesForActivity({
      entityType: 'company',
      entityId: companyId,
      occurredAt,
      evidence: baseEvidence,
      resolvedBy: user?.userid || 'system:crm-interaction',
      evidenceScope: 'company_proxy',
    });
    const openOpportunityOccurrences = occurrences.listOpenOccurrencesForEntityType(
      'opportunity',
    );
    for (const occurrence of openOpportunityOccurrences) {
      let opportunity;
      try {
        opportunity = await getOpportunityById(occurrence.entityId);
      } catch {
        continue;
      }
      if (String(opportunity.companyId || '') !== String(companyId || '')) continue;
      if (!canSeeOpportunity(user, opportunity)) continue;
      try {
        occurrences.resolveOccurrencesForActivity({
          entityType: 'opportunity',
          entityId: occurrence.entityId,
          occurredAt,
          evidence: baseEvidence,
          resolvedBy: user?.userid || 'system:crm-interaction',
          evidenceScope: 'company_proxy',
        });
      } catch { /* one opportunity cannot block the others */ }
    }
  } catch { /* reminder resolution cannot hide a successful business write */ }
}

export async function searchCompanies(user, q, options = {}) {
  const scope = scopeFor(user);
  let companies = listOf(
    await rest('/rest/companies?limit=' + CAP, 'GET', undefined, options),
    'companies',
  );
  companies = filterByScope(scope, companies, c => c.id);
  const kw = String(q || '').trim();
  return companies.filter(c => !kw || String(c.name || '').includes(kw)).map(c => ({ id: c.id, name: c.name }));
}

async function grantScope(user, companyId) {
  try {
    const fs = await import('node:fs');
    const file = process.env.CRM_SCOPE_FILE || 'data/crm_scope.json';
    let map = {};
    try { map = JSON.parse(fs.readFileSync(file, 'utf8') || '{}'); } catch { map = {}; }
    const key = (user && user.userid) || '';
    if (!key) return;
    const arr = Array.isArray(map[key]) ? map[key] : [];
    if (!arr.includes(companyId)) arr.push(companyId);
    map[key] = arr;
    fs.writeFileSync(file, JSON.stringify(map));
  } catch { /* scope 写入失败不阻断创建，管理员可见 */ }
}

/** 新增单位（带当前用户权限）：admin/partner/sales/commerce 可建；同名去重；非管理员自动加入其可见范围。 */
export async function createCompany(user, name, opts = {}) {
  if (!user) throw forb();
  const role = user.roleCode;
  if (!['admin', 'partner', 'sales', 'commerce'].includes(role)) throw forb();
  const nm = String(name || '').trim();
  if (!nm) { const e = new Error('MISSING_NAME'); e.code = 'MISSING_REQUIRED'; throw e; }
  const operationKey = String(opts.operationKey || '').trim();
  const ownerMemberId = opts.ownerUserid ? memberIdOf(opts.ownerUserid) : null;
  const reconcile = async () => {
    if (!operationKey) return null;
    const existing = await findCrmRecordByRemoteOperationKey('company', operationKey);
    if (!existing) return null;
    if (String(existing.name || '').trim().toLowerCase() !== nm.toLowerCase()) {
      const conflict = new Error('OPERATION_KEY_CONFLICT');
      conflict.code = 'OPERATION_KEY_CONFLICT';
      throw conflict;
    }
    return existing;
  };
  if (operationKey) {
    await ensureCrmOperationField('company');
    const replayed = await reconcile();
    if (replayed) {
      // A process can die after the remote create but before the local scope
      // grant. The operation key is server-issued for this exact request, so
      // restore the creator's scope before returning the recovered record.
      if (!scopeFor(user).admin) await grantScope(user, replayed.id);
      if (!canAccessCompany(scopeFor(user), replayed.id)) {
        const e = new Error('该公司已存在但不在你的可见范围，请联系管理员授权');
        e.code = 'COMPANY_EXISTS_UNAUTHORIZED';
        throw e;
      }
      return {
        ok: true,
        id: replayed.id,
        name: replayed.name,
        reused: true,
        replayed: true,
        operationKey,
      };
    }
  }
  const scope = scopeFor(user);
  const comps = listOf(await rest('/rest/companies?limit=' + CAP), 'companies');
  const exist = comps.find(c => String(c.name || '').trim().toLowerCase() === nm.toLowerCase());
  if (exist) {
    if (!canAccessCompany(scope, exist.id)) { const e = new Error('该公司已存在但不在你的可见范围，请联系管理员授权'); e.code = 'COMPANY_EXISTS_UNAUTHORIZED'; throw e; }
    return { ok: true, id: exist.id, name: exist.name, reused: true };
  }
  let r;
  try {
    r = await rest('/rest/companies', 'POST', {
      name: nm,
      ...(ownerMemberId ? { accountOwnerId: ownerMemberId } : {}),
      ...(operationKey ? { botOperationKey: operationKey } : {}),
    });
  } catch (error) {
    const replayed = await reconcile();
    if (replayed) {
      if (!scope.admin) await grantScope(user, replayed.id);
      return {
        ok: true,
        id: replayed.id,
        name: replayed.name,
        reused: true,
        replayed: true,
        operationKey,
      };
    }
    throw error;
  }
  let id = idOf(r);
  if (!id && operationKey) {
    const replayed = await reconcile();
    if (replayed) {
      id = replayed.id;
      if (!scope.admin) await grantScope(user, id);
      return {
        ok: true,
        id,
        name: replayed.name,
        reused: true,
        replayed: true,
        operationKey,
      };
    }
  }
  if (!scope.admin) await grantScope(user, id);
  return {
    ok: true,
    id,
    name: nm,
    reused: false,
    replayed: false,
    ...(operationKey ? { operationKey } : {}),
  };
}

export async function listPeople(user, q, companyId, options = {}) {
  const scope = scopeFor(user);
  let list = listOf(
    await rest('/rest/people?limit=' + CAP, 'GET', undefined, options),
    'people',
  );
  list = filterByScope(scope, list, p => p.companyId);
  if (companyId) list = list.filter(p => p.companyId === companyId);
  const kw = String(q || '').trim();
  if (kw) list = list.filter(p => fmtName(p.name).includes(kw));
  return list.map(p => ({
    id: p.id,
    name: fmtName(p.name),
    jobTitle: p.jobTitle || '',
    companyId: p.companyId || null,
    phones: p.phones || null,
    emails: p.emails || null,
  }));
}
export async function listPeopleByCompany(user, companyId, options = {}) {
  return listPeople(user, '', companyId, options);
}

export async function createPerson(user, input) {
  const {
    name, companyId, jobTitle, phone, email, operationKey: rawOperationKey,
  } = input || {};
  if (!canDoAction(user, 'crm.write')) throw forb();
  if (!companyId) { const e = new Error('MISSING_COMPANY'); e.code = 'MISSING_REQUIRED'; throw e; }
  const nm = String(name || '').trim();
  if (!nm) { const e = new Error('MISSING_NAME'); e.code = 'MISSING_REQUIRED'; throw e; }
  const phoneValue = String(phone || '').trim();
  const emailValue = String(email || '').trim();
  const operationKey = String(rawOperationKey || '').trim();
  const normalizePerson = (person) => ({
    ok: true,
    id: person.id,
    name: person.name,
    companyId: person.companyId || null,
    jobTitle: person.jobTitle || '',
    phones: person.phones || null,
    emails: person.emails || null,
    replayed: true,
    ...(operationKey ? { operationKey } : {}),
  });
  const reconcile = async () => {
    if (!operationKey) return null;
    const existing = await findCrmRecordByRemoteOperationKey('person', operationKey);
    if (!existing) return null;
    if (
      String(existing.name || '').trim() !== nm
      || String(existing.companyId || '') !== String(companyId)
    ) {
      const conflict = new Error('OPERATION_KEY_CONFLICT');
      conflict.code = 'OPERATION_KEY_CONFLICT';
      throw conflict;
    }
    return existing;
  };
  if (operationKey) {
    await ensureCrmOperationField('person');
    const replayed = await reconcile();
    if (replayed) {
      // The remote person is uniquely bound to this operation and still matches
      // the requested name/company. Restore the company scope that may have been
      // lost when the process stopped before the local grant was durable.
      if (!canAccessCompany(scopeFor(user), companyId)) await grantScope(user, companyId);
      if (!canAccessCompany(scopeFor(user), companyId)) throw forb();
      return normalizePerson(replayed);
    }
  }
  const scope = scopeFor(user);
  if (!canAccessCompany(scope, companyId)) throw forb();
  const body = {
    name: { firstName: nm, lastName: '' },
    jobTitle: jobTitle || '',
    companyId,
    ...(phoneValue ? {
      phones: { primaryPhoneNumber: phoneValue, primaryPhoneCountryCode: 'CN', primaryPhoneCallingCode: '+86' },
    } : {}),
    ...(emailValue ? { emails: { primaryEmail: emailValue } } : {}),
    ...(operationKey ? { botOperationKey: operationKey } : {}),
  };
  let r;
  try {
    r = await rest('/rest/people', 'POST', body);
  } catch (error) {
    const replayed = await reconcile();
    if (replayed) return normalizePerson(replayed);
    throw error;
  }
  let id = idOf(r);
  if (!id && operationKey) {
    const replayed = await reconcile();
    if (replayed) {
      id = replayed.id;
      return normalizePerson(replayed);
    }
  }
  return {
    ok: true,
    id,
    ...(operationKey ? { operationKey, replayed: false } : {}),
  };
}

export async function getPerson(user, id) {
  if (!id) { const e = new Error('MISSING_ID'); e.code = 'MISSING_REQUIRED'; throw e; }
  const scope = scopeFor(user);
  const [ps, parts, ir] = await Promise.all([
    rest('/rest/people?limit=' + CAP), rest('/rest/interactionParticipants?limit=' + CAP).catch(() => ({})), rest('/rest/interactions?limit=' + CAP).catch(() => ({})),
  ]);
  const person = listOf(ps, 'people').find(p => p.id === id);
  if (!person) return null;
  if (!canAccessCompany(scope, person.companyId)) return null;
  const myParts = listOf(parts, 'interactionParticipants').filter(x => x.personId === id);
  const ids = new Set(myParts.map(x => x.interactionId));
  const interactions = listOf(ir, 'interactions').filter(x => ids.has(x.id));
  return { person: { id: person.id, name: fmtName(person.name), jobTitle: person.jobTitle || '', companyId: person.companyId || null }, interactions };
}

async function findInteractionByExternalKey(extKey) {
  if (!extKey) return null;
  try { const d = await rest('/rest/interactions?limit=' + CAP); return listOf(d, 'interactions').find(x => x.externalKey === extKey) || null; } catch { return null; }
}

export async function addInteractionParticipant(user, interactionId, p = {}) {
  const res = await rest('/rest/interactionParticipants', 'POST', {
    interactionId,
    ...(p.personId ? { personId: p.personId } : {}),
    nameSnapshot: p.nameSnapshot || '',
    titleSnapshot: p.titleSnapshot || '',
    companySnapshot: p.companySnapshot || '',
  });
  return { ok: true, id: idOf(res) };
}

export async function createInteraction(user, input) {  const { companyId, interactionType = '拜访', occurredAt, summary, needStatus, nextAction, nextContactAt, handlerUserId, sourceType = 'web', sourceMessageId, externalKey, requestId, participants = [] } = input || {};
  if (!canDoAction(user, 'crm.write')) throw forb();
  const scope = scopeFor(user);
  if (!companyId) { const e = new Error('MISSING_COMPANY'); e.code = 'MISSING_REQUIRED'; throw e; }
  if (!canAccessCompany(scope, companyId)) throw forb();
  const extKey = externalKey || requestId || '';
  if (extKey) {
    const existing = await findInteractionByExternalKey(extKey);
    if (existing) {
      await resolveInteractionOccurrences(user, {
        companyId,
        interactionId: existing.id,
        interactionType: existing.interactionType || interactionType,
        occurredAt: existing.occurredAt || occurredAt || new Date().toISOString(),
        sourceType: existing.sourceType || sourceType,
        sourceMessageId: existing.sourceMessageId || sourceMessageId,
        replay: true,
      });
      return { ok: true, id: existing.id, replayed: true };
    }
  }
  const at = occurredAt || new Date().toISOString();
  const name = `${interactionType}-${String(summary || '').slice(0, 20) || at}`;
  const body = { name, companyId, interactionType, occurredAt: at, summary: summary || '', needStatus: needStatus || '', sourceType,
    authorUserId: (user && user.userid) || '', ...(handlerUserId ? { handlerUserId } : {}), ...(nextAction ? { nextAction } : {}), ...(nextContactAt ? { nextContactAt } : {}), ...(sourceMessageId ? { sourceMessageId } : {}), ...(extKey ? { externalKey: extKey } : {}) };
  const created = await rest('/rest/interactions', 'POST', body);
  const id = idOf(created);
  const participantErrors = [];
  for (const p of participants) {
    if (globalThis.__BOT_TEST_PARTICIPANT_FAIL__ === true) {
      participantErrors.push('SIMULATED_PARTICIPANT_FAILURE');
      globalThis.__BOT_TEST_PARTICIPANT_FAIL__ = false;
      continue;
    }
    try { await rest('/rest/interactionParticipants', 'POST', { interactionId: id, ...(p.personId ? { personId: p.personId } : {}), nameSnapshot: p.nameSnapshot || '', titleSnapshot: p.titleSnapshot || '', companySnapshot: p.companySnapshot || '' }); }
    catch (e) { participantErrors.push(e.message); }
  }
  if (nextContactAt) { try { const m = await import('./reminders.js'); m.setReminder({ interactionId: id, ownerUserid: (user && user.userid) || '', title: name, dueAt: nextContactAt }); } catch (e) { /* 提醒可选，失败不影响业务记录 */ } }
  await resolveInteractionOccurrences(user, {
    companyId,
    interactionId: id,
    interactionType,
    occurredAt: at,
    sourceType,
    sourceMessageId,
  });
  if (participantErrors.length) return { ok: true, id, partial: true, participantErrors };
  return { ok: true, id };
}

export async function listInteractions(user, companyId, opts = {}) {
  const scope = scopeFor(user);
  let list = listOf(
    await rest('/rest/interactions?limit=' + CAP, 'GET', undefined, opts),
    'interactions',
  );
  list = filterByScope(scope, list, x => x.companyId);
  if (companyId) list = list.filter(x => x.companyId === companyId);
  const offset = Number(opts.offset || 0) || 0;
  const limit = Number(opts.limit || 0) || 0;
  if (offset || limit) return list.slice(offset, limit ? offset + limit : undefined);
  return list;
}

export async function getInteraction(user, id, options = {}) {
  if (!id) { const e = new Error('MISSING_ID'); e.code = 'MISSING_REQUIRED'; throw e; }
  const scope = scopeFor(user);
  let it = null;
  try {
    const d = await rest('/rest/interactions/' + encodeURIComponent(id), 'GET', undefined, options);
    it = (d && d.data && d.data.interaction) || (d && d.data) || d;
  } catch (error) {
    if (aborted(error, options)) throw error;
    const d = await rest('/rest/interactions?limit=' + CAP, 'GET', undefined, options);
    it = listOf(d, 'interactions').find(x => x.id === id) || null;
  }
  if (!it) return null;
  if (!canAccessCompany(scope, it.companyId)) return null;
  return it;
}

export async function listAccounts(user, q, options = {}) {
  const scope = scopeFor(user);
  const [accsR, memsR, csR, psR, osR] = await Promise.all([
    optionalRest('/rest/customerAccounts?limit=' + CAP, options),
    optionalRest('/rest/accountCompanyMemberships?limit=' + CAP, options),
    rest('/rest/companies?limit=' + CAP, 'GET', undefined, options),
    optionalRest('/rest/people?limit=' + CAP, options),
    optionalRest('/rest/opportunities?limit=' + CAP, options),
  ]);
  const accounts = listOf(accsR, 'customerAccounts'), memberships = listOf(memsR, 'accountCompanyMemberships');
  let companies = filterByScope(scope, listOf(csR, 'companies'), c => c.id);
  const people = filterByScope(scope, listOf(psR, 'people'), p => p.companyId);
  const opps = filterByScope(scope, listOf(osR, 'opportunities'), o => o.companyId);
  const pc = {}, oc = {};
  people.forEach(p => { if (p.companyId) pc[p.companyId] = (pc[p.companyId] || 0) + 1; });
  opps.forEach(o => { if (o.companyId) oc[o.companyId] = (oc[o.companyId] || 0) + 1; });
  const membersByAccount = {}; memberships.forEach(m => { (membersByAccount[m.accountId] = membersByAccount[m.accountId] || []).push(m); });
  const claimed = new Set(); const out = [];
  accounts.forEach(a => {
    const comps = (membersByAccount[a.id] || [])
      .map(m => companies.find(c => c.id === m.companyId))
      .filter(Boolean)
      .sort((left, right) => (
        String(left.name || '').localeCompare(String(right.name || ''), 'zh-CN')
        || String(left.id).localeCompare(String(right.id))
      ));
    if (!comps.length && !scope.admin) return;
    comps.forEach(c => claimed.add(c.id));
    const memberCompanies = comps.map(c => ({ id: c.id, name: c.name }));
    out.push({
      id: a.id,
      name: a.name,
      tags: a.tags ? String(a.tags).split(',').filter(Boolean) : [],
      kind: 'account',
      memberCount: memberCompanies.length,
      memberCompanyIds: memberCompanies.map(c => c.id),
      memberCompanies,
      memberNames: memberCompanies.map(c => c.name),
      contactCount: comps.reduce((s, c) => s + (pc[c.id] || 0), 0),
      opportunityCount: comps.reduce((s, c) => s + (oc[c.id] || 0), 0),
    });
  });
  companies.filter(c => !claimed.has(c.id)).forEach(c => {
    const memberCompanies = [{ id: c.id, name: c.name }];
    out.push({
      id: c.id,
      name: c.name,
      tags: [],
      kind: 'company',
      memberCount: 1,
      memberCompanyIds: [c.id],
      memberCompanies,
      memberNames: [c.name],
      contactCount: pc[c.id] || 0,
      opportunityCount: oc[c.id] || 0,
    });
  });
  const kw = String(q || '').trim();
  return kw ? out.filter(a => String(a.name || '').includes(kw) || (a.memberNames || []).some(n => String(n).includes(kw))) : out;
}

export async function getAccount(user, id, options = {}) {
  if (!id) { const e = new Error('MISSING_ID'); e.code = 'MISSING_REQUIRED'; throw e; }
  const scope = scopeFor(user);
  const [accsR, memsR, csR, psR, osR, irR] = await Promise.all([
    optionalRest('/rest/customerAccounts?limit=' + CAP, options),
    optionalRest('/rest/accountCompanyMemberships?limit=' + CAP, options),
    rest('/rest/companies?limit=' + CAP, 'GET', undefined, options),
    optionalRest('/rest/people?limit=' + CAP, options),
    optionalRest('/rest/opportunities?limit=' + CAP, options),
    optionalRest('/rest/interactions?limit=' + CAP, options),
  ]);
  const accounts = listOf(accsR, 'customerAccounts'), memberships = listOf(memsR, 'accountCompanyMemberships');
  const companies = listOf(csR, 'companies'), people = listOf(psR, 'people'), opps = listOf(osR, 'opportunities'), ints = listOf(irR, 'interactions');
  const acc = accounts.find(a => a.id === id);
  let memberCompanies = []; let accountInfo = null;
  if (acc) {
    memberCompanies = memberships.filter(m => m.accountId === id).map(m => companies.find(c => c.id === m.companyId)).filter(Boolean);
    memberCompanies = filterByScope(scope, memberCompanies, c => c.id);
    memberCompanies.sort((left, right) => (
      String(left.name || '').localeCompare(String(right.name || ''), 'zh-CN')
      || String(left.id).localeCompare(String(right.id))
    ));
    if (!memberCompanies.length && !scope.admin) return null;
    accountInfo = { id: acc.id, name: acc.name, tags: acc.tags ? String(acc.tags).split(',').filter(Boolean) : [], kind: 'account' };
  } else {
    const c = companies.find(x => x.id === id); if (!c) return null;
    if (!canAccessCompany(scope, c.id)) return null;
    memberCompanies = [c]; accountInfo = { id: c.id, name: c.name, tags: [], kind: 'company' };
  }
  const ids = new Set(memberCompanies.map(c => c.id));
  return { account: accountInfo, companies: memberCompanies, people: people.filter(p => ids.has(p.companyId)), opportunities: opps.filter(o => ids.has(o.companyId)), interactions: ints.filter(x => ids.has(x.companyId)) };
}

export async function createAccount(user, input) {
  if (!(user && user.roleCode === 'admin')) throw forb();
  const { name, tags } = input || {}; const nm = String(name || '').trim();
  if (!nm) { const e = new Error('MISSING_NAME'); e.code = 'MISSING_REQUIRED'; throw e; }
  const r = await rest('/rest/customerAccounts', 'POST', { name: nm, ...(tags ? { tags: Array.isArray(tags) ? tags.join(',') : String(tags) } : {}) });
  return { ok: true, id: idOf(r) };
}
export async function addAccountCompany(user, accountId, companyId, relationType) {
  if (!(user && user.roleCode === 'admin')) throw forb();
  if (!accountId || !companyId) { const e = new Error('MISSING_IDS'); e.code = 'MISSING_REQUIRED'; throw e; }
  // 归组唯一性：一个单位在同一期间只归属一个客户分组
  const mems = listOf(await rest('/rest/accountCompanyMemberships?limit=' + CAP), 'accountCompanyMemberships');
  const same = mems.find(m => m.companyId === companyId && m.accountId === accountId);
  if (same) return { ok: true, id: same.id, replayed: true };
  const other = mems.find(m => m.companyId === companyId && m.accountId !== accountId);
  if (other) { const e = new Error('该单位已归属其他客户分组，需先拆分/迁移'); e.code = 'CONFLICT'; throw e; }
  const r = await rest('/rest/accountCompanyMemberships', 'POST', { name: 'member-' + String(companyId).slice(0, 8), accountId, companyId, ...(relationType ? { relationType } : {}) });
  return { ok: true, id: idOf(r) };
}

export async function findOpportunityContactLink(user, input) {
  const { opportunityId, personId, contactRole } = input || {};
  if (!canDoAction(user, 'opportunity.manage')) throw forb();
  if (!opportunityId || !personId) {
    const e = new Error('MISSING_IDS');
    e.code = 'MISSING_REQUIRED';
    throw e;
  }
  const linksR = await rest('/rest/opportunityContacts?limit=' + CAP);
  const same = listOf(linksR, 'opportunityContacts').find(
    (link) => link.opportunityId === opportunityId
      && link.personId === personId
      && String(link.contactRole || '') === String(contactRole || ''),
  );
  return same
    ? { ok: true, id: idOf(same), replayed: true }
    : { ok: true, id: null, replayed: false };
}

/**
 * Link two IDs that were already resolved by a trusted server-side workflow.
 * The caller must keep the operation record that binds both IDs to one actor,
 * tenant and conversation. This path still requires opportunity.manage and
 * fails closed when the remote link list cannot be read.
 */
export async function linkVerifiedOpportunityContact(user, input) {
  const { opportunityId, personId, contactRole, isPrimary, source } = input || {};
  if (!canDoAction(user, 'opportunity.manage')) throw forb();
  if (!opportunityId || !personId) {
    const e = new Error('MISSING_IDS');
    e.code = 'MISSING_REQUIRED';
    throw e;
  }
  const existing = await findOpportunityContactLink(user, {
    opportunityId,
    personId,
    contactRole,
  });
  if (existing.id) return existing;
  const r = await rest('/rest/opportunityContacts', 'POST', {
    name: 'oc-' + String(personId).slice(0, 8),
    opportunityId,
    personId,
    ...(contactRole ? { contactRole } : {}),
    ...(isPrimary !== undefined ? { isPrimary } : {}),
    ...(source ? { source } : {}),
  });
  return { ok: true, id: idOf(r) };
}

export async function linkOpportunityContact(user, input) {
  const { opportunityId, personId, contactRole, isPrimary, source } = input || {};
  if (!canDoAction(user, 'opportunity.manage')) throw forb();
  const scope = scopeFor(user);
  if (!opportunityId || !personId) { const e = new Error('MISSING_IDS'); e.code = 'MISSING_REQUIRED'; throw e; }
  const [oppsR, pplR] = await Promise.all([
    rest('/rest/opportunities?limit=' + CAP), rest('/rest/people?limit=' + CAP),
  ]);
  const o = listOf(oppsR, 'opportunities').find(x => x.id === opportunityId);
  const p = listOf(pplR, 'people').find(x => x.id === personId);
  if (!o || !p) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
  if (!o.companyId || !p.companyId || String(o.companyId) !== String(p.companyId)) {
    const e = new Error('CONTACT_NOT_IN_CUSTOMER');
    e.code = 'CONTACT_NOT_IN_CUSTOMER';
    throw e;
  }
  if (!canSeeOpportunity(user, o)
      || !canAccessCompany(scope, o.companyId)
      || !canAccessCompany(scope, p.companyId)) throw forb();
  return linkVerifiedOpportunityContact(user, input);
}

export async function listOpportunityContacts(user, opportunityId) {
  const scope = scopeFor(user);
  const [linksR, oppsR, pplR] = await Promise.all([
    rest('/rest/opportunityContacts?limit=' + CAP).catch(() => ({})), rest('/rest/opportunities?limit=' + CAP), rest('/rest/people?limit=' + CAP),
  ]);
  let links = listOf(linksR, 'opportunityContacts');
  if (opportunityId) {
    if (!canSeeOpportunity(user, { id: opportunityId })) throw forb();
    links = links.filter(l => l.opportunityId === opportunityId);
  }
  const opps = listOf(oppsR, 'opportunities'), ppl = listOf(pplR, 'people');
  return links.filter(l => {
    const o = opps.find(x => x.id === l.opportunityId); const p = ppl.find(x => x.id === l.personId);
    if (!o || !p) return scope.admin;
    return canSeeOpportunity(user, o)
      && canAccessCompany(scope, o.companyId)
      && canAccessCompany(scope, p.companyId);
  }).map(l => ({ id: l.id, opportunityId: l.opportunityId, personId: l.personId, contactRole: l.contactRole || '', isPrimary: !!l.isPrimary, source: l.source || '' }));
}

export async function removeOpportunityContact(user, id) {
  if (!id) { const e = new Error('MISSING_ID'); e.code = 'MISSING_REQUIRED'; throw e; }
  const scope = scopeFor(user);
  const links = listOf(await rest('/rest/opportunityContacts?limit=' + CAP), 'opportunityContacts');
  const l = links.find(x => x.id === id);
  if (!l) return { ok: false, code: 'NOT_FOUND' };
  if (!canSeeOpportunity(user, { id: l.opportunityId })) throw forb();
  if (!scope.admin) {
    const [oppsR, pplR] = await Promise.all([rest('/rest/opportunities?limit=' + CAP), rest('/rest/people?limit=' + CAP)]);
    const o = listOf(oppsR, 'opportunities').find(x => x.id === l.opportunityId); const p = listOf(pplR, 'people').find(x => x.id === l.personId);
    if (!o || !p || !canAccessCompany(scope, o.companyId) || !canAccessCompany(scope, p.companyId)) throw forb();
  }
  await rest('/rest/opportunityContacts/' + encodeURIComponent(id), 'DELETE');
  return { ok: true };
}

export async function removeAccountCompany(user, accountId, companyId) {
  if (!(user && user.roleCode === 'admin')) throw forb();
  if (!accountId || !companyId) { const e = new Error('MISSING_IDS'); e.code = 'MISSING_REQUIRED'; throw e; }
  const mems = listOf(await rest('/rest/accountCompanyMemberships?limit=' + CAP), 'accountCompanyMemberships');
  const m = mems.find(x => x.accountId === accountId && x.companyId === companyId);
  if (!m) return { ok: false, code: 'NOT_FOUND' };
  await rest('/rest/accountCompanyMemberships/' + encodeURIComponent(m.id), 'DELETE');
  return { ok: true, removed: m.id };
}

export async function auditOrphans(user) {
  if (!(user && user.roleCode === 'admin')) throw forb();
  const [cs, ints, parts, pep] = await Promise.all([
    rest('/rest/companies?limit=' + CAP), rest('/rest/interactions?limit=' + CAP),
    rest('/rest/interactionParticipants?limit=' + CAP).catch(() => ({})), rest('/rest/people?limit=' + CAP).catch(() => ({})),
  ]);
  const comps = listOf(cs, 'companies'); const cset = new Set(comps.map(c => c.id));
  const interactions = listOf(ints, 'interactions'); const people = listOf(pep, 'people'); const pset = new Set(people.map(p => p.id));
  const parts2 = listOf(parts, 'interactionParticipants');
  const missingCompany = interactions.filter(x => !x.companyId || !cset.has(x.companyId)).map(x => ({ id: x.id, summary: x.summary || '', companyId: x.companyId || null }));
  const missingPerson = parts2.filter(p => p.personId && !pset.has(p.personId)).map(p => ({ id: p.id, interactionId: p.interactionId, personId: p.personId }));
  const withoutPerson = parts2.filter(p => !p.personId).length;
  return { interactionsTotal: interactions.length, missingCompany, participantsWithoutPerson: withoutPerson, missingPerson };
}

export async function counts() {
  const ir = await rest('/rest/interactions?limit=1'); const op = await rest('/rest/opportunities?limit=1'); const pe = await rest('/rest/people?limit=1');
  return { interactions: ir.totalCount, opportunities: op.totalCount, people: pe.totalCount };
}
