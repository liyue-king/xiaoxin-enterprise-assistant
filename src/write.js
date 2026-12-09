/**
 * 小新 · 写入能力（A 阶段受控版）
 *
 * 旧版问题（清单「本轮新发现」+ §10.4 write.js 改造方向）：
 *   · 接收 user 但只用于日志，没有岗位/项目授权检查 → 现在每个写操作先做项目范围授权
 *   · 可经 updateProject 直接改阶段，绕过流转关口 → 现在阶段字段禁止从此入口写入，
 *     必须走 core/flow.js 的事件流转（assertAction + precheck）
 */
import { query } from './twenty.js';
import { createLogger } from './logger.js';
import { config } from './config.js';
import {
  canAccessProject,
  assertProjectAccess,
  assertAction,
  Forbidden,
} from './core/authz.js';
import { getProjectById, updateProjectStage } from './core/repo.js';

const log = createLogger(config.app.logLevel);

// 允许通过本入口直接写的非阶段字段（白名单）
// ★ 注意：stage 不在白名单 —— 阶段只能走流转事件。
const WRITABLE_PROJECT = ['requirement', 'deliveryDate', 'workshop', 'fileLink'];

/** 模糊搜索商机（供 router 消歧用，已存在） */
export async function findOpportunities(keyword, limit = 5) {
  const kw = `%${keyword}%`;
  let d = await query(
    `query($kw: String!){ opportunities(first:${limit}, filter:{ name:{ like:$kw } }, orderBy:[{ updatedAt: DescNullsLast }]){ edges{ node{ id name stage updatedAt company{ name } } } } }`,
    { kw },
  );
  let list = d.opportunities.edges.map((e) => e.node);
  if (list.length) return list;
  d = await query(
    `query($kw: String!){ opportunities(first:${limit}, filter:{ company:{ name:{ like:$kw } } }, orderBy:[{ updatedAt: DescNullsLast }]){ edges{ node{ id name stage updatedAt company{ name } } } } }`,
    { kw },
  );
  return d.opportunities.edges.map((e) => e.node);
}

/** 模糊搜索项目（带 owner，供范围判断） */
export async function findProjects(keyword, limit = 5) {
  const { findProjectsRaw } = await import('./core/repo.js');
  return findProjectsRaw(keyword, limit);
}

/** 标记商机已跟进（管理员/业务/合伙人才可用；商机阶段为销售事实） */
export async function markFollowed(user, opportunityId) {
  if (!['admin', 'sales', 'partner'].includes(user.roleCode)) {
    throw new Forbidden('你的岗位无权更新商机跟进');
  }
  const now = new Date().toISOString();
  const d = await query(
    `mutation($id: UUID!, $data: OpportunityUpdateInput!){ updateOpportunity(id: $id, data: $data){ id name updatedAt } }`,
    { id: opportunityId, data: { updatedAt: now } },
  );
  log.info(`[写入] ${user.name} 标记商机已跟进 ${opportunityId}`);
  return d.updateOpportunity;
}

/** 更新商机阶段（销售阶段以 Twenty 商机为准；限管理员/业务/合伙人） */
export async function updateOpportunityStage(user, opportunityId, stage) {
  if (!['admin', 'sales', 'partner'].includes(user.roleCode)) {
    throw new Forbidden('你的岗位无权改商机阶段');
  }
  const d = await query(
    `mutation($id: UUID!, $data: OpportunityUpdateInput!){ updateOpportunity(id: $id, data: $data){ id name stage updatedAt } }`,
    { id: opportunityId, data: { stage, updatedAt: new Date().toISOString() } },
  );
  log.info(`[写入] ${user.name} 改商机阶段 ${opportunityId} -> ${stage}`);
  return d.updateOpportunity;
}

/**
 * 受控更新项目字段（★ 禁止改 stage）。
 * 若调用方试图写 stage，直接抛错，要求走流转事件。
 */
export async function updateProject(user, projectId, fields) {
  const project = await getProjectById(projectId);
  if (!project) throw new Error('项目不存在或无权限');
  assertProjectAccess(user, project);
  assertAction(user, 'project.advance'); // 改项目字段属流转类动作

  if ('stage' in fields) {
    throw new Error('阶段不能通过通用字段更新，请使用流转事件（如「XX 进入方案编制」走 confirm_project）');
  }

  const data = {};
  for (const [k, v] of Object.entries(fields)) {
    if (WRITABLE_PROJECT.includes(k)) data[k] = v;
  }
  if (!Object.keys(data).length) throw new Error('没有可写入的字段');
  data.updatedAt = new Date().toISOString();

  const d = await query(
    `mutation($id: UUID!, $data: ProjectUpdateInput!){ updateProject(id: $id, data: $data){ id name projectNumber stage } }`,
    { id: projectId, data },
  );
  log.info(`[写入] ${user.name} 更新项目 ${projectId}: ${Object.keys(data).join(',')}`);
  return d.updateProject;
}

/** 在项目需求里追加一句话（受项目范围授权） */
export async function appendRequirement(user, projectId, text) {
  const project = await getProjectById(projectId);
  if (!project) throw new Error('项目不存在或无权限');
  assertProjectAccess(user, project);

  const cur = await query(
    `query($id: UUID!){ projects(filter:{ id:{ eq:$id } }){ edges{ node{ id name requirement } } } }`,
    { id: projectId },
  );
  const p = cur.projects?.edges?.[0]?.node;
  if (!p) throw new Error('项目不存在或无权限');

  const old = p.requirement ?? '';
  const stamp = new Date().toLocaleDateString('zh-CN');
  const next = old ? `${old}\n[${stamp} ${user.name}] ${text}` : `[${stamp} ${user.name}] ${text}`;

  return updateProject(user, projectId, { requirement: next });
}

export const STAGE_MAP = {
  线索: 'LEAD',
  初步对接: 'CONTACTED',
  需求确认: 'QUALIFIED',
  方案阶段: 'PROPOSAL',
  商务谈判: 'NEGOTIATION',
  合同签订: 'SIGNED',
  项目关闭: 'CLOSED',
  丢失: 'LOST',
};

// 项目阶段：改为「目标阶段 → 流转事件」，禁止直接改 stage。
// 语义：用户说「XX 进入<目标阶段>」时触发对应事件（事件内部仍校验当前阶段与前置条件）。
export const PROJECT_STAGE_EVENT = {
  方案编制: 'confirm_project',   // COLLECTING/DRAFT → PROPOSAL
  商务审核: 'submit_proposal',   // PROPOSAL/REVISION → REVIEW（需方案交付物）
  商务跟进: 'approve_review',    // REVIEW → QUOTING（审核通过）
  交付: 'confirm_contract',      // QUOTING/NEGOTIATION → DELIVERING
  验收: 'submit_acceptance',     // DELIVERING → ACCEPTANCE
  完成: 'confirm_completion',    // ACCEPTANCE → DONE
};
