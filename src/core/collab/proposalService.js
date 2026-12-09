/**
 * V4 §9.3 方案/BOM 版本化提交与绑定版本审核（统一服务）
 * - 提交：交付物校验 → 版本+1（不可覆盖，旧版标记 SUPERSEDED）→ 驱动项目阶段 REVIEW + 通知商务
 * - 审核 approve/return：绑定具体版本；旧版不能批准新版；已处理不能重复；退回需原因 → 驱动阶段
 */
import { createLogger } from '../../logger.js';
import { config } from '../../config.js';
import { findProjectsRaw, getProjectById } from '../repo.js';
import { submitProposalVersion, decideProposalVersion, listProposalVersions, latestProposal } from '../store.js';
import { advanceProject } from '../flow.js';
import { ensureCollab, uid, nowSql } from './schema.js';
import { getOwners } from '../conv/projectOwners.js';
import { canAccessProject, canDoAction } from '../authz.js';
import { authorizeArtifactRead } from './artifactAccess.js';

const log = createLogger(config.app.logLevel);
function notify(event, recipient, payload, key) {
  try { const db = ensureCollab(); db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(uid('ob'), event, recipient || null, JSON.stringify(payload || {}), 'PENDING', key || null, nowSql()); } catch { }
}

function actionKey(prefix, requestId) {
  const id = String(requestId || '').trim();
  return id ? `${prefix}:${id}` : null;
}

function readAction(id) {
  if (!id) return null;
  const row = ensureCollab().prepare('SELECT * FROM actions WHERE id=?').get(id);
  if (!row) return null;
  let result = null;
  try { result = row.result ? JSON.parse(row.result) : null; } catch { /* legacy malformed */ }
  return { ...row, result };
}

function claimAction(id, actor, type, targetId, payload) {
  if (!id) return { claimed: true };
  const db = ensureCollab();
  const inserted = db.prepare(
    "INSERT OR IGNORE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?, 'EXECUTING',NULL,?)",
  ).run(id, actor || null, type, targetId || null, JSON.stringify(payload || {}), nowSql());
  if (inserted.changes === 1) return { claimed: true };
  const row = readAction(id);
  if (
    !row
    || String(row.actor || '') !== String(actor || '')
    || String(row.type || '') !== String(type || '')
    || String(row.target_id || '') !== String(targetId || '')
  ) {
    return {
      claimed: false,
      replayed: false,
      result: {
        ok: false,
        code: 'CONFLICT',
        message: '同一 requestId 已用于其他业务操作',
      },
    };
  }
  if (row?.status === 'DONE') {
    return { claimed: false, replayed: true, result: row.result || { ok: true } };
  }
  if (row?.status === 'FAILED') {
    return {
      claimed: false,
      replayed: true,
      result: row.result || { ok: false, code: 'REQUEST_FAILED' },
    };
  }
  return {
    claimed: false,
    replayed: false,
    result: { ok: false, code: 'IN_PROGRESS', message: '同一请求正在处理中，请先查询结果' },
  };
}

function finishAction(id, result) {
  if (!id) return;
  ensureCollab().prepare(
    "UPDATE actions SET status='DONE',result=? WHERE id=?",
  ).run(JSON.stringify(result || { ok: true }), id);
}

function failAction(id, error) {
  if (!id) return;
  ensureCollab().prepare(
    "UPDATE actions SET status='FAILED',result=? WHERE id=?",
  ).run(JSON.stringify(error || { ok: false }), id);
}

function validateProposalAttachments(user, files) {
  if (!Array.isArray(files)) return { ok: true };
  for (const file of files) {
    const id = typeof file === 'string'
      ? file
      : String(file?.artifactId || file?.id || '').trim();
    if (!id) return { ok: false, code: 'INVALID_ATTACHMENT', message: '方案附件缺少有效文件标识' };
    const access = authorizeArtifactRead(user, id);
    if (!access.ok) {
      return {
        ok: false,
        code: 'ATTACHMENT_FORBIDDEN',
        message: '方案附件不存在或当前用户无权使用',
      };
    }
  }
  return { ok: true };
}

function ownerMatches(user, owner) {
  const value = typeof owner === 'object' ? owner?.userid || owner?.name : owner;
  return Boolean(
    value
    && (
      String(value) === String(user?.userid || '')
      || String(value) === String(user?.name || '')
    )
  );
}

function canUseProjectStage(user, project, stageAction) {
  if (canAccessProject(user, project, { stageRoles: true })) return true;
  const owners = getOwners(project.id) || {};
  const stage = String(project.stage || '').toUpperCase();
  if (
    stageAction === 'submit'
    && ['COLLECTING', 'PROPOSAL', 'REVISION'].includes(stage)
  ) {
    return ownerMatches(user, owners.technical);
  }
  if (stageAction === 'review' && ['PROPOSAL', 'REVIEW'].includes(stage)) {
    return ownerMatches(user, owners.commerce);
  }
  return false;
}

