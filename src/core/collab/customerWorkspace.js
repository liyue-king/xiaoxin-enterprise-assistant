/**
 * Customer 360 workspace extensions.
 *
 * Existing customer, entity, contact and visit services remain the source of
 * truth. This module adds the missing versioned maintenance surface without
 * changing their historical behaviour:
 * - stable object bindings (company/account/entity)
 * - customer owner and collaborator management
 * - contact email, primary marker, detach/reattach and revision
 * - append-only owner, field and contact history
 * - request-id idempotency for every write
 */
import { createHash } from 'node:crypto';
import {
  canDoAction,
  identityEntry,
} from '../authz.js';
import {
  getAccount as getAuthorizedCrmAccount,
  listAccounts as listAuthorizedCrmAccounts,
} from '../crm/interactions.js';
import {
  canAccessCompany,
  scopeFor,
} from '../crm/permissions.js';
import { ensureCollab, uid, nowSql } from './schema.js';
import { createIntakeDraft } from './opportunityIntake.js';
import { objectAdminUserForCustomer } from './visibility.js';
import { hasTestDataMarker } from './testData.js';

const DEFAULT_TENANT = 'demo';
const STABLE_OBJECT_TYPES = new Set(['company', 'account', 'entity']);
const PROJECTABLE_CRM_TYPES = new Set(['company', 'account']);
const GLOBAL_ROLES = new Set(['admin', 'commerce']);
const CONTACT_STATUSES = new Set(['ACTIVE', 'DETACHED']);

function ok(extra = {}) {
  return { ok: true, ...extra };
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function tenantOf(user) {
  return String(user?.tenantId || user?.tenant || DEFAULT_TENANT);
}

function roleOf(user) {
  return String(user?.roleCode || user?.role || '');
}

function isGlobal(user) {
  return Number(user?.level || 0) >= 100 || GLOBAL_ROLES.has(roleOf(user));
}

function requireUser(user) {
  if (!user?.userid) return fail('UNAUTHORIZED', '缺少已认证用户身份');
  return null;
}

function requireWriter(user, customer = null) {
  const authError = requireUser(user);
  if (authError) return authError;
  if (!canDoAction(user, 'crm.write')
    && !(customer && objectAdminUserForCustomer(user, customer.id).objectAdmin === true)) {
    return fail('FORBIDDEN', '当前岗位无权维护客户资料');
  }
  return null;
}

function text(value, max = 500) {
  const result = String(value ?? '').trim();
  if (!result) return null;
  if (result.length > max) {
    const error = new Error(`字段不能超过${max}个字符`);
    error.code = 'FIELD_TOO_LONG';
    throw error;
  }
  return result;
}

function optionalDate(value) {
  if (value == null || value === '') return null;
  const parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed)) {
    const error = new Error('日期格式无效');
    error.code = 'INVALID_DATE';
    throw error;
  }
  return new Date(parsed).toISOString();
}

