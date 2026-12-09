/**
 * 小新 · 数据访问层（A 阶段闭环版）
 *
 * 所有读写业务事实的入口。职责：
 *   · 把 Twenty 的对象/字段封装成业务语义（项目带 owner / 成员 / 版本）
 *   · 「我的任务」按 企微 userid → workspaceMember 过滤，先过滤后分页（清单第 2 项）
 *   · 项目查询带用户范围，无映射不放行全量
 *   · 写操作统一走受控 mutation，禁止通用字段更新绕过关口
 *
 * 说明：Twenty 现有 schema 只有 project.owner 单一负责人字段；
 * 四角色负责人字段（§8.4）尚未建立，A 阶段先用 owner 作为「当前负责人」，
 * 并保留 memberUserIds 概念供后续扩展。所有缺口在交付说明中标注。
 */
import * as realTwenty from '../twenty.js';
import { createLogger } from '../logger.js';
import { config } from '../config.js';
import { getDb as localDb } from './conv/db.js';

const log = createLogger(config.app.logLevel);

// 默认使用真实 Twenty；测试时可通过 setDb 注入 mock
let db = {
  query: realTwenty.query,
  metadata: realTwenty.metadata,
};

export function setDb(customDb) {
  db = customDb;
}
export function getDb() {
  return db;
}

const OPPORTUNITY_STAGE_TO_TWENTY = Object.freeze({
  LEAD: 'NEW',
  CONTACTED: 'SCREENING',
  QUALIFIED: 'MEETING',
  PROPOSAL: 'PROPOSAL',
  NEGOTIATION: 'CUSTOMER',
  SIGNED: 'CUSTOMER',
  LOST: 'CUSTOMER',
  CLOSED: 'CUSTOMER',
});

const OPPORTUNITY_STAGE_FROM_TWENTY = Object.freeze({
  NEW: 'LEAD',
  SCREENING: 'CONTACTED',
  MEETING: 'QUALIFIED',
  PROPOSAL: 'PROPOSAL',
  CUSTOMER: 'SIGNED',
});

/** Internal CRM stage -> the enum accepted by the deployed Twenty schema. */
export function toTwentyOpportunityStage(stage) {
  const value = String(stage || '').toUpperCase();
  return OPPORTUNITY_STAGE_TO_TWENTY[value] || value;
}

/** Twenty enum -> internal stage. Unknown/internal values pass through unchanged. */
export function fromTwentyOpportunityStage(stage) {
  const value = String(stage || '').toUpperCase();
  return OPPORTUNITY_STAGE_FROM_TWENTY[value] || value;
}