async function oneProject(keyword) {
  // 支持 UUID（projectId）或关键字
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(keyword))) {
    const p = await getProjectById(keyword);
    return p ? { project: p } : { err: '项目不存在' };
  }
  const list = await findProjectsRaw(keyword);
  if (!list.length) return { err: '没找到项目' };
  if (list.length > 1) return { err: '项目不唯一，请说更具体' };
  return { project: list[0] };
}

export async function submitProposalVersionFor(projectIdOrKeyword, user, info) {
  const { project, err } = await oneProject(projectIdOrKeyword);
  if (err) return { ok: false, message: err };
  if (!canUseProjectStage(user, project, 'submit')) {
    return { ok: false, code: 'FORBIDDEN', message: '无权提交该项目的方案' };
  }
  if (!canDoAction(user, 'proposal.submit')) {
    return { ok: false, code: 'FORBIDDEN', message: '当前岗位无权提交方案' };
  }
  const attachmentCheck = validateProposalAttachments(user, info.files);
  if (!attachmentCheck.ok) return attachmentCheck;
  const key = actionKey('proposal:submit', info.requestId || info.actionId);
  const claim = claimAction(key, user.userid, 'proposal.submit', project.id, info);
  if (!claim.claimed) return claim.replayed ? { ...claim.result, replayed: true } : claim.result;
  const r = submitProposalVersion(project.id, {
    technicalSummary: info.technicalSummary, estimateSummary: info.estimateSummary,
    bom: info.bom, files: info.files, baselineVersion: info.baselineVersion,
    submitter: user.name, submitterRole: user.roleCode,
  });
  if (!r.ok) {
    failAction(key, r);
    return r;
  }
  const submitted = {
    ok: true,
    version: r.proposal.version,
    projectId: project.id,
    proposal: r.proposal,
    message: `已提交方案 V${r.proposal.version}`,
  };
  finishAction(key, submitted);
  // 推进到商务审核
  const adv = await advanceProject(user, project.projectNumber || project.id, 'submit_proposal', { checks: { deliverablesComplete: true } });
  // 通知商务审核人：优先 info.reviewer，否则取项目四负责人中的「商务」
  let reviewer = info.reviewer || null;
  if (!reviewer) { const ow = getOwners(project.id) || {}; reviewer = ow.commerce || null; }
  notify('review.requested', reviewer, { project: project.projectNumber, version: r.proposal.version, by: user.name }, `reviewreq:${project.id}:v${r.proposal.version}`);
  log.info(`[方案提交] ${user.name} ${project.projectNumber} V${r.proposal.version}`);
  return { ...submitted, stageAdvanced: adv.ok, message: `📄 已提交方案 V${r.proposal.version}（技术+BOM+商务摘要），并送商务审核。` };
}

export async function decideProposalVersionFor(projectIdOrKeyword, user, {
  version,
  decision,
  reason,
  requestId,
  actionId,
}) {
  const { project, err } = await oneProject(projectIdOrKeyword);
  if (err) return { ok: false, message: err };
  if (!canUseProjectStage(user, project, 'review')) {
    return { ok: false, code: 'FORBIDDEN', message: '无权审核该项目的方案' };
  }
  if (!canDoAction(user, 'review.decide')) {
    return { ok: false, code: 'FORBIDDEN', message: '仅商务/管理员可审核方案' };
  }
  const key = actionKey('proposal:decide', requestId || actionId);
  const claim = claimAction(
    key,
    user.userid,
    'proposal.decide',
    project.id,
    { version, decision, reason },
  );
  if (!claim.claimed) return claim.replayed ? { ...claim.result, replayed: true } : claim.result;
  const dec = decideProposalVersion(project.id, Number(version), { decision, reviewer: user.name, reason });
  if (!dec.ok) {
    failAction(key, dec);
    return dec;
  }
  const decided = {
    ok: true,
    version,
    decision,
    message: decision === 'approve' ? `已审核通过 V${version}` : `已退回 V${version}：${reason}`,
  };
  finishAction(key, decided);
  // 驱动阶段：通过→商务跟进；退回→方案修改
  const ev = decision === 'approve' ? 'approve_review' : 'request_revision';
  const adv = await advanceProject(user, project.projectNumber || project.id, ev, { reason: reason || '' });
  // 审核结果通知方案提交人（可在 payload 中追溯版本/结论）
  const submitter = dec.proposal && dec.proposal.submitter ? dec.proposal.submitter : null;
  notify(decision === 'approve' ? 'review.approved' : 'review.returned', submitter, { project: project.projectNumber, version, reason: reason || '', by: user.name }, `reviewdec:${project.id}:v${version}`);
  log.info(`[方案审核] ${user.name} ${project.projectNumber} V${version} → ${decision}`);
  return { ...decided, stageAdvanced: adv.ok, message: decision === 'approve' ? `✅ 已审核通过 V${version}` : `↩️ 已退回 V${version}：${reason}` };
}

export function proposalHistory(projectId) {
  return { versions: listProposalVersions(projectId), latest: latestProposal(projectId) };
}