function integer(value, { field = 'revision', min = 1 } = {}) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    const error = new Error(`${field} 必须是大于等于 ${min} 的整数`);
    error.code = field === 'revision' ? 'REVISION_REQUIRED' : 'INVALID_INTEGER';
    throw error;
  }
  return parsed;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function payloadHash(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function sameOwner(user, ownerUserid) {
  const owner = String(ownerUserid || '').trim();
  if (!owner) return false;
  if (owner === String(user?.userid || '')) return true;
  if (owner === String(user?.name || '')) return true;
  const identity = identityEntry(owner);
  return Boolean(identity && String(identity.userid || '') === String(user?.userid || ''));
}

export function ensureCustomerWorkspaceSchema() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_workspace_meta (
      customer_id TEXT PRIMARY KEY,
      industry TEXT,
      region TEXT,
      next_followup_at TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customer_stable_bindings (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      object_type TEXT NOT NULL,
      object_id TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(object_type, object_id),
      UNIQUE(customer_id, object_type, object_id)
    );
    CREATE INDEX IF NOT EXISTS idx_customer_stable_binding_customer
      ON customer_stable_bindings(customer_id, object_type);

    CREATE TABLE IF NOT EXISTS customer_collaborators (
      customer_id TEXT NOT NULL,
      userid TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'collaborator',
      added_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(customer_id, userid, role)
    );

    CREATE TABLE IF NOT EXISTS customer_profiles_history (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      actor_userid TEXT NOT NULL,
      change_type TEXT NOT NULL,
      diff_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customer_profiles_history
      ON customer_profiles_history(customer_id, created_at);

    CREATE TABLE IF NOT EXISTS customer_owner_history (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      from_owner_userid TEXT,
      to_owner_userid TEXT NOT NULL,
      actor_userid TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customer_owner_history
      ON customer_owner_history(customer_id, created_at);

    CREATE TABLE IF NOT EXISTS customer_contact_meta (
      contact_id TEXT PRIMARY KEY,
      email TEXT,
      is_primary INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      previous_entity_id TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customer_contact_meta_status
      ON customer_contact_meta(status, is_primary);

    CREATE TABLE IF NOT EXISTS customer_contact_history (
      id TEXT PRIMARY KEY,
      contact_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      actor_userid TEXT NOT NULL,
      action TEXT NOT NULL,
      diff_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customer_contact_history
      ON customer_contact_history(contact_id, created_at);

    CREATE TABLE IF NOT EXISTS customer_workspace_actions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      actor_userid TEXT NOT NULL,
      request_id TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, actor_userid, request_id)
    );
  `);
  return db;
}

function projectionObjectKey(objectType, objectId) {
  return createHash('sha256')
    .update(`${DEFAULT_TENANT}\0${objectType}\0${objectId}`)
    .digest('hex')
    .slice(0, 32);
}

function projectedCustomerId(objectType, objectId) {
  return `cwp-customer-${objectType}-${projectionObjectKey(objectType, objectId)}`;
}

function projectedEntityId(companyId) {
  return `cwp-entity-company-${projectionObjectKey('company', companyId)}`;
}

function bindingForObject(db, objectType, objectId) {
  return db.prepare(
    `SELECT * FROM customer_stable_bindings
     WHERE object_type=? AND object_id=?`,
  ).get(String(objectType), String(objectId)) || null;
}

function bindingRowsForCustomer(db, customerId) {
  return db.prepare(
    `SELECT * FROM customer_stable_bindings
     WHERE customer_id=? ORDER BY object_type,object_id`,
  ).all(String(customerId));
}

function stableMemberCompanies(db, customerId, bindings = null) {
  const rows = bindings || bindingRowsForCustomer(db, customerId);
  const companyBindings = rows.filter((row) => row.object_type === 'company');
  const entities = db.prepare(
    'SELECT * FROM cust_entities WHERE customer_id=? ORDER BY created_at,id',
  ).all(String(customerId));
  return companyBindings.map((binding) => {
    const stableEntityId = projectedEntityId(binding.object_id);
    const projectedEntity = entities.find((entity) => entity.id === stableEntityId);
    const singleEntityFallback = companyBindings.length === 1 && entities.length === 1
      ? entities[0]
      : null;
    const entity = projectedEntity || singleEntityFallback;
    return {
      id: String(binding.object_id),
      name: entity?.full_name || String(binding.object_id),
      customerId: String(customerId),
      entityId: entity?.id || null,
    };
  });
}

function insertStableBinding(db, {
  customerId,
  objectType,
  objectId,
  timestamp,
  actor,
}) {
  const existing = bindingForObject(db, objectType, objectId);
  if (existing) return existing;
  db.prepare(
    `INSERT INTO customer_stable_bindings
      (id,customer_id,object_type,object_id,created_by,created_at)
     VALUES (?,?,?,?,?,?)`,
  ).run(
    uid('cwbind'),
    String(customerId),
    String(objectType),
    String(objectId),
    String(actor || 'system:crm-projection'),
    timestamp,
  );
  return bindingForObject(db, objectType, objectId);
}

function ensureProjectedCompanyEntity(db, {
  customerId,
  companyId,
  companyName,
  timestamp,
  actor,
}) {
  const existingBinding = bindingForObject(db, 'company', companyId);
  if (existingBinding && existingBinding.customer_id !== customerId) {
    return {
      conflict: true,
      binding: existingBinding,
      entity: null,
    };
  }
  const stableId = projectedEntityId(companyId);
  let entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(stableId);
  if (!entity) {
    const bindings = bindingRowsForCustomer(db, customerId);
    const companyBindings = bindings.filter((row) => row.object_type === 'company');
    const entities = db.prepare(
      'SELECT * FROM cust_entities WHERE customer_id=? ORDER BY created_at,id',
    ).all(customerId);
    if (
      existingBinding?.customer_id === customerId
      && companyBindings.length === 1
      && entities.length === 1
    ) {
      entity = entities[0];
    } else {
      db.prepare(
        `INSERT OR IGNORE INTO cust_entities
          (id,customer_id,full_name,credit_code,created_at)
         VALUES (?,?,?,NULL,?)`,
      ).run(stableId, customerId, companyName || String(companyId), timestamp);
      entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(stableId);
    }
  }
  const binding = insertStableBinding(db, {
    customerId,
    objectType: 'company',
    objectId: companyId,
    timestamp,
    actor,
  });
  if (binding.customer_id !== customerId) {
    return {
      conflict: true,
      binding,
      entity: null,
    };
  }
  return { conflict: false, binding, entity };
}

/**
 * Materialize the already-authorized Twenty account/company projection.
 *
 * This function intentionally accepts only rows returned by the permission-aware
 * CRM account reader. It never matches by name: an account/company remote ID is
 * the identity. Existing bindings are reused and a repeated/concurrent call is
 * expected to converge on the same local customer.
 */
export function projectAuthorizedCrmAccounts(user, rows = []) {
  const authError = requireUser(user);
  if (authError) return authError;
  if (!Array.isArray(rows)) {
    return fail('INVALID_ACCOUNT_ROWS', 'CRM账户投影数据格式无效');
  }
  const db = ensureCustomerWorkspaceSchema();
  const timestamp = nowSql();
  const actor = `system:crm-projection:${user.userid}`;
  const projected = [];
  const warnings = [];
  let createdCustomers = 0;
  let reusedCustomers = 0;
  let createdEntities = 0;
  let createdBindings = 0;
  const remoteScope = scopeFor(user);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const objectType = String(row?.kind || '').trim().toLowerCase();
      const objectId = String(row?.id || row?.objectId || '').trim();
      if (!PROJECTABLE_CRM_TYPES.has(objectType) || !objectId) {
        warnings.push({
          code: 'INVALID_CRM_OBJECT',
          objectType: objectType || null,
          objectId: objectId || null,
        });
        continue;
      }
      const name = String(row?.name || '').trim().slice(0, 300);
      if (!name) {
        warnings.push({
          code: 'CRM_OBJECT_NAME_REQUIRED',
          objectType,
          objectId,
        });
        continue;
      }

      const suppliedCompanies = Array.isArray(row?.memberCompanies)
        ? row.memberCompanies
        : Array.isArray(row?.companies)
          ? row.companies
          : [];
      const declaredMemberIds = new Set([
        ...(Array.isArray(row?.memberCompanyIds) ? row.memberCompanyIds : []),
        ...suppliedCompanies.map((company) => company?.id),
      ].map((value) => String(value || '').trim()).filter(Boolean));
      if (objectType === 'company') declaredMemberIds.add(objectId);
      const memberIds = new Set(
        remoteScope.admin
          ? declaredMemberIds
          : [...declaredMemberIds].filter((companyId) => (
            canAccessCompany(remoteScope, companyId)
          )),
      );
      if (objectType === 'company' && !remoteScope.admin && memberIds.size === 0) {
        warnings.push({
          code: 'CRM_COMPANY_OUT_OF_SCOPE',
          objectType,
          objectId,
        });
        continue;
      }
      if (objectType === 'account' && memberIds.size === 0 && !remoteScope.admin) {
        warnings.push({
          code: 'ACCOUNT_HAS_NO_AUTHORIZED_MEMBER_COMPANY',
          objectType,
          objectId,
        });
        continue;
      }
      if (objectType === 'account' && memberIds.size === 0) {
        warnings.push({
          code: 'ACCOUNT_HAS_NO_MEMBER_COMPANY',
          objectType,
          objectId,
        });
      }
      const companyNameById = new Map(
        suppliedCompanies
          .filter((company) => company?.id)
          .map((company) => [String(company.id), String(company.name || company.id)]),
      );
      if (objectType === 'company') companyNameById.set(objectId, name);
      if (!companyNameById.has(objectId)) companyNameById.set(objectId, name);

      let binding = bindingForObject(db, objectType, objectId);
      let customer = binding ? getCustomerRow(db, binding.customer_id) : null;
      const fallbackCustomerId = projectedCustomerId(objectType, objectId);
      let targetCustomerId = binding?.customer_id || fallbackCustomerId;
      if (!binding && objectType === 'account') {
        const boundCustomerIds = new Set(
          [...memberIds]
            .map((companyId) => bindingForObject(db, 'company', companyId)?.customer_id)
            .filter(Boolean)
            .map(String),
        );
        if (boundCustomerIds.size > 1) {
          warnings.push({
            code: 'ACCOUNT_MEMBERS_BOUND_TO_MULTIPLE_CUSTOMERS',
            objectType,
            objectId,
            memberCompanyIds: [...memberIds],
          });
          continue;
        }
        if (boundCustomerIds.size === 1) {
          targetCustomerId = [...boundCustomerIds][0];
        }
      }
      if (!customer) {
        customer = getCustomerRow(db, targetCustomerId);
      }
      let createdCustomer = false;
      if (!customer) {
        const ownerUserid = String(
          row?.ownerUserid
          || row?.maintenanceOwnerUserid
          || '',
        ).trim() || null;
        db.prepare(
          `INSERT INTO cust_customers
            (id,name,owner_userid,status,created_at,updated_at)
           VALUES (?,?,?,'ACTIVE',?,?)`,
        ).run(targetCustomerId, name, ownerUserid, timestamp, timestamp);
        customer = getCustomerRow(db, targetCustomerId);
        createdCustomers += 1;
        createdCustomer = true;
      } else {
        reusedCustomers += 1;
      }
      if (!binding) {
        binding = insertStableBinding(db, {
          customerId: customer.id,
          objectType,
          objectId,
          timestamp,
          actor,
        });
        createdBindings += 1;
      }
      if (!binding || binding.customer_id !== customer.id) {
        warnings.push({
          code: 'STABLE_OBJECT_BOUND_TO_ANOTHER_CUSTOMER',
          objectType,
          objectId,
        });
        continue;
      }
      ensureMeta(db, customer);
      if (!isGlobal(user)) {
        db.prepare(
          `INSERT OR IGNORE INTO customer_collaborators
            (customer_id,userid,role,added_by,created_at)
           VALUES (?,?,'projection_reader',?,?)`,
        ).run(customer.id, String(user.userid), actor, timestamp);
      }

      const memberCompanyIds = [];
      const memberCompanies = [];
      const orderedMemberIds = [...memberIds].sort((left, right) => (
        String(companyNameById.get(left) || left)
          .localeCompare(String(companyNameById.get(right) || right), 'zh-CN')
        || String(left).localeCompare(String(right))
      ));
      for (const companyId of orderedMemberIds) {
        if (objectType === 'account') {
          const bindingBefore = bindingForObject(db, 'company', companyId);
          const existingEntity = db.prepare(
            'SELECT * FROM cust_entities WHERE id=?',
          ).get(projectedEntityId(companyId));
          const projectedEntity = ensureProjectedCompanyEntity(db, {
            customerId: customer.id,
            companyId,
            companyName: companyNameById.get(companyId) || companyId,
            timestamp,
            actor,
          });
          if (projectedEntity.conflict) {
            warnings.push({
              code: 'MEMBER_COMPANY_BOUND_TO_ANOTHER_CUSTOMER',
              objectType,
              objectId,
              memberCompanyId: companyId,
              boundCustomerId: projectedEntity.binding?.customer_id || null,
            });
            continue;
          }
          if (!bindingBefore) createdBindings += 1;
          if (!existingEntity) createdEntities += 1;
          memberCompanyIds.push(companyId);
          memberCompanies.push({
            id: companyId,
            name: projectedEntity.entity?.full_name
              || companyNameById.get(companyId)
              || companyId,
            entityId: projectedEntity.entity?.id || null,
          });
        } else {
          const bindingBefore = bindingForObject(db, 'company', companyId);
          const entityBefore = db.prepare(
            'SELECT * FROM cust_entities WHERE id=?',
          ).get(projectedEntityId(companyId));
          const projectedEntity = ensureProjectedCompanyEntity(db, {
            customerId: customer.id,
            companyId,
            companyName: companyNameById.get(companyId) || name,
            timestamp,
            actor,
          });
          if (projectedEntity.conflict) {
            warnings.push({
              code: 'COMPANY_BOUND_TO_ANOTHER_CUSTOMER',
              objectType,
              objectId,
              memberCompanyId: companyId,
              boundCustomerId: projectedEntity.binding?.customer_id || null,
            });
            continue;
          }
          if (!bindingBefore) createdBindings += 1;
          if (!entityBefore) createdEntities += 1;
          memberCompanyIds.push(companyId);
          memberCompanies.push({
            id: companyId,
            name: projectedEntity.entity?.full_name || name,
            entityId: projectedEntity.entity?.id || null,
          });
        }
      }
      projected.push({
        customerId: customer.id,
        objectType,
        objectId,
        name: customer.name,
        memberCompanyIds,
        memberCompanies,
        created: createdCustomer,
        reused: !createdCustomer,
      });
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return fail(
      'CRM_PROJECTION_FAILED',
      `CRM账户投影失败：${error?.message || error}`,
    );
  }

  return ok({
    items: projected,
    warnings,
    createdCustomers,
    reusedCustomers,
    createdEntities,
    createdBindings,
  });
}

export async function syncAuthorizedCrmAccounts(user, {
  q = '',
  rows = null,
  accountLister = listAuthorizedCrmAccounts,
  includeTests = false,
} = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  let accounts = rows;
  if (!Array.isArray(accounts)) {
    try {
      accounts = await accountLister(user, String(q || ''));
    } catch (error) {
      return fail(
        'REMOTE_FAILED',
        `Twenty账户读取失败：${error?.message || error}`,
      );
    }
  }
  const visible = includeTests
    ? accounts
    : accounts.filter((row) => ![
      row?.name,
      ...(Array.isArray(row?.memberNames) ? row.memberNames : []),
      ...(Array.isArray(row?.memberCompanies)
        ? row.memberCompanies.map((company) => company?.name)
        : []),
    ].some((name) => hasTestDataMarker(name)));
  return projectAuthorizedCrmAccounts(user, visible);
}

function ensureMeta(db, customer) {
  const existing = db.prepare(
    'SELECT * FROM customer_workspace_meta WHERE customer_id=?',
  ).get(customer.id);
  if (existing) return existing;
  const timestamp = customer.updated_at || customer.created_at || nowSql();
  db.prepare(
    `INSERT INTO customer_workspace_meta
      (customer_id,industry,region,next_followup_at,revision,created_at,updated_at)
     VALUES (?,NULL,NULL,NULL,1,?,?)`,
  ).run(customer.id, timestamp, timestamp);
  return db.prepare(
    'SELECT * FROM customer_workspace_meta WHERE customer_id=?',
  ).get(customer.id);
}

function getCustomerRow(db, customerId) {
  return db.prepare('SELECT * FROM cust_customers WHERE id=?').get(
    String(customerId || ''),
  ) || null;
}

function isCollaborator(db, customerId, userid) {
  return Boolean(db.prepare(
    `SELECT 1 AS ok FROM customer_collaborators
     WHERE customer_id=? AND userid=? LIMIT 1`,
  ).get(String(customerId), String(userid || '')));
}

function departmentOf(userOrUserid) {
  const explicit = typeof userOrUserid === 'object'
    ? String(userOrUserid?.dept || userOrUserid?.department || '').trim()
    : '';
  if (explicit) return explicit;
  const userid = typeof userOrUserid === 'string'
    ? userOrUserid
    : String(userOrUserid?.userid || '');
  return String(identityEntry(userid)?.dept || '').trim();
}

function remoteAccessContext(db, user, customerId, providedBindings = null, scope = null) {
  const bindings = providedBindings || bindingRowsForCustomer(db, customerId);
  const crmBindings = bindings.filter((binding) => (
    binding.object_type === 'account' || binding.object_type === 'company'
  ));
  if (!crmBindings.length) {
    return {
      backedByCrm: false,
      bindings,
      visibleBindings: bindings,
      visibleCompanyBindings: bindings.filter(
        (binding) => binding.object_type === 'company',
      ),
      hasAccess: true,
    };
  }
  const resolvedScope = scope || scopeFor(user);
  const companyBindings = crmBindings.filter(
    (binding) => binding.object_type === 'company',
  );
  const visibleCompanyBindings = resolvedScope.admin
    ? companyBindings
    : companyBindings.filter((binding) => (
      canAccessCompany(resolvedScope, binding.object_id)
    ));
  // 客户负责人拥有该客户的可见权，即使 CRM scope 文件里尚未显式授权该客户。
  const customerRow = getCustomerRow(db, customerId);
  const ownerAccess = Boolean(customerRow && sameOwner(user, customerRow.owner_userid));
  const hasAccess = resolvedScope.admin || ownerAccess || visibleCompanyBindings.length > 0;
  return {
    backedByCrm: true,
    bindings,
    visibleBindings: hasAccess
      ? crmBindings.filter((binding) => (
        binding.object_type === 'account'
        || ownerAccess
        || visibleCompanyBindings.includes(binding)
      ))
      : [],
    visibleCompanyBindings,
    hasAccess,
  };
}

function visibleEntityIds(db, customerId, access) {
  const entities = db.prepare(
    'SELECT * FROM cust_entities WHERE customer_id=? ORDER BY created_at,id',
  ).all(String(customerId));
  if (!access.backedByCrm) return new Set(entities.map((entity) => entity.id));
  const allCompanyBindings = access.bindings.filter(
    (binding) => binding.object_type === 'company',
  );
  const visibleCompanyIds = new Set(
    access.visibleCompanyBindings.map((binding) => String(binding.object_id)),
  );
  if (allCompanyBindings.length === 1) {
    return new Set(
      visibleCompanyIds.size ? entities.map((entity) => entity.id) : [],
    );
  }
  return new Set(entities
    .filter((entity) => visibleCompanyIds.has(
      allCompanyBindings.find(
        (binding) => projectedEntityId(binding.object_id) === entity.id,
      )?.object_id,
    ))
    .map((entity) => entity.id));
}

function canAccessWorkspaceEntity(db, user, customerId, entityId, scope = null) {
  if (objectAdminUserForCustomer(user, customerId).objectAdmin === true) return true;
  const access = remoteAccessContext(db, user, customerId, null, scope);
  if (!access.hasAccess) return false;
  if (!access.backedByCrm) return true;
  return visibleEntityIds(db, customerId, access).has(String(entityId || ''));
}

function canReadCustomer(db, user, customer, scope = null) {
  if (!customer || !user?.userid) return false;
  if (objectAdminUserForCustomer(user, customer.id).objectAdmin === true) return true;
  const access = remoteAccessContext(db, user, customer.id, null, scope);
  if (access.backedByCrm) return access.hasAccess;
  if (isGlobal(user) || sameOwner(user, customer.owner_userid)) return true;
  if (isCollaborator(db, customer.id, user.userid)) return true;
  const owner = identityEntry(customer.owner_userid);
  const userDept = departmentOf(user);
  return Boolean(userDept && owner?.dept && String(owner.dept) === userDept);
}

function canManageCustomer(db, user, customer, scope = null) {
  if (!customer || !user?.userid) return false;
  const effectiveUser = objectAdminUserForCustomer(user, customer.id);
  if (effectiveUser.objectAdmin === true) return true;
  if (!canDoAction(effectiveUser, 'crm.write')) return false;
  const access = remoteAccessContext(db, user, customer.id, null, scope);
  if (access.backedByCrm) return access.hasAccess;
  return isGlobal(user) || sameOwner(user, customer.owner_userid);
}

function contactAccessContext(db, contact) {
  if (!contact?.entity_id) return null;
  const entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(contact.entity_id);
  const customer = entity
    ? db.prepare('SELECT * FROM cust_customers WHERE id=?').get(entity.customer_id)
    : null;
  return customer ? { contact, entity, customer } : null;
}

function contactMeta(db, contact) {
  const existing = db.prepare(
    'SELECT * FROM customer_contact_meta WHERE contact_id=?',
  ).get(contact.id);
  if (existing) return existing;
  const timestamp = contact.created_at || nowSql();
  db.prepare(
    `INSERT INTO customer_contact_meta
      (contact_id,email,is_primary,status,previous_entity_id,revision,created_at,updated_at)
     VALUES (?,NULL,0,'ACTIVE',NULL,1,?,?)`,
  ).run(contact.id, timestamp, timestamp);
  return db.prepare(
    'SELECT * FROM customer_contact_meta WHERE contact_id=?',
  ).get(contact.id);
}

function canSeeContactFields(user, customer) {
  const db = ensureCustomerWorkspaceSchema();
  const effectiveUser = objectAdminUserForCustomer(user, customer.id);
  return canReadCustomer(db, effectiveUser, customer)
    && (effectiveUser.objectAdmin === true || ['admin', 'partner', 'sales', 'commerce'].includes(roleOf(effectiveUser)));
}

function appendProfileHistory(db, {
  customerId,
  actorUserid,
  changeType,
  diff,
}) {
  db.prepare(
    `INSERT INTO customer_profiles_history
      (id,customer_id,actor_userid,change_type,diff_json,created_at)
     VALUES (?,?,?,?,?,?)`,
  ).run(
    uid('cwh'),
    customerId,
    String(actorUserid),
    changeType,
    JSON.stringify(diff || {}),
    nowSql(),
  );
}

function appendContactHistory(db, {
  contactId,
  customerId,
  actorUserid,
  action,
  diff,
}) {
  db.prepare(
    `INSERT INTO customer_contact_history
      (id,contact_id,customer_id,actor_userid,action,diff_json,created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(
    uid('cch'),
    contactId,
    customerId,
    String(actorUserid),
    action,
    JSON.stringify(diff || {}),
    nowSql(),
  );
}

function normalizeRequestId(value) {
  const requestId = String(value || '').trim();
  if (!requestId) {
    const error = new Error('写操作必须提供 requestId');
    error.code = 'REQUEST_ID_REQUIRED';
    throw error;
  }
  if (requestId.length > 160) {
    const error = new Error('requestId 不能超过160个字符');
    error.code = 'INVALID_REQUEST_ID';
    throw error;
  }
  return requestId;
}

function operationId(user, requestId) {
  return `cwop-${createHash('sha256')
    .update(`${tenantOf(user)}\0${user.userid}\0${requestId}`)
    .digest('hex')
    .slice(0, 32)}`;
}

function beginOperation(user, {
  requestId,
  operationType,
  targetId,
  payload,
}) {
  const db = ensureCustomerWorkspaceSchema();
  const normalizedRequestId = normalizeRequestId(requestId);
  const id = operationId(user, normalizedRequestId);
  const hash = payloadHash(payload);
  const timestamp = nowSql();
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO customer_workspace_actions
      (id,tenant_id,actor_userid,request_id,operation_type,target_id,
       payload_hash,status,result_json,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,'EXECUTING',NULL,?,?)`,
  ).run(
    id,
    tenantOf(user),
    String(user.userid),
    normalizedRequestId,
    operationType,
    String(targetId || ''),
    hash,
    timestamp,
    timestamp,
  );
  const row = db.prepare(
    'SELECT * FROM customer_workspace_actions WHERE id=?',
  ).get(id);
  if (
    !row
    || row.actor_userid !== String(user.userid)
    || row.operation_type !== operationType
    || row.target_id !== String(targetId || '')
    || row.payload_hash !== hash
  ) {
    return { ok: false, code: 'REQUEST_ID_CONFLICT', message: '同一 requestId 已用于其他操作' };
  }
  if (row.status === 'DONE') {
    return {
      ok: true,
      replayed: true,
      result: { ...(parseJson(row.result_json, {}) || {}), replayed: true },
    };
  }
  if (row.status === 'FAILED') {
    return {
      ...(parseJson(row.result_json, {
        ok: false,
        code: 'CUSTOMER_WRITE_FAILED',
        message: '客户写入失败',
      }) || {}),
      ok: false,
      replayed: true,
      operationId: id,
    };
  }
  if (row.status === 'UNKNOWN') {
    return {
      ok: false,
      code: 'OPERATION_UNKNOWN',
      message: '上次执行结果未知，请先核对业务对象后再决定是否重试',
      replayed: true,
      operationId: id,
    };
  }
  if (row.status !== 'EXECUTING') {
    return {
      ok: false,
      code: 'REQUEST_STATE_INVALID',
      message: '客户操作请求状态异常',
      operationId: id,
    };
  }
  if (inserted.changes === 0 && row.status === 'EXECUTING') {
    const age = Date.now() - Date.parse(row.updated_at || row.created_at);
    if (Number.isFinite(age) && age > 5 * 60 * 1000) {
      db.prepare(
        "UPDATE customer_workspace_actions SET status='UNKNOWN',updated_at=? WHERE id=?",
      ).run(nowSql(), id);
      return {
        ok: false,
        code: 'OPERATION_UNKNOWN',
        message: '上次执行结果未知，请先核对业务对象后再决定是否重试',
        operationId: id,
      };
    }
    return {
      ok: false,
      code: 'OPERATION_IN_PROGRESS',
      message: '同一请求正在处理中，请先查询结果',
      operationId: id,
    };
  }
  return { ok: true, replayed: false, operationId: id, requestId: normalizedRequestId };
}

function finishOperation(operationId, result) {
  ensureCustomerWorkspaceSchema().prepare(
    `UPDATE customer_workspace_actions
     SET status='DONE',result_json=?,updated_at=? WHERE id=?`,
  ).run(JSON.stringify(result), nowSql(), operationId);
}

function failOperation(operationId, errorOrResult) {
  const code = errorOrResult?.code || 'CUSTOMER_WRITE_FAILED';
  ensureCustomerWorkspaceSchema().prepare(
    `UPDATE customer_workspace_actions
     SET status=?,result_json=?,updated_at=? WHERE id=?`,
  ).run(
    code === 'REMOTE_UNKNOWN' ? 'UNKNOWN' : 'FAILED',
    JSON.stringify({
      ok: false,
      code,
      message: errorOrResult?.message || '客户写入失败',
    }),
    nowSql(),
    operationId,
  );
}

function maskContact(user, customer, contact, metaRow) {
  const fieldsVisible = canSeeContactFields(user, customer);
  return {
    id: contact.id,
    entityId: contact.entity_id,
    name: contact.name,
    title: contact.title || '',
    phone: fieldsVisible ? contact.phone || '' : null,
    email: fieldsVisible ? metaRow.email || '' : null,
    phoneMasked: !fieldsVisible,
    emailMasked: !fieldsVisible,
    isPrimary: Number(metaRow.is_primary || 0) === 1,
    status: metaRow.status,
    revision: Number(metaRow.revision || 1),
    createdAt: contact.created_at,
    updatedAt: metaRow.updated_at,
  };
}

export function listCustomerWorkspace(user, {
  scope = 'all',
  q = '',
  ownerUserId = null,
  industry = null,
  region = null,
  page = 1,
  pageSize = 20,
} = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const normalizedScope = String(scope || 'all').toLowerCase();
  if (!['all', 'mine', 'department', 'collaboration'].includes(normalizedScope)) {
    return fail('INVALID_SCOPE', '客户列表范围无效');
  }
  const db = ensureCustomerWorkspaceSchema();
  const remoteScope = scopeFor(user);
  let customers = db.prepare(
    'SELECT * FROM cust_customers ORDER BY updated_at DESC,id',
  ).all().filter((customer) => canReadCustomer(db, user, customer, remoteScope));
  if (normalizedScope === 'mine') {
    customers = customers.filter((customer) => sameOwner(user, customer.owner_userid));
  } else if (normalizedScope === 'department') {
    const dept = departmentOf(user);
    customers = dept
      ? customers.filter((customer) => (
        String(identityEntry(customer.owner_userid)?.dept || '') === dept
      ))
      : [];
  } else if (normalizedScope === 'collaboration') {
    customers = customers.filter((customer) => (
      isCollaborator(db, customer.id, user.userid)
    ));
  }
  if (ownerUserId) {
    customers = customers.filter((customer) => sameOwner(
      { userid: ownerUserId, name: identityEntry(ownerUserId)?.name || '' },
      customer.owner_userid,
    ));
  }
  const rows = customers.map((customer) => {
    const meta = ensureMeta(db, customer);
    const bindings = bindingRowsForCustomer(db, customer.id);
    const access = remoteAccessContext(
      db,
      user,
      customer.id,
      bindings,
      remoteScope,
    );
    if (!access.hasAccess) return null;
    const visibleEntityIdsSet = visibleEntityIds(db, customer.id, access);
    const entities = db.prepare(
      'SELECT * FROM cust_entities WHERE customer_id=? ORDER BY created_at',
    ).all(customer.id).filter((entity) => visibleEntityIdsSet.has(entity.id));
    const entityIds = entities.map((entity) => entity.id);
    const contactRows = entityIds.length
      ? db.prepare(
        `SELECT cc.*, ccm.status,ccm.is_primary
         FROM cust_contacts cc
         LEFT JOIN customer_contact_meta ccm ON ccm.contact_id=cc.id
         WHERE cc.entity_id IN (${entityIds.map(() => '?').join(',')})
           AND COALESCE(ccm.status,'ACTIVE')='ACTIVE'`,
      ).all(...entityIds)
      : [];
    const visitRows = entityIds.length
      ? db.prepare(
        `SELECT visited_at FROM cust_visits
         WHERE entity_id IN (${entityIds.map(() => '?').join(',')})
         ORDER BY visited_at DESC LIMIT 1`,
      ).get(...entityIds)
      : null;
    const accountBinding = access.visibleBindings.find(
      (binding) => binding.object_type === 'account',
    ) || null;
    const stableCompanyIds = access.visibleCompanyBindings
      .map((binding) => String(binding.object_id));
    const memberCompanies = stableMemberCompanies(
      db,
      customer.id,
      access.visibleCompanyBindings,
    );
    const companyIds = new Set([
      ...(!access.backedByCrm ? [customer.id] : []),
      ...stableCompanyIds,
    ]);
    const opportunities = companyIds.size
      ? db.prepare(
        `SELECT COALESCE(twenty_id,local_id) AS id FROM opportunity_profiles
         WHERE customer_id IN (${[...companyIds].map(() => '?').join(',')})`,
      ).all(...companyIds)
      : [];
    const owner = identityEntry(customer.owner_userid);
    return {
      id: customer.id,
      name: customer.name,
      ownerUserid: customer.owner_userid,
      ownerName: owner?.name || customer.owner_userid || null,
      department: owner?.dept || null,
      accountId: accountBinding?.object_id || null,
      companyIds: stableCompanyIds,
      memberCompanyIds: stableCompanyIds,
      memberCompanies,
      associationEvidence: accountBinding
        ? 'accountId'
        : stableCompanyIds.length
          ? 'companyId'
          : 'local',
      associationReadOnly: false,
      bindings: access.visibleBindings.map((binding) => ({
        id: binding.id,
        objectType: binding.object_type,
        objectId: binding.object_id,
        createdBy: binding.created_by,
        createdAt: binding.created_at,
      })),
      industry: meta.industry || null,
      region: meta.region || null,
      contactCount: contactRows.length,
      opportunityCount: opportunities.length,
      latestFollowupAt: visitRows?.visited_at || null,
      nextFollowupAt: meta.next_followup_at || null,
      revision: Number(meta.revision || 1),
      createdAt: customer.created_at,
      updatedAt: meta.updated_at || customer.updated_at,
      canEdit: canManageCustomer(db, user, customer, remoteScope),
      canTransfer: canManageCustomer(db, user, customer, remoteScope),
      canCollaborate: canManageCustomer(db, user, customer, remoteScope),
    };
  }).filter(Boolean).filter((row) => (
    (!industry || String(row.industry || '') === String(industry))
    && (!region || String(row.region || '') === String(region))
  ));
  const keyword = String(q || '').trim().toLocaleLowerCase('zh-CN');
  const searched = keyword
    ? rows.filter((row) => [
      row.name,
      row.industry,
      row.region,
      row.ownerName,
      row.department,
      ...(row.memberNames || []),
    ].some((value) => String(value || '').toLocaleLowerCase('zh-CN').includes(keyword)))
    : rows;
  const size = Math.max(1, Math.min(200, Math.floor(Number(pageSize) || 20)));
  const current = Math.max(1, Math.floor(Number(page) || 1));
  const offset = (current - 1) * size;
  const total = searched.length;
  return ok({
    items: searched.slice(offset, offset + size),
    page: current,
    pageSize: size,
    total,
    pageCount: Math.ceil(total / size),
    hasMore: offset + size < total,
  });
}

function publicProjectionSummary(projection) {
  if (!projection) return null;
  return {
    ok: projection.ok === true,
    code: projection.code || null,
    message: projection.message || null,
    createdCustomers: Number(projection.createdCustomers || 0),
    reusedCustomers: Number(projection.reusedCustomers || 0),
    createdEntities: Number(projection.createdEntities || 0),
    createdBindings: Number(projection.createdBindings || 0),
    warnings: Array.isArray(projection.warnings)
      ? projection.warnings.slice(0, 50)
      : [],
    warningCount: Array.isArray(projection.warnings)
      ? projection.warnings.length
      : 0,
  };
}

/**
 * Lazily synchronize authorized Twenty accounts before returning the local
 * workspace. The explicit wrapper keeps the original synchronous list contract
 * intact for callers that do not request external projection.
 */
export async function listCustomerWorkspaceWithCrm(user, options = {}, projectionOptions = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const projection = await syncAuthorizedCrmAccounts(user, {
    q: options.q || '',
    ...projectionOptions,
  });
  const listed = listCustomerWorkspace(user, options);
  if (!listed.ok) return listed;
  if (!projection.ok && Number(listed.total || 0) === 0) {
    return fail(
      'REMOTE_FAILED',
      projection.message || 'Twenty客户读取失败，且本地尚无客户工作区数据',
      {
        items: [],
        page: listed.page,
        pageSize: listed.pageSize,
        total: 0,
        pageCount: 0,
        hasMore: false,
        projection: publicProjectionSummary(projection),
      },
    );
  }
  return ok({
    ...listed,
    projection: publicProjectionSummary(projection),
  });
}

/**
 * Resolve a direct external account/company ID after lazy projection. Normal
 * click-through uses the projected local customer ID and therefore stays a
 * local read; this path exists for deep links carrying a Twenty object ID.
 */
export async function getCustomerWorkspaceWithCrm(
  user,
  customerOrObjectId,
  options = {},
  projectionOptions = {},
) {
  const local = getCustomerWorkspace(user, customerOrObjectId, options);
  if (local.ok || local.code !== 'NOT_FOUND') return local;
  const sourceObjectType = String(
    projectionOptions.sourceObjectType || '',
  ).trim().toLowerCase();
  if (!PROJECTABLE_CRM_TYPES.has(sourceObjectType)) return local;
  const projection = await syncAuthorizedCrmAccounts(user, projectionOptions);
  if (!projection.ok) {
    return fail(
      'REMOTE_FAILED',
      projection.message || 'Twenty客户读取失败',
      { projection: publicProjectionSummary(projection) },
    );
  }
  const db = ensureCustomerWorkspaceSchema();
  const binding = bindingForObject(db, sourceObjectType, customerOrObjectId);
  if (!binding) return local;
  return getCustomerWorkspace(user, binding.customer_id, options);
}

export function getCustomerWorkspace(user, customerId, {
  includeDetached = false,
} = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const db = ensureCustomerWorkspaceSchema();
  const customer = getCustomerRow(db, customerId);
  if (!customer) return fail('NOT_FOUND', '客户不存在');
  const remoteScope = scopeFor(user);
  const rawBindings = bindingRowsForCustomer(db, customer.id);
  const access = remoteAccessContext(
    db,
    user,
    customer.id,
    rawBindings,
    remoteScope,
  );
  if (!canReadCustomer(db, user, customer, remoteScope)) {
    return fail('FORBIDDEN', '无权查看该客户');
  }
  const meta = ensureMeta(db, customer);
  const visibleEntityIdsSet = visibleEntityIds(db, customer.id, access);
  const entities = db.prepare(
    'SELECT * FROM cust_entities WHERE customer_id=? ORDER BY created_at',
  ).all(customer.id).filter((entity) => visibleEntityIdsSet.has(entity.id));
  const entityIds = new Set(entities.map((item) => item.id));
  const contacts = db.prepare(
    `SELECT * FROM cust_contacts
     WHERE entity_id IN (${entities.length ? entities.map(() => '?').join(',') : "''"})
     ORDER BY created_at`,
  ).all(...entities.map((item) => item.id))
    .map((contact) => ({
      contact,
      context: contactAccessContext(db, contact),
    }))
    .filter((item) => item.context)
    .map(({ contact }) => ({
      contact,
      meta: contactMeta(db, contact),
    }))
    .filter(({ meta: contactMetaRow }) => (
      includeDetached ? true : contactMetaRow.status === 'ACTIVE'
    ))
    .map(({ contact, meta: contactMetaRow }) => (
      maskContact(user, customer, contact, contactMetaRow)
    ));
  const allCollaborators = db.prepare(
    `SELECT userid,role,added_by,created_at
     FROM customer_collaborators WHERE customer_id=?
     ORDER BY created_at,userid`,
  ).all(customer.id).map((row) => {
    const identity = identityEntry(row.userid);
    return {
      userid: row.userid,
      name: identity?.name || row.userid,
      role: row.role,
      addedBy: row.added_by,
      createdAt: row.created_at,
    };
  });
  const collaborators = access.backedByCrm && !remoteScope.admin
    ? allCollaborators.filter((row) => row.userid === String(user.userid))
    : allCollaborators;
  const bindings = access.visibleBindings.map((row) => ({
    id: row.id,
    objectType: row.object_type,
    objectId: row.object_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }));
  const accountBinding = bindings.find((binding) => binding.objectType === 'account') || null;
  const companyBindings = bindings.filter((binding) => binding.objectType === 'company');
  const detailedEntities = entities.map((entity) => {
    const stableMatch = companyBindings.find(
      (binding) => projectedEntityId(binding.objectId) === entity.id,
    );
    const singleCompanyId = companyBindings.length === 1 && entities.length === 1
      ? companyBindings[0].objectId
      : null;
    return {
      ...entity,
      companyId: stableMatch?.objectId || singleCompanyId || null,
    };
  });
  const memberCompanies = stableMemberCompanies(db, customer.id, bindings.map((binding) => ({
    object_type: binding.objectType,
    object_id: binding.objectId,
  })));
  return ok({
    customer: {
      id: customer.id,
      name: customer.name,
      ownerUserid: customer.owner_userid,
      status: customer.status,
      accountId: accountBinding?.objectId || null,
      companyIds: companyBindings.map((binding) => binding.objectId),
      memberCompanyIds: companyBindings.map((binding) => binding.objectId),
      memberCompanies,
      associationEvidence: accountBinding
        ? 'accountId'
        : companyBindings.length
          ? 'companyId'
          : 'local',
      industry: meta.industry || null,
      region: meta.region || null,
      nextFollowupAt: meta.next_followup_at || null,
      revision: Number(meta.revision || 1),
      createdAt: customer.created_at,
      updatedAt: meta.updated_at || customer.updated_at,
    },
    entities: detailedEntities,
    contacts,
    collaborators,
    bindings,
    permissions: {
      canEdit: canManageCustomer(db, user, customer, remoteScope),
      canTransfer: canManageCustomer(db, user, customer, remoteScope),
      canCollaborate: canManageCustomer(db, user, customer, remoteScope),
      canCreateOpportunity: canReadCustomer(db, user, customer, remoteScope)
        && canDoAction(user, 'opportunity.manage'),
      contactFieldsVisible: canSeeContactFields(user, customer),
    },
  });
}

export function updateCustomer(user, customerId, input = {}) {
  let operation;
  try {
    const expectedRevision = integer(input.expectedRevision);
    const db = ensureCustomerWorkspaceSchema();
    const customer = getCustomerRow(db, customerId);
    if (!customer) return fail('NOT_FOUND', '客户不存在');
    const authError = requireWriter(user, customer);
    if (authError) return authError;
    if (!canManageCustomer(db, user, customer)) return fail('FORBIDDEN', '无权维护该客户');
    const meta = ensureMeta(db, customer);
    const next = {
      name: input.name === undefined ? customer.name : text(input.name, 300),
      industry: input.industry === undefined ? meta.industry : text(input.industry, 120),
      region: input.region === undefined ? meta.region : text(input.region, 120),
      nextFollowupAt: input.nextFollowupAt === undefined
        ? meta.next_followup_at
        : optionalDate(input.nextFollowupAt),
    };
    if (!next.name) return fail('MISSING_NAME', '客户名称不能为空');
    operation = beginOperation(user, {
      requestId: input.requestId,
      operationType: 'customer.update',
      targetId: customer.id,
      payload: next,
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    if (Number(meta.revision) !== expectedRevision) {
      const stale = fail('STALE_REVISION', '客户资料已更新，请刷新后重试', {
        currentRevision: Number(meta.revision),
      });
      failOperation(operation.operationId, stale);
      return stale;
    }
    const before = {
      name: customer.name,
      industry: meta.industry,
      region: meta.region,
      nextFollowupAt: meta.next_followup_at,
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      const timestamp = nowSql();
      db.prepare(
        `UPDATE cust_customers SET name=?,updated_at=? WHERE id=?`,
      ).run(next.name, timestamp, customer.id);
      db.prepare(
        `UPDATE customer_workspace_meta
         SET industry=?,region=?,next_followup_at=?,revision=revision+1,updated_at=?
         WHERE customer_id=?`,
      ).run(next.industry, next.region, next.nextFollowupAt, timestamp, customer.id);
      const diff = {};
      for (const key of ['name', 'industry', 'region', 'nextFollowupAt']) {
        if (before[key] !== next[key]) diff[key] = { from: before[key], to: next[key] };
      }
      appendProfileHistory(db, {
        customerId: customer.id,
        actorUserid: user.userid,
        changeType: 'customer.updated',
        diff,
      });
      const result = {
        ok: true,
        operationId: operation.operationId,
        customerId: customer.id,
        revision: expectedRevision + 1,
        diff,
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'CUSTOMER_UPDATE_FAILED', error?.message || '客户资料更新失败');
  }
}

export function transferCustomer(user, customerId, {
  toOwnerUserid,
  reason = '',
  expectedRevision,
  requestId,
} = {}) {
  const db = ensureCustomerWorkspaceSchema();
  const customer = getCustomerRow(db, customerId);
  if (!customer) return fail('NOT_FOUND', '客户不存在');
  const authError = requireWriter(user, customer);
  if (authError) return authError;
  if (!canManageCustomer(db, user, customer)) return fail('FORBIDDEN', '无权转交该客户');
  const targetIdentity = identityEntry(toOwnerUserid);
  if (!targetIdentity || targetIdentity.verified !== true) {
    return fail('OWNER_UNVERIFIED', '接收负责人未登记或未通过认证');
  }
  let operation;
  try {
    const revision = integer(expectedRevision);
    const meta = ensureMeta(db, customer);
    operation = beginOperation(user, {
      requestId,
      operationType: 'customer.transfer',
      targetId: customer.id,
      payload: { toOwnerUserid: targetIdentity.userid, reason: text(reason, 1000) },
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    if (Number(meta.revision) !== revision) {
      const stale = fail('STALE_REVISION', '客户资料已更新，请刷新后重试', {
        currentRevision: Number(meta.revision),
      });
      failOperation(operation.operationId, stale);
      return stale;
    }
    if (sameOwner({ userid: targetIdentity.userid }, customer.owner_userid)) {
      const noChange = {
        ok: true,
        operationId: operation.operationId,
        customerId: customer.id,
        ownerUserid: customer.owner_userid,
        revision,
        replayed: false,
        changed: false,
      };
      finishOperation(operation.operationId, noChange);
      return noChange;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const timestamp = nowSql();
      db.prepare(
        'UPDATE cust_customers SET owner_userid=?,updated_at=? WHERE id=?',
      ).run(targetIdentity.userid, timestamp, customer.id);
      db.prepare(
        `UPDATE customer_workspace_meta
         SET revision=revision+1,updated_at=? WHERE customer_id=?`,
      ).run(timestamp, customer.id);
      db.prepare(
        `INSERT INTO customer_owner_history
          (id,customer_id,from_owner_userid,to_owner_userid,actor_userid,reason,created_at)
         VALUES (?,?,?,?,?,?,?)`,
      ).run(
        uid('cwoh'),
        customer.id,
        customer.owner_userid,
        targetIdentity.userid,
        user.userid,
        text(reason, 1000),
        timestamp,
      );
      appendProfileHistory(db, {
        customerId: customer.id,
        actorUserid: user.userid,
        changeType: 'customer.owner_changed',
        diff: {
          ownerUserid: {
            from: customer.owner_userid,
            to: targetIdentity.userid,
          },
          reason: text(reason, 1000),
        },
      });
      const result = {
        ok: true,
        operationId: operation.operationId,
        customerId: customer.id,
        ownerUserid: targetIdentity.userid,
        revision: revision + 1,
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'CUSTOMER_TRANSFER_FAILED', error?.message || '客户转交失败');
  }
}

export function addCustomerCollaborator(user, customerId, {
  userid,
  requestId,
  expectedRevision,
} = {}) {
  const target = identityEntry(userid);
  if (!target || target.verified !== true) {
    return fail('COLLABORATOR_UNVERIFIED', '协作成员未登记或未通过认证');
  }
  const db = ensureCustomerWorkspaceSchema();
  const customer = getCustomerRow(db, customerId);
  if (!customer) return fail('NOT_FOUND', '客户不存在');
  const authError = requireWriter(user, customer);
  if (authError) return authError;
  if (!canManageCustomer(db, user, customer)) return fail('FORBIDDEN', '无权添加协作成员');
  const meta = ensureMeta(db, customer);
  if (expectedRevision == null) {
    return fail('REVISION_REQUIRED', '添加协作成员必须提供客户版本');
  }
  let operation;
  try {
    operation = beginOperation(user, {
      requestId,
      operationType: 'customer.collaborator.add',
      targetId: customer.id,
      payload: { userid: target.userid },
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    if (Number(meta.revision) !== Number(expectedRevision)) {
      const stale = fail('STALE_REVISION', '客户资料已更新，请刷新后重试', {
        currentRevision: Number(meta.revision),
      });
      failOperation(operation.operationId, stale);
      return stale;
    }
    const timestamp = nowSql();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO customer_collaborators
          (customer_id,userid,role,added_by,created_at)
         VALUES (?,?,'collaborator',?,?)`,
      ).run(customer.id, target.userid, user.userid, timestamp);
      db.prepare(
        `UPDATE customer_workspace_meta
         SET revision=revision+1,updated_at=? WHERE customer_id=?`,
      ).run(timestamp, customer.id);
      appendProfileHistory(db, {
        customerId: customer.id,
        actorUserid: user.userid,
        changeType: 'customer.collaborator_added',
        diff: { userid: target.userid },
      });
      const result = {
        ok: true,
        operationId: operation.operationId,
        customerId: customer.id,
        userid: target.userid,
        revision: Number(meta.revision) + 1,
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      if (/UNIQUE constraint failed/i.test(String(error?.message || error))) {
        const result = {
          ok: true,
          customerId: customer.id,
          userid: target.userid,
          replayed: true,
        };
        finishOperation(operation.operationId, result);
        return result;
      }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'COLLABORATOR_ADD_FAILED', error?.message || '添加协作成员失败');
  }
}

export function removeCustomerCollaborator(user, customerId, {
  userid,
  requestId,
  expectedRevision,
} = {}) {
  const db = ensureCustomerWorkspaceSchema();
  const customer = getCustomerRow(db, customerId);
  if (!customer) return fail('NOT_FOUND', '客户不存在');
  const authError = requireWriter(user, customer);
  if (authError) return authError;
  if (!canManageCustomer(db, user, customer)) return fail('FORBIDDEN', '无权移除协作成员');
  const meta = ensureMeta(db, customer);
  if (expectedRevision == null) {
    return fail('REVISION_REQUIRED', '移除协作成员必须提供客户版本');
  }
  let operation;
  try {
    operation = beginOperation(user, {
      requestId,
      operationType: 'customer.collaborator.remove',
      targetId: customer.id,
      payload: { userid: String(userid || '') },
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    if (Number(meta.revision) !== Number(expectedRevision)) {
      const stale = fail('STALE_REVISION', '客户资料已更新，请刷新后重试', {
        currentRevision: Number(meta.revision),
      });
      failOperation(operation.operationId, stale);
      return stale;
    }
    const timestamp = nowSql();
    db.exec('BEGIN IMMEDIATE');
    try {
      const removed = db.prepare(
        `DELETE FROM customer_collaborators
         WHERE customer_id=? AND userid=?`,
      ).run(customer.id, String(userid || '')).changes;
      if (removed) {
        db.prepare(
          `UPDATE customer_workspace_meta
           SET revision=revision+1,updated_at=? WHERE customer_id=?`,
        ).run(timestamp, customer.id);
        appendProfileHistory(db, {
          customerId: customer.id,
          actorUserid: user.userid,
          changeType: 'customer.collaborator_removed',
          diff: { userid: String(userid || '') },
        });
      }
      const result = {
        ok: true,
        operationId: operation.operationId,
        customerId: customer.id,
        userid: String(userid || ''),
        removed: removed > 0,
        replayed: removed === 0,
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'COLLABORATOR_REMOVE_FAILED', error?.message || '移除协作成员失败');
  }
}

function resolveEntityCustomer(db, entityId) {
  const entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(
    String(entityId || ''),
  );
  const customer = entity
    ? db.prepare('SELECT * FROM cust_customers WHERE id=?').get(entity.customer_id)
    : null;
  return { entity, customer };
}

export function createWorkspaceContact(user, {
  customerId,
  entityId,
  name,
  title,
  phone,
  email,
  isPrimary = false,
  requestId,
} = {}) {
  const db = ensureCustomerWorkspaceSchema();
  const resolved = resolveEntityCustomer(db, entityId);
  const customer = resolved.customer || getCustomerRow(db, customerId);
  if (!customer) return fail('NOT_FOUND', '客户不存在');
  if (resolved.entity && resolved.customer && resolved.customer.id !== customer.id) {
    return fail('ENTITY_CUSTOMER_MISMATCH', '联系人与客户不匹配');
  }
  const authError = requireWriter(user, customer);
  if (authError) return authError;
  if (!canManageCustomer(db, user, customer)) return fail('FORBIDDEN', '无权新增该客户联系人');
  const objectAdmin = objectAdminUserForCustomer(user, customer.id).objectAdmin === true;
  const entityAccess = objectAdmin ? null : remoteAccessContext(db, user, customer.id);
  const accessibleEntityIds = objectAdmin
    ? new Set(db.prepare('SELECT id FROM cust_entities WHERE customer_id=?').all(customer.id).map((row) => row.id))
    : visibleEntityIds(db, customer.id, entityAccess);
  const entity = resolved.entity || db.prepare(
    'SELECT * FROM cust_entities WHERE customer_id=? ORDER BY created_at',
  ).all(customer.id).find((row) => accessibleEntityIds.has(row.id));
  if (!entity) return fail('ENTITY_REQUIRED', '请先建立客户签约主体或抬头');
  if (!accessibleEntityIds.has(entity.id)) {
    return fail('FORBIDDEN', '无权在该客户单位下新增联系人');
  }
  const normalized = {
    name: text(name, 120),
    title: text(title, 120),
    phone: text(phone, 80),
    email: text(email, 200),
    isPrimary: Boolean(isPrimary),
  };
  if (!normalized.name) return fail('MISSING_NAME', '联系人姓名不能为空');
  let operation;
  try {
    operation = beginOperation(user, {
      requestId,
      operationType: 'customer.contact.create',
      targetId: customer.id,
      payload: { entityId: entity.id, ...normalized },
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    const contactId = uid('cwc');
    const timestamp = nowSql();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (normalized.isPrimary) {
        db.prepare(
          `UPDATE customer_contact_meta SET is_primary=0,updated_at=?
           WHERE contact_id IN (
             SELECT cc.id FROM cust_contacts cc
             JOIN cust_entities ce ON ce.id=cc.entity_id
             WHERE ce.customer_id=?
           )`,
        ).run(timestamp, customer.id);
      }
      db.prepare(
        `INSERT INTO cust_contacts
          (id,entity_id,name,title,phone,created_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(
        contactId,
        entity.id,
        normalized.name,
        normalized.title,
        normalized.phone,
        timestamp,
      );
      db.prepare(
        `INSERT INTO customer_contact_meta
          (contact_id,email,is_primary,status,previous_entity_id,revision,created_at,updated_at)
         VALUES (?,?,?,'ACTIVE',NULL,1,?,?)`,
      ).run(
        contactId,
        normalized.email,
        normalized.isPrimary ? 1 : 0,
        timestamp,
        timestamp,
      );
      appendContactHistory(db, {
        contactId,
        customerId: customer.id,
        actorUserid: user.userid,
        action: 'contact.created',
        diff: { entityId: entity.id, ...normalized },
      });
      const result = {
        ok: true,
        operationId: operation.operationId,
        contactId,
        customerId: customer.id,
        entityId: entity.id,
        revision: 1,
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'CONTACT_CREATE_FAILED', error?.message || '联系人新增失败');
  }
}

export function updateWorkspaceContact(user, contactId, input = {}) {
  const db = ensureCustomerWorkspaceSchema();
  const contact = db.prepare('SELECT * FROM cust_contacts WHERE id=?').get(
    String(contactId || ''),
  );
  const context = contactAccessContext(db, contact);
  if (!context) return fail('NOT_FOUND', '联系人不存在');
  const authError = requireWriter(user, context.customer);
  if (authError) return authError;
  if (!canManageCustomer(db, user, context.customer)) {
    return fail('FORBIDDEN', '无权修改该联系人');
  }
  if (!canAccessWorkspaceEntity(
    db,
    user,
    context.customer.id,
    contact.entity_id,
  )) {
    return fail('FORBIDDEN', '无权修改该客户单位下的联系人');
  }
  const meta = contactMeta(db, contact);
  const expectedRevision = integer(input.expectedRevision);
  const normalized = {
    name: input.name === undefined ? contact.name : text(input.name, 120),
    title: input.title === undefined ? contact.title : text(input.title, 120),
    phone: input.phone === undefined ? contact.phone : text(input.phone, 80),
    email: input.email === undefined ? meta.email : text(input.email, 200),
    isPrimary: input.isPrimary === undefined
      ? Number(meta.is_primary) === 1
      : Boolean(input.isPrimary),
  };
  if (!normalized.name) return fail('MISSING_NAME', '联系人姓名不能为空');
  let operation;
  try {
    operation = beginOperation(user, {
      requestId: input.requestId,
      operationType: 'customer.contact.update',
      targetId: contact.id,
      payload: normalized,
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    if (Number(meta.revision) !== expectedRevision) {
      const stale = fail('STALE_REVISION', '联系人已更新，请刷新后重试', {
        currentRevision: Number(meta.revision),
      });
      failOperation(operation.operationId, stale);
      return stale;
    }
    const timestamp = nowSql();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (normalized.isPrimary) {
        db.prepare(
          `UPDATE customer_contact_meta SET is_primary=0,updated_at=?
           WHERE contact_id IN (
             SELECT cc.id FROM cust_contacts cc
             JOIN cust_entities ce ON ce.id=cc.entity_id
             WHERE ce.customer_id=?
           )`,
        ).run(timestamp, context.customer.id);
      }
      db.prepare(
        'UPDATE cust_contacts SET name=?,title=?,phone=? WHERE id=?',
      ).run(normalized.name, normalized.title, normalized.phone, contact.id);
      db.prepare(
        `UPDATE customer_contact_meta
         SET email=?,is_primary=?,revision=revision+1,updated_at=?
         WHERE contact_id=?`,
      ).run(normalized.email, normalized.isPrimary ? 1 : 0, timestamp, contact.id);
      appendContactHistory(db, {
        contactId: contact.id,
        customerId: context.customer.id,
        actorUserid: user.userid,
        action: 'contact.updated',
        diff: normalized,
      });
      const result = {
        ok: true,
        operationId: operation.operationId,
        contactId: contact.id,
        revision: expectedRevision + 1,
        contact: normalized,
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'CONTACT_UPDATE_FAILED', error?.message || '联系人更新失败');
  }
}

export function detachWorkspaceContact(user, contactId, {
  requestId,
  expectedRevision,
} = {}) {
  const db = ensureCustomerWorkspaceSchema();
  const contact = db.prepare('SELECT * FROM cust_contacts WHERE id=?').get(
    String(contactId || ''),
  );
  const context = contactAccessContext(db, contact);
  if (!context) return fail('NOT_FOUND', '联系人不存在');
  const authError = requireWriter(user, context.customer);
  if (authError) return authError;
  if (!canManageCustomer(db, user, context.customer)) return fail('FORBIDDEN', '无权解除该联系人');
  if (!canAccessWorkspaceEntity(
    db,
    user,
    context.customer.id,
    contact.entity_id,
  )) {
    return fail('FORBIDDEN', '无权解除该客户单位下的联系人');
  }
  const meta = contactMeta(db, contact);
  if (expectedRevision == null) {
    return fail('REVISION_REQUIRED', '解除联系人必须提供联系人版本');
  }
  let operation;
  try {
    operation = beginOperation(user, {
      requestId,
      operationType: 'customer.contact.detach',
      targetId: contact.id,
      payload: { entityId: contact.entity_id },
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    if (Number(meta.revision) !== Number(expectedRevision)) {
      const stale = fail('STALE_REVISION', '联系人已更新，请刷新后重试', {
        currentRevision: Number(meta.revision),
      });
      failOperation(operation.operationId, stale);
      return stale;
    }
    if (meta.status === 'DETACHED') {
      const noChange = {
        ok: true,
        operationId: operation.operationId,
        contactId: contact.id,
        status: 'DETACHED',
        replayed: false,
        changed: false,
      };
      finishOperation(operation.operationId, noChange);
      return noChange;
    }
    const timestamp = nowSql();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE customer_contact_meta
         SET status='DETACHED',previous_entity_id=?,is_primary=0,
             revision=revision+1,updated_at=?
         WHERE contact_id=?`,
      ).run(contact.entity_id, timestamp, contact.id);
      appendContactHistory(db, {
        contactId: contact.id,
        customerId: context.customer.id,
        actorUserid: user.userid,
        action: 'contact.detached',
        diff: { fromEntityId: contact.entity_id },
      });
      const result = {
        ok: true,
        operationId: operation.operationId,
        contactId: contact.id,
        status: 'DETACHED',
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'CONTACT_DETACH_FAILED', error?.message || '解除联系人失败');
  }
}

export function reattachWorkspaceContact(user, contactId, {
  entityId,
  requestId,
  expectedRevision,
} = {}) {
  const db = ensureCustomerWorkspaceSchema();
  const contact = db.prepare('SELECT * FROM cust_contacts WHERE id=?').get(
    String(contactId || ''),
  );
  const context = contactAccessContext(db, contact);
  if (!context) return fail('NOT_FOUND', '联系人不存在');
  const authError = requireWriter(user, context.customer);
  if (authError) return authError;
  if (!canManageCustomer(db, user, context.customer)) return fail('FORBIDDEN', '无权关联该联系人');
  if (
    !canAccessWorkspaceEntity(db, user, context.customer.id, contact.entity_id)
    || !canAccessWorkspaceEntity(db, user, context.customer.id, entityId)
  ) {
    return fail('FORBIDDEN', '无权关联该客户单位下的联系人');
  }
  const meta = contactMeta(db, contact);
  if (expectedRevision == null) {
    return fail('REVISION_REQUIRED', '关联联系人必须提供联系人版本');
  }
  const target = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(
    String(entityId || ''),
  );
  if (!target || target.customer_id !== context.customer.id) {
    return fail('ENTITY_CUSTOMER_MISMATCH', '目标抬头不属于该客户');
  }
  let operation;
  try {
    operation = beginOperation(user, {
      requestId,
      operationType: 'customer.contact.reattach',
      targetId: contact.id,
      payload: { entityId: target.id },
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    if (Number(meta.revision) !== Number(expectedRevision)) {
      const stale = fail('STALE_REVISION', '联系人已更新，请刷新后重试', {
        currentRevision: Number(meta.revision),
      });
      failOperation(operation.operationId, stale);
      return stale;
    }
    if (meta.status === 'ACTIVE' && contact.entity_id === target.id) {
      const noChange = {
        ok: true,
        operationId: operation.operationId,
        contactId: contact.id,
        entityId: target.id,
        status: 'ACTIVE',
        replayed: false,
        changed: false,
      };
      finishOperation(operation.operationId, noChange);
      return noChange;
    }
    const timestamp = nowSql();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        'UPDATE cust_contacts SET entity_id=? WHERE id=?',
      ).run(target.id, contact.id);
      db.prepare(
        `UPDATE customer_contact_meta
         SET status='ACTIVE',previous_entity_id=?,revision=revision+1,updated_at=?
         WHERE contact_id=?`,
      ).run(contact.entity_id, timestamp, contact.id);
      appendContactHistory(db, {
        contactId: contact.id,
        customerId: context.customer.id,
        actorUserid: user.userid,
        action: 'contact.reattached',
        diff: { fromEntityId: contact.entity_id, toEntityId: target.id },
      });
      const result = {
        ok: true,
        operationId: operation.operationId,
        contactId: contact.id,
        entityId: target.id,
        status: 'ACTIVE',
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'CONTACT_REATTACH_FAILED', error?.message || '关联联系人失败');
  }
}

async function verifyStableObjectAccess(user, type, objectId, db, objectResolver) {
  if (type === 'entity') {
    const entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(objectId);
    const customer = entity
      ? getCustomerRow(db, entity.customer_id)
      : null;
    if (!entity || !customer || !canReadCustomer(db, user, customer)) {
      return fail('OBJECT_NOT_FOUND_OR_FORBIDDEN', '本地单位不存在或当前账号无权访问');
    }
    return ok({ objectType: type, objectId, name: entity.full_name || customer.name });
  }

  const resolver = typeof objectResolver === 'function'
    ? objectResolver
    : getAuthorizedCrmAccount;
  let resolved;
  try {
    resolved = await resolver(user, objectId);
  } catch (error) {
    return fail(
      error?.code || 'OBJECT_VALIDATION_UNAVAILABLE',
      error?.message || '客户稳定对象校验暂时不可用',
    );
  }
  if (!resolved) {
    return fail('OBJECT_NOT_FOUND_OR_FORBIDDEN', '客户稳定对象不存在或当前账号无权访问');
  }
  if (type === 'account') {
    const accountId = String(resolved.account?.id || resolved.id || '');
    if (accountId !== objectId) {
      return fail('OBJECT_TYPE_MISMATCH', '提交的客户账户 ID 与真实对象不一致');
    }
  } else {
    const companies = Array.isArray(resolved.companies) ? resolved.companies : [];
    if (!companies.some((company) => String(company?.id || '') === objectId)) {
      return fail('OBJECT_TYPE_MISMATCH', '提交的公司 ID 与真实对象不一致');
    }
  }
  return ok({ objectType: type, objectId });
}

export async function linkStableCustomerObject(user, customerId, {
  objectType,
  objectId,
  requestId,
  expectedRevision,
} = {}, options = {}) {
  const authError = requireWriter(user);
  if (authError) return authError;
  const type = String(objectType || '').trim().toLowerCase();
  if (!STABLE_OBJECT_TYPES.has(type)) return fail('INVALID_OBJECT_TYPE', '对象类型无效');
  const stableId = String(objectId || '').trim();
  if (!stableId) return fail('OBJECT_ID_REQUIRED', '对象ID不能为空');
  const db = ensureCustomerWorkspaceSchema();
  const customer = getCustomerRow(db, customerId);
  if (!customer) return fail('NOT_FOUND', '客户不存在');
  if (!canManageCustomer(db, user, customer)) return fail('FORBIDDEN', '无权绑定客户对象');
  const remoteScope = scopeFor(user);
  if (
    type === 'company'
    && !remoteScope.admin
    && !canAccessCompany(remoteScope, stableId)
  ) {
    return fail('FORBIDDEN', '该Twenty公司不在当前用户的授权范围');
  }
  if (type === 'account' && !remoteScope.admin) {
    return fail('FORBIDDEN', '账户级稳定绑定仅允许管理员执行');
  }
  const meta = ensureMeta(db, customer);
  if (expectedRevision == null) {
    return fail('REVISION_REQUIRED', '绑定客户对象必须提供客户版本');
  }
  const objectAccess = await verifyStableObjectAccess(
    user,
    type,
    stableId,
    db,
    options.objectResolver,
  );
  if (!objectAccess.ok) return objectAccess;
  let operation;
  try {
    operation = beginOperation(user, {
      requestId,
      operationType: 'customer.binding.add',
      targetId: customer.id,
      payload: { objectType: type, objectId: stableId },
    });
    if (!operation.ok || operation.replayed) return operation.result || operation;
    if (Number(meta.revision) !== Number(expectedRevision)) {
      const stale = fail('STALE_REVISION', '客户资料已更新，请刷新后重试', {
        currentRevision: Number(meta.revision),
      });
      failOperation(operation.operationId, stale);
      return stale;
    }
    const timestamp = nowSql();
    db.exec('BEGIN IMMEDIATE');
    try {
      const bindingId = uid('cwbind');
      db.prepare(
        `INSERT INTO customer_stable_bindings
          (id,customer_id,object_type,object_id,created_by,created_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(bindingId, customer.id, type, stableId, user.userid, timestamp);
      db.prepare(
        `UPDATE customer_workspace_meta
         SET revision=revision+1,updated_at=? WHERE customer_id=?`,
      ).run(timestamp, customer.id);
      appendProfileHistory(db, {
        customerId: customer.id,
        actorUserid: user.userid,
        changeType: 'customer.binding_added',
        diff: { objectType: type, objectId: stableId },
      });
      const result = {
        ok: true,
        operationId: operation.operationId,
        bindingId,
        customerId: customer.id,
        objectType: type,
        objectId: stableId,
        revision: Number(meta.revision) + 1,
      };
      finishOperation(operation.operationId, result);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      if (/UNIQUE constraint failed/i.test(String(error?.message || error))) {
        const result = fail('OBJECT_ALREADY_BOUND', '该稳定对象已绑定到客户');
        failOperation(operation.operationId, result);
        return result;
      }
      throw error;
    }
  } catch (error) {
    if (operation?.ok) failOperation(operation.operationId, error);
    return fail(error?.code || 'CUSTOMER_BINDING_FAILED', error?.message || '客户对象绑定失败');
  }
}

export function getCustomerHistory(user, customerId, { limit = 100 } = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const db = ensureCustomerWorkspaceSchema();
  const customer = getCustomerRow(db, customerId);
  if (!customer) return fail('NOT_FOUND', '客户不存在');
  if (!canReadCustomer(db, user, customer)) return fail('FORBIDDEN', '无权查看该客户');
  const size = Math.max(1, Math.min(500, Number(limit) || 100));
  const ownerHistory = db.prepare(
    `SELECT * FROM customer_owner_history
     WHERE customer_id=? ORDER BY created_at DESC,id DESC LIMIT ?`,
  ).all(customer.id, size).map((row) => ({
    id: row.id,
    fromOwnerUserid: row.from_owner_userid,
    toOwnerUserid: row.to_owner_userid,
    actorUserid: row.actor_userid,
    reason: row.reason,
    createdAt: row.created_at,
  }));
  const changes = db.prepare(
    `SELECT * FROM customer_profiles_history
     WHERE customer_id=? ORDER BY created_at DESC,id DESC LIMIT ?`,
  ).all(customer.id, size).map((row) => ({
    id: row.id,
    actorUserid: row.actor_userid,
    changeType: row.change_type,
    diff: parseJson(row.diff_json, {}),
    createdAt: row.created_at,
  }));
  const contactHistory = db.prepare(
    `SELECT * FROM customer_contact_history
     WHERE customer_id=? ORDER BY created_at DESC,id DESC LIMIT ?`,
  ).all(customer.id, size).map((row) => ({
    id: row.id,
    contactId: row.contact_id,
    actorUserid: row.actor_userid,
    action: row.action,
    diff: parseJson(row.diff_json, {}),
    createdAt: row.created_at,
  }));
  return ok({ customerId: customer.id, ownerHistory, changes, contactHistory });
}

export function getCustomerOperation(user, requestId) {
  const authError = requireUser(user);
  if (authError) return authError;
  let normalizedRequestId;
  try {
    normalizedRequestId = normalizeRequestId(requestId);
  } catch (error) {
    return fail(error?.code || 'INVALID_REQUEST_ID', error?.message || 'requestId 无效');
  }
  const db = ensureCustomerWorkspaceSchema();
  const row = db.prepare(
    `SELECT * FROM customer_workspace_actions
     WHERE tenant_id=? AND actor_userid=? AND request_id=?`,
  ).get(tenantOf(user), String(user.userid), normalizedRequestId);
  if (!row) return fail('NOT_FOUND', '未找到该客户操作请求');
  let status = row.status;
  if (status === 'EXECUTING') {
    const age = Date.now() - Date.parse(row.updated_at || row.created_at);
    if (Number.isFinite(age) && age > 5 * 60 * 1000) {
      db.prepare(
        "UPDATE customer_workspace_actions SET status='UNKNOWN',updated_at=? WHERE id=?",
      ).run(nowSql(), row.id);
      status = 'UNKNOWN';
    }
  }
  return ok({
    operationId: row.id,
    requestId: normalizedRequestId,
    operationType: row.operation_type,
    targetId: row.target_id,
    status: status === 'EXECUTING' ? 'IN_PROGRESS' : status,
    resultKnown: status === 'DONE' || status === 'FAILED' || status === 'UNKNOWN',
    result: ['DONE', 'FAILED'].includes(status)
      ? parseJson(row.result_json, null)
      : null,
  });
}

export function createCustomerOpportunityDraft(user, customerId, input = {}) {
  const authError = requireWriter(user);
  if (authError) return authError;
  const db = ensureCustomerWorkspaceSchema();
  const customer = getCustomerRow(db, customerId);
  if (!customer) return fail('NOT_FOUND', '客户不存在');
  if (!canReadCustomer(db, user, customer)) return fail('FORBIDDEN', '无权使用该客户');
  const remoteScope = scopeFor(user);
  const explicitCompanyId = String(input.companyId || input.entityId || '').trim();
  const companyBindings = db.prepare(
    `SELECT * FROM customer_stable_bindings
     WHERE customer_id=? AND object_type='company'
     ORDER BY object_id`,
  ).all(customer.id);
  const binding = explicitCompanyId
    ? null
    : (remoteScope.admin
      ? companyBindings[0]
      : companyBindings.find((row) => canAccessCompany(remoteScope, row.object_id)));
  const companyId = explicitCompanyId || binding?.object_id || '';
  if (!companyId) {
    return fail(
      'STABLE_COMPANY_ID_REQUIRED',
      '该客户尚未绑定稳定公司ID，不能按名称创建商机',
    );
  }
  if (!remoteScope.admin && !canAccessCompany(remoteScope, companyId)) {
    return fail('FORBIDDEN', '该客户单位不在当前用户的授权范围');
  }
  return createIntakeDraft(user, {
    ...input,
    customer: customer.name,
    entityId: companyId,
  });
}

/** Test-only cleanup for tables owned by this extension. */
export function __resetCustomerWorkspaceForTest() {
  const db = ensureCustomerWorkspaceSchema();
  db.exec(`
    DELETE FROM customer_workspace_actions;
    DELETE FROM customer_contact_history;
    DELETE FROM customer_owner_history;
    DELETE FROM customer_profiles_history;
    DELETE FROM customer_collaborators;
    DELETE FROM customer_stable_bindings;
    DELETE FROM customer_contact_meta;
    DELETE FROM customer_workspace_meta;
  `);
  return db;
}
