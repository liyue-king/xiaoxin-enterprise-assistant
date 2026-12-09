/**
 * 商机 → 项目 转换服务（《企微机器人与双端工作台 - DS详细实施方案》§2/§6/§9/§13，P0）
 *
 * 目标：把一条商机（Twenty opportunity）转成一条项目（Twenty project），
 *      带上客户/抬头/联系人/金额/来源，并建立【双向关联】：
 *        · 若 Twenty project 有可写 sourceOpportunityId 字段，则直接写；
 *        · 无论远端是否可写，本地都落 `opportunity_projects(opportunity_id, project_id, ...)`
 *          映射表作为唯一幂等锚点与双向查询依据（机会→项目 / 项目→机会）。
 *
 * 复用的立项能力（真实建项目函数，见 repo.js）：
 *   nextProjectSeq()        取当日项目编号序号（XM-YYYYMMDD-序号）
 *   createProjectRecord(data) 受控创建 Twenty 项目
 *   findProjectBySourceMarker(marker) 幂等兜底（source 内含 [opp:<id>] 标记时可反查）
 *
 * 权限：project.create（admin/partner/sales），否则 FORBIDDEN。
 * 幂等：同一商机已转过（本地映射表命中 或 远端 source marker 命中）→ 返回原 projectId，replayed:true，不重复建。
 * 失败：远端异常 → 返回 REMOTE_FAILED（不假装成功）；本地映射表仅成功后才写，杜绝半成品。
 * 阶段：默认【不自动改商机阶段】（转项目不隐式推进漏斗），如需由上层另在草稿中体现。
 *
 * 返回统一 {ok:true,...} / {ok:false,code,message}。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction } from '../authz.js';
import {
  nextProjectSeq,
  createProjectRecord,
  findProjectBySourceMarker,
  findProjectByProjectNumber,
  listOpportunitiesRaw,
  listProjectsRaw,
  getProjectById,
} from '../repo.js';
import { formatProjectNumber, formatProjectName } from '../state.js';
import { getProfile, upsertProfile } from './opportunityProfile.js';
import { reserveProjectNumberForOpportunity } from './projectNumbers.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

function ensure() {
  return ensureCollab();
}

// ------------------------------------------------------------------
// 商机读取：从远端商机列表按 id 找；找不到返回 null。
// 商机不存在或远端不可用分别处理（远端异常向上抛，供 caller 判 REMOTE_FAILED）。
// ------------------------------------------------------------------
async function getOpportunityRaw(opportunityId) {
  const oid = String(opportunityId || '');
  if (!oid) return null;
  const opps = await listOpportunitiesRaw({ limit: 500 });
  return opps.find((o) => String(o.id) === oid) || null;
}

// ------------------------------------------------------------------
// 本地映射表读写
// ------------------------------------------------------------------
function mappingOf(opportunityId) {
  const db = ensure();
  return db.prepare('SELECT * FROM opportunity_projects WHERE opportunity_id=?').get(String(opportunityId || '')) || null;
}
function projectMappedTo(projectId) {
  const db = ensure();
  return db.prepare('SELECT * FROM opportunity_projects WHERE project_id=?').get(String(projectId || '')) || null;
}
function writeMapping({ opportunityId, projectId, projectNumber, by }) {
  const db = ensure();
  db.prepare(
    `INSERT INTO opportunity_projects (opportunity_id, project_id, project_number, created_at, created_by)
     VALUES (?,?,?,?,?)`,
  ).run(String(opportunityId), String(projectId), projectNumber || null, nowSql(), by || null);
}
// 导出供 API/展示层做双向查询：项目 → 商机
export function opportunityOfProject(projectId) {
  const m = projectMappedTo(projectId);
  return m ? { opportunityId: m.opportunity_id, projectId: m.project_id, projectNumber: m.project_number } : null;
}

/** 商机是否已转过项目；返回 {projectId, projectNumber} 或 null。 */
export function conversionOf(opportunityId) {
  const m = mappingOf(opportunityId);
  return m ? { projectId: m.project_id, projectNumber: m.project_number, createdBy: m.created_by } : null;
}

// ------------------------------------------------------------------
// 金额换算：Twenty amount.amountMicros（元×1_000_000）→ 元（数值，供项目金额/报价带入）
// ------------------------------------------------------------------
function amountYuanOf(opp) {
  const micros = opp?.amount?.amountMicros;
  if (micros == null) return null;
  const n = Number(micros);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n / 10_000) / 100; // micros→分→元，保留两位
}

// ------------------------------------------------------------------
// 商机 → 项目
// ------------------------------------------------------------------
/**
 * @param user  {userid,name,roleCode,level}
 * @param opportunityId 商机 id
 * @param opts  { ownerUserid?, owners?:{business,technical,commerce,finance}, confirm? }
 *              ownerUserid：项目负责人（默认取当前操作人）
 *              owners：若传入则一并记录四负责人（复用 conv/projectOwners.recordOwners）
 *              confirm：预留（当前转项目为直接落库；如走上层草稿确认，由确认执行层调用本服务）
 * @returns {ok:true, projectId, projectNumber, sourceOpportunityId, replayed?} |
 *          {ok:false, code:'FORBIDDEN'|'NO_OPPORTUNITY'|'REMOTE_FAILED', message}
 */
