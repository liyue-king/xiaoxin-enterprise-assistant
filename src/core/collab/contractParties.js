/**
 * Contract signing-party lookup.
 *
 * The system keeps two related but distinct identities:
 * - cust_entities.id is the local customer workspace ID.
 * - Twenty company/account IDs are the stable IDs compared by the project
 *   implementation gate.
 *
 * This service never infers a relationship from names or row counts. It only
 * returns local entities and relationships that were explicitly bound to the
 * customer. When a stable company cannot be resolved, the caller receives an
 * empty or partial list with dependency codes.
 */
import { canDoAction } from '../authz.js';
import { getAccount } from '../crm/interactions.js';
import { getCustomerWorkspace } from './customerWorkspace.js';

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

const DEPENDENCIES = Object.freeze({
  COMPANY_BINDING_REQUIRED: 'STABLE_COMPANY_BINDING_REQUIRED_FOR_PROJECT_GATE',
  CREDIT_CODE_MISSING: 'SIGNING_ENTITY_CREDIT_CODE_MISSING',
  COMPANY_NOT_REGISTERED: 'CRM_COMPANY_NOT_REGISTERED',
  COMPANY_METADATA_UNAVAILABLE: 'STABLE_COMPANY_METADATA_UNAVAILABLE',
  SOURCE_NOT_ACCESSIBLE: 'CONTRACT_PARTY_SOURCE_NOT_ACCESSIBLE',
  SOURCE_UNAVAILABLE: 'UPSTREAM_CONTRACT_PARTY_SOURCE_UNAVAILABLE',
  SELECTED_NOT_ACCESSIBLE: 'SELECTED_CONTRACT_PARTY_NOT_ACCESSIBLE',
});