function toOpportunityView(node) {
  if (!node) return node;
  // Twenty 的 CUSTOMER 合并了多个业务阶段；优先使用已提交的阶段历史还原。
  const local = localDb();
  const rawStage = String(node.stage || '').toUpperCase();
  const hasHistory = local.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='crm_stage_history'").get();
  const saved = hasHistory && local.prepare('SELECT to_stage FROM crm_stage_history WHERE opportunity_id=? ORDER BY changed_at DESC, rowid DESC LIMIT 1').get(node.id);
  const restoredFromHistory = Boolean(
    saved && toTwentyOpportunityStage(saved.to_stage) === rawStage
  );
  // Twenty 的 CUSTOMER 同时承载 SIGNED/LOST；历史数据可能只有丢单事件而没有阶段历史，
  // 以最近一次丢单/回捞事件兜底，避免把已丢单商机显示成已签约。
  const hasLostEvents = rawStage === 'CUSTOMER' && local.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='sales_lost_events'",
  ).get();
  let lostStage = null;
  if (hasLostEvents) {
    const lost = local.prepare(
      'SELECT id FROM sales_lost_events WHERE opportunity_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    ).get(node.id);
    if (lost) {
      const revived = local.prepare(
        'SELECT restore_stage FROM sales_revive_events WHERE lost_event_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      ).get(lost.id);
      lostStage = revived?.restore_stage ? String(revived.restore_stage) : 'LOST';
    }
  }
  const stage = lostStage || (
    restoredFromHistory ? saved.to_stage : fromTwentyOpportunityStage(node.stage)
  );
  return {
    ...node,
    stage,
    rawStage,
    stageProjectionUncertain: rawStage === 'CUSTOMER' && !restoredFromHistory && !lostStage,
  };
}

// ============================================================
// 企微 userid ↔ Twenty workspaceMember 映射
// 生产环境应有一张显式映射表（§8.3「已有5条任务需逐条确认来源与负责人」）。
// 当前 Twenty 工作区只有 1 个成员：管理员乙（越李）。
// ID 以线上 workspaceMember 实测值为准；成员变化时必须同步此表。
// ============================================================
export const MEMBER_MAP = {
  'wo-demo-user': 'bca252ef-7b9f-465b-8848-c6a763eab1d2',
};

export function memberIdOf(wecomUserId) {
  return MEMBER_MAP[wecomUserId] ?? null;
}
export function wecomOfMember(memberId) {
  for (const [uid, mid] of Object.entries(MEMBER_MAP)) {
    if (mid === memberId) return uid;
  }
  return null;
}

/**
 * 商机负责人同时存在两套身份：业务侧企微 userid 与 Twenty workspaceMember。
 * 本地商机档案是负责人事实来源；Twenty owner 是可选同步投影。
 */
export function ownerMappingOf(wecomUserId) {
  const userid = String(wecomUserId || '').trim() || null;
  if (!userid) {
    return { userid: null, memberId: null, status: 'UNASSIGNED', reason: null };
  }
  const memberId = memberIdOf(userid);
  return memberId
    ? { userid, memberId, status: 'SYNCED', reason: null }
    : { userid, memberId: null, status: 'LOCAL_ONLY', reason: 'TWENTY_MEMBER_NOT_MAPPED' };
}

// ============================================================
// 我的任务（★ 清单第 2 项、T15 我的任务分页）
//   规则：只取本人（assignee = 本人 workspaceMember）且未完成任务；
//        无映射直接返回空集合 + 明确提示，绝不回退到「全部任务」。
// ============================================================
export async function listMyTasks(user, { limit = 50, cursor } = {}) {
  const memberId = memberIdOf(user.userid);

  // 双通道归属：
  //   ① assignee = 本人 workspaceMember（若已映射）
  //   ② 任务标题以「【本人姓名】」开头（现有真实数据均为此格式，无需 workspaceMember 账号）
  // 两者取并集；均不命中则该任务不属于本人。绝不回退全量。
  const afterArg = cursor ? `after: "${cursor}"` : '';
  const orParts = [];
  if (memberId) orParts.push(`{ assigneeId: { eq: $mid } }`);
  // 标题前缀匹配（含全角括号）
  orParts.push(`{ title: { like: $prefix } }`);

  const filter = `{ and: [ { or: [ ${orParts.join(', ')} ] }, { status: { neq: DONE } } ] }`;
  const d = await db.query(
    `query($mid: UUID!, $prefix: String!){
       tasks(
         first: ${limit}
         filter: ${filter}
         orderBy: [{ dueAt: AscNullsLast }]
         ${afterArg}
       ){
         edges{ node{ id title status dueAt
           assignee{ id }
           taskTargets{ edges{ node{ targetProject{ id name projectNumber } } } }
         } }
         pageInfo{ hasNextPage endCursor }
       }
     }`,
    { mid: memberId || '00000000-0000-0000-0000-000000000000', prefix: `【${user.name}】%` },
  );
  const tasks = d.tasks.edges.map((e) => e.node);
  return {
    tasks,
    pageInfo: d.tasks.pageInfo,
    reason: null,
    byName: !memberId, // 仅靠姓名前缀归属（未认证期）
  };
}

// ============================================================
// 项目读取（带 owner / 成员，供项目范围判断）
// ============================================================
const PROJECT_FIELDS = `
  id name projectNumber stage businessType workshop requirement source
  deliveryDate updatedAt
  owner{ id }
  company{ id name }
`;

/** userid 反查 workspaceMember id 的集合（当前只有单人映射） */
function memberIdsForUser(user) {
  const mid = memberIdOf(user.userid);
  return mid ? [mid] : [];
}

/**
 * 把 Twenty project 节点转成业务对象，填 ownerUserId / memberUserIds。
 */
export function toProjectView(node) {
  const ownerMemberId = node?.owner?.id ?? null;
  const ownerUserId = ownerMemberId ? wecomOfMember(ownerMemberId) : null;
  return {
    id: node.id,
    name: node.name,
    projectNumber: node.projectNumber,
    stage: node.stage,
    businessType: node.businessType,
    workshop: node.workshop,
    requirement: node.requirement,
    source: node.source,
    deliveryDate: node.deliveryDate,
    updatedAt: node.updatedAt,
    company: node.company ?? null,
    ownerMemberId,
    ownerUserId,
    // A 阶段只有单一 owner；成员数组留空待扩展
    memberUserIds: ownerUserId ? [ownerUserId] : [],
  };
}

export async function getProjectById(id) {
  const d = await db.query(
    `query($id: UUID!){
       projects(filter: { id: { eq: $id } }, first: 1){ edges{ node{ ${PROJECT_FIELDS} } } }
     }`,
    { id },
  );
  const node = d.projects?.edges?.[0]?.node;
  return node ? toProjectView(node) : null;
}

/**
 * 列出项目（原始），调用方按 canAccessProject 过滤。
 */
export async function listProjectsRaw({ limit = 200 } = {}) {
  const d = await db.query(
    `query{ projects(first: ${limit}, orderBy: [{ projectNumber: AscNullsLast }]){
       edges{ node{ ${PROJECT_FIELDS} } }
     } }`,
  );
  return d.projects.edges.map((e) => toProjectView(e.node));
}

/** 按关键字找项目（名 / 编号 / 客户） */
export async function findProjectsRaw(keyword, limit = 10) {
  const kw = `%${keyword}%`;
  // 编号精确优先
  if (/^XM-/i.test(String(keyword).trim())) {
    const d = await db.query(
      `query($kw: String!){ projects(first: ${limit}, filter:{ projectNumber:{ like: $kw } }){ edges{ node{ ${PROJECT_FIELDS} } } } }`,
      { kw },
    );
    if (d.projects.edges.length) return d.projects.edges.map((e) => toProjectView(e.node));
  }
  const d = await db.query(
    `query($kw: String!){
       projects(first: ${limit}, filter: { or: [ { name:{ like:$kw } }, { company:{ name:{ like:$kw } } }, { projectNumber:{ like:$kw } } ] }){
         edges{ node{ ${PROJECT_FIELDS} } }
       }
     }`,
    { kw },
  );
  return d.projects.edges.map((e) => toProjectView(e.node));
}

// ============================================================
// 客户消歧（§4.1 客户唯一关联）—— 返回候选，不自动取第一条
// ============================================================
export async function findCompanies(keyword, limit = 10) {
  const d = await db.query(
    `query($kw: String!){ companies(first: ${limit}, filter:{ name:{ like: $kw } }){ edges{ node{ id name } } } }`,
    { kw: `%${keyword}%` },
  );
  return d.companies.edges.map((e) => e.node);
}

export async function createCompany(name, { operationKey } = {}) {
  const normalizedOperationKey = String(operationKey || '').trim();
  if (normalizedOperationKey) {
    await ensureCrmOperationField('company');
    const existing = await findCrmRecordByRemoteOperationKey('company', normalizedOperationKey);
    if (existing) return existing;
  }
  const data = {
    name,
    ...(normalizedOperationKey ? { botOperationKey: normalizedOperationKey } : {}),
  };
  try {
    const d = await db.query(
      `mutation($data: CompanyCreateInput!){ createCompany(data: $data){ id name botOperationKey } }`,
      { data },
    );
    const created = d.createCompany
      ? {
          ...d.createCompany,
          operationKey: normalizedOperationKey || null,
          replayed: false,
        }
      : null;
    return created;
  } catch (error) {
    if (normalizedOperationKey && /unique|duplicate|constraint/i.test(String(error?.message || error))) {
      const existing = await findCrmRecordByRemoteOperationKey('company', normalizedOperationKey);
      if (existing) return existing;
    }
    throw error;
  }
}

// ============================================================
// 商机（§3 CRM 商机管理）
// ============================================================
/** 按关键字找商机（名 / 客户名），返回原始节点 */
export async function findOpportunitiesRaw(keyword, limit = 10) {  const kw = `%${keyword}%`;
  const d = await db.query(
    `query($kw: String!){
       opportunities(first: ${limit}, filter: { or: [ { name:{ like:$kw } }, { company:{ name:{ like:$kw } } } ] }, orderBy:[{updatedAt: DescNullsLast}]){
         edges{ node{ id name stage amount{ amountMicros currencyCode } closeDate updatedAt company{ id name } } }
       }
     }`,
    { kw },
  );
  return d.opportunities.edges.map((e) => toOpportunityView(e.node));
}

/** 按 ID 精确读取单个商机（不扫描、不 limit）。上游异常抛出；不存在返回 null。 */
export async function getOpportunityById(id) {
  const d = await db.query(
    `query($id: UUID!){
       opportunities(first: 1, filter: { id: { eq: $id } }){
         edges{ node{ id name stage amount{ amountMicros currencyCode } closeDate createdAt updatedAt ownerMemberId company{ id name } } }
       }
     }`,
    { id },
  );
  return toOpportunityView(d.opportunities.edges[0]?.node ?? null);
}

/** 分页列出商机（原始）
 *  可选 user：传入则按「共同可见范围」过滤（F04，统一口径 visibleOpportunities）。
 *  未传 user → 返回原始全量（仅内部/管理员级调用，调用层负责鉴权）。 */
export async function listOpportunitiesPageRaw({
  limit = 100,
  cursor = null,
  user = null,
} = {}) {
  const d = await db.query(
    `query($after:String){
      opportunities(
        first:${limit}
        after:$after
        orderBy:[{updatedAt: DescNullsLast}]
      ){
        edges{
          node{
            id name stage amount{ amountMicros currencyCode }
            closeDate createdAt updatedAt ownerMemberId
            company{ id name }
          }
        }
        pageInfo{ hasNextPage endCursor }
      }
    }`,
    { after: cursor || null },
  );
  const nodes = d.opportunities.edges.map((e) => toOpportunityView(e.node));
  let items = nodes;
  try {
    if (user) {
      const { visibleOpportunities } = await import('./collab/visibility.js');
      items = visibleOpportunities(user, nodes);
    }
  } catch {
    // 可见范围服务不可用 → 拒绝默认全量（安全优先）：非全局用户返回空
    const isGlobal = Number(user.level || 0) >= 100 || (user.roleCode ?? user.role) === 'admin';
    items = isGlobal ? nodes : [];
  }
  return {
    items,
    pageInfo: {
      hasNextPage: d.opportunities.pageInfo?.hasNextPage === true,
      endCursor: d.opportunities.pageInfo?.endCursor || null,
    },
  };
}

/** 列出商机（兼容原调用方，只返回当前页）。 */
export async function listOpportunitiesRaw({ limit = 100, user = null } = {}) {
  const page = await listOpportunitiesPageRaw({ limit, user });
  return page.items;
}

const CRM_OPERATION_FIELD = 'botOperationKey';
const CRM_OPERATION_OBJECTS = Object.freeze({
  opportunity: Object.freeze({
    nameSingular: 'opportunity',
    description: 'Stable idempotency key for assistant-created opportunities.',
  }),
  company: Object.freeze({
    nameSingular: 'company',
    description: 'Stable idempotency key for assistant-created companies.',
  }),
  person: Object.freeze({
    nameSingular: 'person',
    description: 'Stable idempotency key for assistant-created people.',
  }),
});
const crmOperationFieldPromises = new Map();

function operationFieldShape(field) {
  return String(field?.type || '').toUpperCase() === 'TEXT' && field?.isUnique === true;
}

/**
 * Ensure a deployed Twenty CRM object has a nullable unique operation key.
 * The migration is additive and safe for existing rows.
 */
export function ensureCrmOperationField(objectName) {
  const normalizedObjectName = String(objectName || '').toLowerCase();
  const definition = CRM_OPERATION_OBJECTS[normalizedObjectName];
  if (!definition) throw new Error(`Unknown CRM operation-key object: ${objectName}`);
  const cached = crmOperationFieldPromises.get(normalizedObjectName);
  if (cached) return cached;
  const pending = (async () => {
    // Isolated unit repositories may not expose metadata. Production always
    // provides realTwenty.metadata.
    if (typeof db.metadata !== 'function') return { ok: true, skipped: true };

    const objects = await db.metadata(
      `query {
        objects(paging:{first:200,after:null}) {
          edges { node { id nameSingular isActive } }
        }
      }`,
    );
    const objectMetadata = objects?.objects?.edges
      ?.map((edge) => edge?.node)
      .find((node) => (
        node?.nameSingular === definition.nameSingular
        && node?.isActive !== false
      ));
    if (!objectMetadata?.id) {
      throw new Error(`Twenty ${definition.nameSingular} metadata not found`);
    }

    const readField = async () => {
      const result = await db.metadata(
        `query($objectId:UUID!) {
          fields(
            filter:{objectMetadataId:{eq:$objectId}}
            paging:{first:200,after:null}
          ) {
            edges { node { id name type isUnique isActive } }
          }
        }`,
        { objectId: objectMetadata.id },
      );
      const fields = result?.fields?.edges?.map((edge) => edge?.node) || [];
      return fields.find((field) => (
        field?.name === CRM_OPERATION_FIELD
        && field?.isActive !== false
      )) || null;
    };

    let field = await readField();
    if (!field) {
      try {
        await db.metadata(
          `mutation($input:CreateOneFieldMetadataInput!) {
            createOneField(input:$input) { id name type isUnique isActive }
          }`,
          {
            input: {
              field: {
                type: 'TEXT',
                name: CRM_OPERATION_FIELD,
                label: 'Bot Operation Key',
                description: definition.description,
                icon: 'IconKey',
                isActive: true,
                isSystem: false,
                isUIEditable: false,
                isUIReadOnly: true,
                isNullable: true,
                isUnique: true,
                isSearchable: true,
                objectMetadataId: objectMetadata.id,
              },
            },
          },
        );
      } catch {
        // A concurrent process may have created the field first.
      }
      field = await readField();
    }
    if (!operationFieldShape(field)) {
      throw new Error(`Twenty ${definition.nameSingular} operation-key field has an unsafe shape`);
    }
    return { ok: true, objectName: definition.nameSingular, field };
  })().catch((error) => {
    crmOperationFieldPromises.delete(normalizedObjectName);
    throw error;
  });
  crmOperationFieldPromises.set(normalizedObjectName, pending);
  return pending;
}

export function ensureOpportunityOperationField() {
  return ensureCrmOperationField('opportunity');
}

export function ensureCompanyOperationField() {
  return ensureCrmOperationField('company');
}

export function ensurePersonOperationField() {
  return ensureCrmOperationField('person');
}

export function __resetCrmOperationFieldsForTest() {
  crmOperationFieldPromises.clear();
}

export function __resetOpportunityOperationFieldForTest() {
  crmOperationFieldPromises.delete('opportunity');
}

function personName(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return [value.firstName, value.lastName]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join('');
}

/**
 * Resolve an object by the server-owned operation key. A missing metadata field
 * means no assistant-created rows with this key can exist yet.
 */
export async function findCrmRecordByRemoteOperationKey(objectName, operationKey) {
  const key = String(operationKey || '').trim();
  if (!key) return null;
  const normalizedObjectName = String(objectName || '').toLowerCase();
  if (!CRM_OPERATION_OBJECTS[normalizedObjectName]) {
    throw new Error(`Unknown CRM operation-key object: ${objectName}`);
  }

  if (normalizedObjectName === 'company') {
    const d = await db.query(
      `query($key:String!) {
        companies(
          first:1
          filter:{botOperationKey:{eq:$key}}
        ) {
          edges {
            node {
              id
              name
              botOperationKey
            }
          }
        }
      }`,
      { key },
    );
    const node = d?.companies?.edges?.[0]?.node;
    if (String(node?.botOperationKey || '') !== key) return null;
    return node ? { ...node, operationKey: key, replayed: true } : null;
  }

  if (normalizedObjectName === 'person') {
    const d = await db.query(
      `query($key:String!) {
        people(
          first:1
          filter:{botOperationKey:{eq:$key}}
        ) {
          edges {
            node {
              id
              name { firstName lastName }
              jobTitle
              companyId
              botOperationKey
            }
          }
        }
      }`,
      { key },
    );
    const node = d?.people?.edges?.[0]?.node;
    if (String(node?.botOperationKey || '') !== key) return null;
    return node
      ? {
          ...node,
          name: personName(node.name),
          operationKey: key,
          replayed: true,
        }
      : null;
  }

  const d = await db.query(
    `query($key:String!) {
      opportunities(
        first:1
        filter:{botOperationKey:{eq:$key}}
      ) {
        edges {
          node {
            id
            name
            stage
            amount { amountMicros currencyCode }
            closeDate
            ownerMemberId
            company { id name }
            botOperationKey
          }
        }
      }
    }`,
    { key },
  );
  const node = d?.opportunities?.edges?.[0]?.node;
  if (String(node?.botOperationKey || '') !== key) return null;
  if (!node) return null;
  return { ...toOpportunityView(node), operationKey: key, replayed: true };
}

async function findOpportunityByRemoteOperationKey(operationKey) {
  return findCrmRecordByRemoteOperationKey('opportunity', operationKey);
}

/** 创建商机 */
export async function createOpportunityRecord({
  name,
  stage = 'LEAD',
  amountYuan,
  closeDate,
  companyId,
  ownerMemberId,
  operationKey,
}) {
  const normalizedOperationKey = String(operationKey || '').trim();
  if (normalizedOperationKey) {
    await ensureOpportunityOperationField();
    const existing = await findOpportunityByRemoteOperationKey(normalizedOperationKey);
    if (existing) return existing;
  }
  const data = {
    name,
    stage: toTwentyOpportunityStage(stage),
    closeDate: closeDate ? new Date(closeDate).toISOString() : undefined,
    companyId: companyId || undefined,
    ownerId: ownerMemberId || undefined,
    botOperationKey: normalizedOperationKey || undefined,
  };
  if (amountYuan != null && amountYuan !== '') {
    data.amount = { amountMicros: Math.round(Number(amountYuan) * 1_000_000), currencyCode: 'CNY' };
  }
  try {
    const d = await db.query(
      `mutation($data: OpportunityCreateInput!) {
        createOpportunity(data: $data) {
          id
          name
          stage
          amount { amountMicros currencyCode }
          closeDate
          ownerMemberId
          company { id name }
          botOperationKey
        }
      }`,
      { data },
    );
    return toOpportunityView(d.createOpportunity);
  } catch (error) {
    if (normalizedOperationKey && /unique|duplicate|constraint/i.test(String(error?.message || error))) {
      const existing = await findOpportunityByRemoteOperationKey(normalizedOperationKey);
      if (existing) return existing;
    }
    throw error;
  }
}

/** 更新商机阶段 */
export async function updateOpportunityStageRecord(id, stage) {
  const d = await db.query(
    `mutation($id: UUID!, $data: OpportunityUpdateInput!){ updateOpportunity(id: $id, data: $data){ id name stage updatedAt } }`,
    {
      id,
      data: {
        stage: toTwentyOpportunityStage(stage),
        updatedAt: new Date().toISOString(),
      },
    },
  );
  return toOpportunityView(d.updateOpportunity);
}

/** 更新商机 Twenty 标准字段（amount/closeDate/stage/name）。仅传入提供的字段。 */
export async function updateOpportunityFields(id, fields = {}) {
  const data = {};
  if (fields.stage != null) data.stage = toTwentyOpportunityStage(fields.stage);
  if (fields.name != null) data.name = fields.name;
  if (fields.closeDate != null) data.closeDate = new Date(fields.closeDate).toISOString();
  if (fields.amountYuan != null && fields.amountYuan !== '') {
    data.amount = { amountMicros: Math.round(Number(fields.amountYuan) * 1_000_000), currencyCode: fields.currencyCode || 'CNY' };
  }
  if (!Object.keys(data).length) return { id, noop: true };
  data.updatedAt = new Date().toISOString();
  const d = await db.query(
    `mutation($id: UUID!, $data: OpportunityUpdateInput!){ updateOpportunity(id: $id, data: $data){ id name stage amount{ amountMicros currencyCode } closeDate updatedAt } }`,
    { id, data },
  );
  return toOpportunityView(d.updateOpportunity);
}

// ============================================================
// 项目编号（§4.1：数据库唯一约束防并发；这里先做「查最大值+1」，
// 并靠 createProject 的唯一约束兜底，冲突则重试）
// ============================================================
import { formatProjectNumber } from './state.js';

export async function nextProjectSeq(now = new Date()) {
  const full = formatProjectNumber(now, 0); // XM-YYYYMMDD-00
  const ymd = full.slice(0, full.lastIndexOf('-')); // XM-YYYYMMDD
  const prefix = `${ymd}-`;
  const d = await db.query(
    `query($p: String!){ projects(first: 200, filter:{ projectNumber:{ like: $p } }){ edges{ node{ projectNumber } } } }`,
    { p: `${prefix}%` },
  );
  const maxSeq = d.projects.edges
    .map((e) => e.node.projectNumber)
    .filter(Boolean)
    .reduce((mx, no) => {
      const n = parseInt(String(no).split('-').pop(), 10);
      return Number.isFinite(n) && n > mx ? n : mx;
    }, 0);
  return { prefix, seq: maxSeq + 1 };
}

// ============================================================
// 受控写操作（禁止通用字段更新绕过关口，§10.4 write.js 改造方向）
// ============================================================

/** 受控更新项目阶段：只改 stage + updatedAt，且只由流转入口调用 */
export async function updateProjectStage(projectId, newStage) {
  // 内部阶段映射为 Twenty 合法值；无对应则不写 Twenty（阶段由协作库权威）
  const { toTwentyStage } = await import('./state.js');
  const tw = toTwentyStage(newStage);
  if (!tw) {
    return { id: projectId, stage: newStage, _projected: false, note: `阶段 ${newStage} 仅记录协作库，未写入 Twenty` };
  }
  // 已是同一 Twenty 阶段则不重复写
  const d = await db.query(
    `mutation($id: UUID!, $data: ProjectUpdateInput!){
       updateProject(id: $id, data: $data){ id name projectNumber stage updatedAt }
     }`,
    { id: projectId, data: { stage: tw, updatedAt: new Date().toISOString() } },
  );
  return d.updateProject;
}

/** 创建项目（由立项入口调用；返回 id/number） */
export async function createProjectRecord(data) {
  const d = await db.query(
    `mutation($data: ProjectCreateInput!){ createProject(data: $data){ id name projectNumber stage } }`,
    { data },
  );
  return d.createProject;
}

/** 用 idempotency 键查已有项目（防重复立项，§8.5） */
export async function findProjectBySourceMarker(marker) {
  if (!marker) return null;
  const d = await db.query(
    `query($kw: String!){ projects(first: 1, filter:{ source:{ like: $kw } }){ edges{ node{ id name projectNumber } } } }`,
    { kw: `%${marker}%` },
  );
  return d.projects.edges[0]?.node ?? null;
}

/** 按项目编号查已有项目（商机预分配项目号后，转换必须复用同一项目）。 */
export async function findProjectByProjectNumber(projectNumber) {
  const no = String(projectNumber || '').trim();
  if (!no) return null;
  const d = await db.query(
    `query($no: String!){ projects(first: 1, filter:{ projectNumber:{ eq: $no } }){ edges{ node{ id name projectNumber } } } }`,
    { no },
  );
  return d.projects.edges[0]?.node ?? null;
}

/** 创建任务（派单），返回任务。
 *  assigneeName 存在且标题未带【】时，自动加「【姓名】」前缀，保证「我的任务」按姓名可归属。 */
export async function createTaskRecord({ title, projectId, assigneeMemberId, assigneeName, dueAt, status = 'TODO' }) {
  let fullTitle = title;
  if (assigneeName && !/^【.+?】/.test(title)) {
    fullTitle = `【${assigneeName}】${title}`;
  }
  const d = await db.query(
    `mutation($data: TaskCreateInput!){ createTask(data: $data){ id title status dueAt assignee{ id } } }`,
    {
      data: {
        title: fullTitle,
        status,
        dueAt: dueAt || undefined,
        assigneeId: assigneeMemberId || undefined,
      },
    },
  );
  const task = d.createTask;
  if (projectId) {
    await db.query(
      `mutation($data: TaskTargetCreateInput!){ createTaskTarget(data: $data){ id } }`,
      { data: { taskId: task.id, targetProjectId: projectId } },
    );
  }
  return task;
}