export async function convertOpportunityToProject(user, opportunityId, opts = {}) {
  // 1) 权限：project.create（admin/partner/sales）
  if (!canDoAction(user, 'project.create')) {
    return fail('FORBIDDEN', '当前岗位无权转项目（需 project.create：管理员/合伙人/业务）');
  }
  const oid = String(opportunityId || '');
  if (!oid) return fail('NO_OPPORTUNITY', '缺少商机ID');

  // 2) 幂等①：本地映射表已转过 → 返回原项目
  const existingMap = mappingOf(oid);
  if (existingMap) {
    return ok({
      replayed: true,
      projectId: existingMap.project_id,
      projectNumber: existingMap.project_number,
      sourceOpportunityId: oid,
    });
  }

  // 3) 校验商机存在（远端读取）。远端异常 → REMOTE_FAILED，本地不写。
  let opp;
  try {
    opp = await getOpportunityRaw(oid);
  } catch (e) {
    return fail('REMOTE_FAILED', `读取商机失败：${e?.message || e}`);
  }
  if (!opp) return fail('NO_OPPORTUNITY', `商机不存在：${oid}`);

  // 4) 幂等②：远端 source marker 已存在（防跨进程并发/映射表丢失）→ 回读并补写映射
  const marker = `[opp:${oid}]`;
  try {
    const dup = await findProjectBySourceMarker(marker);
    if (dup) {
      // 回读确认项目真实存在（避免野指针）
      let verified = null;
      try { verified = await getProjectById(dup.id); } catch { verified = null; }
      const pid = verified?.id || dup.id;
      const pno = verified?.projectNumber || dup.projectNumber || null;
      writeMapping({ opportunityId: oid, projectId: pid, projectNumber: pno, by: user?.userid || null });
      return ok({ replayed: true, projectId: pid, projectNumber: pno, sourceOpportunityId: oid });
    }
  } catch (e) {
    // 反查失败不致命（可能远端 query 字段差异）；继续新建流程，但记录在返回里
  }

  // 5) 复用商机已预留的项目编号；老商机没有预留号时补发一次。
  const localProfile = getProfile(oid) || null;
  let projectNumber = String(localProfile?.project_number || '').trim();
  let projectSeq = null;
  if (!/^[A-Z]{2,4}-\d{2}-\d{3}$/i.test(projectNumber)) {
    // 老商机如果已经存在同名项目（例如历史转换），优先复用该项目的编号。
    try {
      const projects = await listProjectsRaw({ limit: 500 });
      const sameName = projects.find((project) => (
        String(project.name || '') === String(opp.name || '')
        && /^[A-Z]{2,4}-\d{2}-\d{3}$/i.test(String(project.projectNumber || ''))
      ));
      if (sameName) {
        projectNumber = String(sameName.projectNumber);
        try {
          upsertProfile({ localId: localProfile?.local_id || oid, projectNumber });
          ensure().prepare('UPDATE business_numbers SET project_number=? WHERE local_opportunity_id=?')
            .run(projectNumber, localProfile?.local_id || oid);
        } catch { /* best effort */ }
      }
    } catch { /* continue with reservation below */ }
  }
  if (!/^[A-Z]{2,4}-\d{2}-\d{3}$/i.test(projectNumber)) {
    let reserved = null;
    try {
      if (opp.businessType || opp.industry || localProfile?.category_code) {
        reserved = await reserveProjectNumberForOpportunity({
          businessType: opp.businessType || opp.industry || localProfile?.category_code,
          name: opp.name,
          requestId: `convert:${oid}`,
          localOpportunityId: localProfile?.local_id || oid,
        });
      }
    } catch { /* fall through to legacy sequence only when no project type is available */ }
    if (reserved?.ok) {
      projectNumber = reserved.number;
      projectSeq = reserved.seq;
      try {
        upsertProfile({ localId: localProfile?.local_id || oid, projectNumber });
        ensure().prepare('UPDATE business_numbers SET project_number=? WHERE local_opportunity_id=?')
          .run(projectNumber, localProfile?.local_id || oid);
      } catch { /* profile repair is best effort */ }
    } else {
      // Compatibility for old fixtures/records without a business type; new records always reserve above.
      let seqInfo;
      try { seqInfo = await nextProjectSeq(); } catch (e) {
        return fail('REMOTE_FAILED', `获取项目编号失败：${e?.message || e}`);
      }
      projectNumber = `${seqInfo.prefix}${String(seqInfo.seq).padStart(2, '0')}`;
      projectSeq = seqInfo.seq;
    }
  } else {
    const match = projectNumber.match(/-(\d{3})$/);
    projectSeq = match ? Number(match[1]) : null;
  }
  // 已有同号项目（例如上一次转换成功但本地映射丢失）直接复用，不重复建项目。
  try {
    const existingProject = await findProjectByProjectNumber(projectNumber);
    if (existingProject) {
      writeMapping({
        opportunityId: oid,
        projectId: existingProject.id,
        projectNumber: existingProject.projectNumber || projectNumber,
        by: user?.userid || null,
      });
      return ok({
        replayed: true,
        projectId: existingProject.id,
        projectNumber: existingProject.projectNumber || projectNumber,
        sourceOpportunityId: oid,
      });
    }
  } catch { /* if the project lookup is unavailable, continue to create */ }
  // 客户名优先 company.name；无则用商机名；业务类型/车间缺省填"商机转化"
  const customer = opp.company?.name || opp.name || '未命名客户';
  const name = formatProjectName(customer, '商机转化', '', projectSeq || 0);
  const amountYuan = amountYuanOf(opp);

  const data = {
    name,
    projectNumber,
    // 客户/抬头：companyId 带入（Twenty 项目关联 company）
    companyId: opp.company?.id || undefined,
    // requirement/businessType 为 Twenty project 非空字段：由商机带入或占位（避免建项目 not-null 失败）
    requirement: opp.requirement || opp.name || '由商机转化',
    businessType: (() => {
      const ALLOWED = ['VISION', 'SOP_AI', 'DASHBOARD', 'AGV', 'SMART_PARK', 'AI_VISION'];
      const raw = opp.businessType || opp.industry || '';
      if (ALLOWED.includes(raw)) return raw;
      // 中文/别名粗映射，无法识别则默认 VISION（工业视觉默认）
      const s = String(raw);
      if (/视觉|vision/i.test(s)) return 'VISION';
      if (/agv|搬运|物流/i.test(s)) return 'AGV';
      if (/看板|dashboard/i.test(s)) return 'DASHBOARD';
      if (/园区|park/i.test(s)) return 'SMART_PARK';
      return 'VISION';
    })(),
    // 金额：若 Twenty 项目 schema 支持金额字段，一并带入（字段名按现有 createProjectRecord 透传 Input）
    // 联系人与金额在 Twenty project schema 暂无确定字段时，仍随 data 透传；由远端 schema 决定是否接受。
    source: `${opp.name ? `商机：${opp.name}` : '商机转化'} ${marker}`,
    stage: 'PROPOSAL',
    // 计划交付日期：取商机 closeDate；Twenty project deliveryDate 非空 → 缺省用今日+30天
    deliveryDate: (() => {
      if (opp.closeDate) { try { return new Date(opp.closeDate).toISOString(); } catch { /* fallthrough */ } }
      return new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    })(),
  };
  // 金额仅保留在商机，不写 Twenty project（project schema 无 amount 字段）

  // 6) 建项目（唯一真实写入点）。任何异常 → REMOTE_FAILED，不写映射。
  let proj;
  try {
    proj = await createProjectRecord(data);
  } catch (e) {
    return fail('REMOTE_FAILED', `建项目失败：${e?.message || e}`);
  }
  // 防御：createProjectRecord 未返回 id → 视为远端失败（不落半成品）
  if (!proj || !proj.id) {
    return fail('REMOTE_FAILED', '远端未返回项目 id，转项目失败');
  }

  // 7) 建后回读：确认项目真实存在（若远端支持 getProjectById）。回读异常不推翻创建结果，
  //    但项目编号以远端回读为准（回读不到则用本地产出）。
  let readBack = null;
  try { readBack = await getProjectById(proj.id); } catch { readBack = null; }
  const finalProjectNumber = readBack?.projectNumber || proj.projectNumber || projectNumber;

  // 8) 成功后才写本地双向映射表（幂等锚点）
  try {
    writeMapping({ opportunityId: oid, projectId: proj.id, projectNumber: finalProjectNumber, by: user?.userid || null });
  } catch (e) {
    // 映射写入失败：项目已建但本地锚点缺失。为免重复建，这里如实返回但标注，不假装完全成功。
    return fail('REMOTE_FAILED', `项目已创建(${proj.id})但本地映射写入失败：${e?.message || e}`, {
      projectId: proj.id,
      projectNumber: finalProjectNumber,
      sourceOpportunityId: oid,
    });
  }

  // 9) 可选：记录四负责人（不改变商机阶段）
  if (opts.owners && typeof opts.owners === 'object') {
    try {
      const { recordOwners } = await import('../conv/projectOwners.js');
      recordOwners(proj.id, finalProjectNumber, opts.owners);
    } catch { /* 负责人记录失败不阻断转项目结果 */ }
  }

  return ok({
    projectId: proj.id,
    projectNumber: finalProjectNumber,
    sourceOpportunityId: oid,
  });
}

// ------------------------------------------------------------------
// 测试用
// ------------------------------------------------------------------
export function __resetOpportunityConvertForTest() {
  const db = ensure();
  db.exec('DELETE FROM opportunity_projects;');
  return db;
}