function ok(extra = {}) {
  return { ok: true, ...extra };
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function text(value) {
  return String(value ?? '').trim();
}

function positiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

function canAccessContractParties(user) {
  if (!user?.userid) return false;
  return Number(user.level || 0) >= 100
    || canDoAction(user, 'finance.view')
    || canDoAction(user, 'finance.record');
}

function addDependency(target, code) {
  const value = text(code);
  if (value) target.add(value);
}

function creditCodeOf(company) {
  return text(
    company?.creditCode
      ?? company?.credit_code
      ?? company?.unifiedSocialCreditCode
      ?? company?.unified_social_credit_code
      ?? company?.taxId
      ?? company?.tax_id,
  ) || null;
}

function partyFromLocalEntity(entity, customer) {
  const entityId = text(entity?.id);
  if (!entityId) return null;
  const dependencies = [];
  if (!text(entity.credit_code)) dependencies.push(DEPENDENCIES.CREDIT_CODE_MISSING);
  dependencies.push(DEPENDENCIES.COMPANY_BINDING_REQUIRED);
  return {
    entityId,
    localEntityId: entityId,
    customerId: text(customer?.id) || null,
    customerName: text(customer?.name) || null,
    companyId: null,
    accountId: null,
    fullName: text(entity.full_name) || text(customer?.name),
    creditCode: text(entity.credit_code) || null,
    identitySource: 'local_customer_entity',
    gateCompatible: false,
    dependencyCodes: dependencies,
  };
}

function partyFromBoundEntity(binding, customer) {
  const entityId = text(binding?.objectId ?? binding?.object_id);
  if (!entityId) return null;
  return {
    entityId,
    localEntityId: null,
    customerId: text(customer?.id) || null,
    customerName: text(customer?.name) || null,
    companyId: null,
    accountId: null,
    fullName: text(customer?.name) || entityId,
    creditCode: null,
    identitySource: 'customer_entity_binding',
    gateCompatible: false,
    dependencyCodes: [
      DEPENDENCIES.COMPANY_BINDING_REQUIRED,
      DEPENDENCIES.CREDIT_CODE_MISSING,
    ],
  };
}

function partyFromCompany(company, {
  account = null,
  sourceType,
  sourceId,
  fallbackCustomerId = null,
  fallbackCustomerName = null,
  projectCompanyId = null,
} = {}) {
  const companyId = text(company?.id);
  if (!companyId) return null;
  const accountId = account?.kind === 'account' ? text(account.id) || null : null;
  const customerId = accountId || fallbackCustomerId || companyId;
  const customerName = text(account?.name)
    || fallbackCustomerName
    || text(company?.name)
    || companyId;
  const creditCode = creditCodeOf(company);
  const dependencies = [];
  if (!creditCode) dependencies.push(DEPENDENCIES.CREDIT_CODE_MISSING);
  return {
    entityId: companyId,
    localEntityId: null,
    customerId,
    customerName,
    companyId,
    accountId,
    fullName: text(company?.name) || customerName,
    creditCode,
    identitySource: sourceType,
    sourceId: text(sourceId) || companyId,
    gateCompatible: !projectCompanyId || companyId === text(projectCompanyId),
    dependencyCodes: dependencies,
  };
}

function partyFromBindingFallback({
  sourceType,
  sourceId,
  fallbackCustomerId,
  fallbackCustomerName,
  projectCompanyId,
}) {
  const entityId = text(sourceId);
  const customerId = text(fallbackCustomerId);
  const customerName = text(fallbackCustomerName);
  if (!entityId || !customerId || !customerName) return null;
  const isCompany = sourceType === 'company';
  return {
    entityId,
    localEntityId: null,
    customerId,
    customerName,
    companyId: isCompany ? entityId : null,
    accountId: isCompany ? null : entityId,
    fullName: customerName,
    creditCode: null,
    identitySource: isCompany
      ? 'customer_company_binding'
      : 'customer_account_binding',
    sourceId: entityId,
    gateCompatible: isCompany && (!projectCompanyId || entityId === text(projectCompanyId)),
    dependencyCodes: [
      DEPENDENCIES.COMPANY_METADATA_UNAVAILABLE,
      DEPENDENCIES.CREDIT_CODE_MISSING,
      ...(!isCompany ? [DEPENDENCIES.COMPANY_NOT_REGISTERED] : []),
    ],
  };
}

function mergeParty(partiesById, party) {
  if (!party?.entityId) return;
  const existing = partiesById.get(party.entityId);
  if (!existing) {
    partiesById.set(party.entityId, {
      ...party,
      dependencyCodes: [...new Set(party.dependencyCodes || [])],
      sourceTypes: [party.identitySource].filter(Boolean),
    });
    return;
  }
  const preferIncoming = existing.identitySource === 'local_customer_entity'
    && party.identitySource !== 'local_customer_entity';
  const preferred = preferIncoming ? { ...existing, ...party } : existing;
  partiesById.set(party.entityId, {
    ...preferred,
    fullName: preferred.fullName || existing.fullName || party.fullName,
    creditCode: preferred.creditCode || existing.creditCode || party.creditCode,
    gateCompatible: existing.gateCompatible === true || party.gateCompatible === true,
    dependencyCodes: [...new Set([
      ...(existing.dependencyCodes || []),
      ...(party.dependencyCodes || []),
    ])].filter((code) => (
      existing.gateCompatible !== true && party.gateCompatible !== true
        ? true
        : code !== DEPENDENCIES.COMPANY_BINDING_REQUIRED
    )),
    sourceTypes: [...new Set([
      ...(existing.sourceTypes || []),
      ...(party.sourceTypes || [party.identitySource]),
    ].filter(Boolean))],
  });
}

function normalizeResolvedCompanies(resolved) {
  if (Array.isArray(resolved)) return { account: null, companies: resolved };
  const companies = Array.isArray(resolved?.companies)
    ? resolved.companies
    : resolved?.company
      ? [resolved.company]
      : [];
  return {
    account: resolved?.account || null,
    companies,
  };
}

async function collectStableParties({
  user,
  sourceType,
  sourceId,
  resolveAccount,
  resolverCache,
  partiesById,
  dependencies,
  fallbackCustomerId = null,
  fallbackCustomerName = null,
  projectCompanyId = null,
}) {
  const id = text(sourceId);
  if (!id) return { attempted: false, found: false };
  const normalizedSourceType = sourceType === 'company' ? 'company' : 'account';
  const cacheKey = `${normalizedSourceType}:${id}`;
  let resolution = resolverCache.get(cacheKey);
  if (!resolution) {
    try {
      const resolved = await resolveAccount(user, id);
      resolution = {
        ok: true,
        account: resolved?.account || null,
        companies: normalizeResolvedCompanies(resolved).companies,
      };
      resolverCache.set(cacheKey, resolution);
    } catch {
      resolution = {
        ok: false,
        account: null,
        companies: [],
      };
      resolverCache.set(cacheKey, resolution);
      addDependency(dependencies, DEPENDENCIES.SOURCE_UNAVAILABLE);
    }
  }
  if (!resolution.ok) {
    const fallback = fallbackCustomerId && fallbackCustomerName
      ? partyFromBindingFallback({
        sourceType: normalizedSourceType,
        sourceId: id,
        fallbackCustomerId,
        fallbackCustomerName,
        projectCompanyId,
      })
      : null;
    if (fallback) {
      mergeParty(partiesById, fallback);
      addDependency(dependencies, DEPENDENCIES.COMPANY_METADATA_UNAVAILABLE);
      addDependency(dependencies, DEPENDENCIES.CREDIT_CODE_MISSING);
      if (normalizedSourceType !== 'company') {
        addDependency(dependencies, DEPENDENCIES.COMPANY_NOT_REGISTERED);
      }
      return { attempted: true, found: true };
    }
    return { attempted: true, found: false };
  }

  const account = resolution.account || null;
  let found = false;
  for (const company of resolution.companies) {
    const party = partyFromCompany(company, {
      account,
      sourceType: normalizedSourceType === 'company'
        ? 'crm_company'
        : 'crm_account_company',
      sourceId: id,
      fallbackCustomerId,
      fallbackCustomerName,
      projectCompanyId,
    });
    if (!party) continue;
    found = true;
    mergeParty(partiesById, party);
  }
  if (!found && fallbackCustomerId && fallbackCustomerName) {
    const fallback = partyFromBindingFallback({
      sourceType: normalizedSourceType,
      sourceId: id,
      fallbackCustomerId,
      fallbackCustomerName,
      projectCompanyId,
    });
    if (fallback) {
      found = true;
      mergeParty(partiesById, fallback);
      addDependency(dependencies, DEPENDENCIES.COMPANY_METADATA_UNAVAILABLE);
      addDependency(dependencies, DEPENDENCIES.CREDIT_CODE_MISSING);
      if (normalizedSourceType !== 'company') {
        addDependency(dependencies, DEPENDENCIES.COMPANY_NOT_REGISTERED);
      }
    }
  }
  if (!found) addDependency(dependencies, DEPENDENCIES.COMPANY_NOT_REGISTERED);
  return { attempted: true, found };
}

async function collectLocalCustomerParties({
  user,
  customerId,
  resolveAccount,
  resolverCache,
  projectCompanyId,
}) {
  const workspace = getCustomerWorkspace(user, customerId);
  if (!workspace.ok) return workspace;

  const partiesById = new Map();
  const dependencies = new Set();
  const localEntityIds = new Set();
  for (const entity of workspace.entities || []) {
    const party = partyFromLocalEntity(entity, workspace.customer);
    if (!party) continue;
    localEntityIds.add(party.localEntityId);
    mergeParty(partiesById, party);
    for (const code of party.dependencyCodes || []) addDependency(dependencies, code);
  }

  for (const binding of workspace.bindings || []) {
    const objectType = text(binding.objectType ?? binding.object_type).toLowerCase();
    const objectId = text(binding.objectId ?? binding.object_id);
    if (!objectId) continue;
    if (objectType === 'entity' && !localEntityIds.has(objectId)) {
      const party = partyFromBoundEntity(binding, workspace.customer);
      if (party) {
        mergeParty(partiesById, party);
        for (const code of party.dependencyCodes || []) addDependency(dependencies, code);
      }
      continue;
    }
    if (objectType !== 'company' && objectType !== 'account') continue;
    await collectStableParties({
      user,
      sourceType: objectType,
      sourceId: objectId,
      resolveAccount,
      resolverCache,
      partiesById,
      dependencies,
      fallbackCustomerId: workspace.customer.id,
      fallbackCustomerName: workspace.customer.name,
      projectCompanyId,
    });
  }

  return {
    ok: true,
    customer: workspace.customer,
    partiesById,
    dependencies,
  };
}

function partySearchText(party) {
  return [
    party.entityId,
    party.fullName,
    party.creditCode,
    party.customerId,
    party.customerName,
    party.companyId,
    party.accountId,
  ].filter(Boolean).join('\n').toLowerCase();
}

/**
 * Return signing parties visible to the user.
 *
 * @param user authenticated user
 * @param input {customerId,companyId,accountId,projectCompanyId,q,page,pageSize,selectedEntityId}
 * @param options resolveAccount(user,id) is injectable for isolated tests
 */
export async function listContractParties(user, input = {}, options = {}) {
  if (!canAccessContractParties(user)) {
    return fail('FORBIDDEN', '当前岗位无权查看合同签约主体');
  }

  const resolveAccount = typeof options.resolveAccount === 'function'
    ? options.resolveAccount
    : getAccount;
  const resolverCache = new Map();
  const partiesById = new Map();
  const dependencies = new Set();
  const customerId = text(input.customerId);
  const companyId = text(input.companyId);
  const accountId = text(input.accountId);
  const projectCompanyId = text(input.projectCompanyId) || null;
  let sourceAttempted = Boolean(customerId || companyId || accountId || projectCompanyId);

  if (customerId) {
    const local = await collectLocalCustomerParties({
      user,
      customerId,
      resolveAccount,
      resolverCache,
      projectCompanyId,
    });
    if (local.ok) {
      for (const party of local.partiesById.values()) mergeParty(partiesById, party);
      for (const code of local.dependencies) addDependency(dependencies, code);
    } else if (local.code !== 'NOT_FOUND') {
      return local;
    } else {
      // Stable company/account IDs are also accepted in customerId by callers
      // that use the CRM account picker as the customer context.
      await collectStableParties({
        user,
        sourceType: 'account',
        sourceId: customerId,
        resolveAccount,
        resolverCache,
        partiesById,
        dependencies,
        fallbackCustomerId: customerId,
        projectCompanyId,
      });
    }
  }

  if (accountId) {
    await collectStableParties({
      user,
      sourceType: 'account',
      sourceId: accountId,
      resolveAccount,
      resolverCache,
      partiesById,
      dependencies,
      fallbackCustomerId: accountId,
      projectCompanyId,
    });
  }
  if (companyId) {
    await collectStableParties({
      user,
      sourceType: 'company',
      sourceId: companyId,
      resolveAccount,
      resolverCache,
      partiesById,
      dependencies,
      fallbackCustomerId: companyId,
      projectCompanyId,
    });
  }
  if (projectCompanyId && projectCompanyId !== companyId) {
    await collectStableParties({
      user,
      sourceType: 'company',
      sourceId: projectCompanyId,
      resolveAccount,
      resolverCache,
      partiesById,
      dependencies,
      fallbackCustomerId: customerId || accountId || null,
      projectCompanyId,
    });
  }

  if (!sourceAttempted) {
    return fail('CONTRACT_CUSTOMER_REQUIRED', '请先选择客户或稳定公司/账户');
  }
  if (partiesById.size === 0 && !dependencies.has(DEPENDENCIES.COMPANY_NOT_REGISTERED)) {
    addDependency(dependencies, DEPENDENCIES.SOURCE_NOT_ACCESSIBLE);
  }

  const allParties = [...partiesById.values()];
  if (allParties.some((party) => party.gateCompatible === true)) {
    dependencies.delete(DEPENDENCIES.COMPANY_BINDING_REQUIRED);
  }
  const query = text(input.q).toLowerCase();
  const filtered = query
    ? allParties.filter((party) => partySearchText(party).includes(query))
    : allParties;
  const page = positiveInteger(input.page, DEFAULT_PAGE);
  const pageSize = positiveInteger(input.pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const offset = (page - 1) * pageSize;
  const selectedEntityId = text(input.selectedEntityId);
  const selected = selectedEntityId
    ? allParties.find((party) => party.entityId === selectedEntityId) || null
    : null;
  if (selectedEntityId && !selected) {
    addDependency(dependencies, DEPENDENCIES.SELECTED_NOT_ACCESSIBLE);
  }

  return ok({
    items: filtered.slice(offset, offset + pageSize),
    page,
    pageSize,
    total: filtered.length,
    pageCount: Math.ceil(filtered.length / pageSize),
    hasMore: offset + pageSize < filtered.length,
    selectedEntityId: selectedEntityId || null,
    selected,
    dependencyCodes: [...dependencies].sort(),
  });
}

/**
 * Validate a submitted entityId against the same object-scoped lookup used by
 * the picker. The project company ID, when present, remains authoritative for
 * the implementation gate.
 */
export async function validateContractPartySelection(user, input = {}, options = {}) {
  const entityId = text(input.entityId);
  if (!entityId) {
    return fail('CONTRACT_PARTY_REQUIRED', '请选择客户签约主体');
  }
  const result = await listContractParties(user, {
    customerId: input.customerId,
    companyId: input.companyId,
    accountId: input.accountId,
    projectCompanyId: input.projectCompanyId,
    selectedEntityId: entityId,
    q: '',
    page: 1,
    pageSize: MAX_PAGE_SIZE,
  }, options);
  if (!result.ok) return result;
  if (!result.selected) {
    return fail(
      'INVALID_CONTRACT_PARTY',
      '所选签约主体不属于当前客户/公司，或当前账号无权使用',
      { dependencyCodes: result.dependencyCodes },
    );
  }
  const projectCompanyId = text(input.projectCompanyId);
  if (projectCompanyId && result.selected.entityId !== projectCompanyId) {
    return fail(
      'CONTRACT_SCOPE_MISMATCH',
      '合同签约主体必须与项目客户主体一致',
      {
        projectCompanyId,
        selectedEntityId: result.selected.entityId,
      },
    );
  }
  return ok({
    party: result.selected,
    dependencyCodes: result.dependencyCodes,
  });
}

export const CONTRACT_PARTY_DEPENDENCIES = DEPENDENCIES;
