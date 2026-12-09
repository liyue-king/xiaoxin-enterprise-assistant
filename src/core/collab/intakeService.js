/**
 * V4 §9.2/§16：立项→派单→接单 统一服务
 * 六项校验 → 建项目(Twenty) → 记录四负责人 → 建首任务(Twenty) → 登记协作库 task_work(可被网页接单) → 通知 outbox
 * 幂等：同一 draftId 只建一次（source marker）。真实写入；失败分步返回。
 */
import { createLogger } from '../../logger.js';
import { config } from '../../config.js';
import { validateIntake, formatProjectName, STAGES } from '../state.js';
import { nextProjectSeq, createProjectRecord, createTaskRecord, findProjectBySourceMarker, memberIdOf } from '../repo.js';
import { recordOwners, getOwners } from '../conv/projectOwners.js';
import { seedTaskFromTwenty } from './actions.js';
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction } from '../authz.js';
import { saveIntakeExtras } from './intakeExtras.js';

const log = createLogger(config.app.logLevel);
const BT = { 工业视觉:'VISION', SOP视觉AI识别:'SOP_AI', 可视化平台:'DASHBOARD', AGV集成:'AGV', 智慧园区:'SMART_PARK', AI智慧视觉:'AI_VISION' };
/** 立项幂等锁：draftId → Promise（在途） */
const INFLIGHT = new Map();

function queueNotify(db, event, recipient, payload, dedupeKey) {
  try { db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(uid('ob'), event, recipient||null, JSON.stringify(payload||{}), 'PENDING', dedupeKey||null, nowSql()); } catch {}
}

/**
 * @param info { customer,businessType,workshop,requirement,source,deliveryDate, draftId?, owners:{business,technical,commerce,finance}, task?:{title,dueAt,dueDays} }
 */
export async function createAndDispatch(user, info) {
  if (!canDoAction(user, 'project.create')) return { ok: false, code: 'FORBIDDEN', message: '当前岗位无权立项' };
  const v = validateIntake(info);
  if (!v.ok) return { ok: false, code: 'INCOMPLETE', missing: v.missing, message: '缺少：' + v.missing.join('、') };
  // 四负责人齐全（V4：缺项不正式立项派单）
  const owners = info.owners || {};
  const missOwners = ['business','technical','commerce','finance'].filter(k => !owners[k]);
  if (missOwners.length) return { ok: false, code: 'OWNERS_MISSING', message: '四位负责人不齐：' + missOwners.join('、') };

  const marker = info.draftId ? `[draft:${info.draftId}]` : '';
  if (marker) { const dup = await findProjectBySourceMarker(marker); if (dup) return { ok: true, duplicate: true, projectId: dup.id, projectNumber: dup.projectNumber, message: `该立项已创建（${dup.projectNumber}），未重复建单。` }; }

  // V4 §16.5 幂等键：同一 draftId 在途时加进程内锁，防双击/重试并发双建
  if (info.draftId) {
    if (INFLIGHT.has(info.draftId)) {
      // 若已有同键在途，等待其完成后按 marker 返回结果
      try { await INFLIGHT.get(info.draftId); } catch { /* ignore */ }
      const dup2 = await findProjectBySourceMarker(marker);
      if (dup2) return { ok: true, duplicate: true, projectId: dup2.id, projectNumber: dup2.projectNumber, message: `该立项已创建（${dup2.projectNumber}），未重复建单。` };
    }
  }
  let resolveLock; const lockPromise = new Promise((r) => { resolveLock = r; });
  if (info.draftId) INFLIGHT.set(info.draftId, lockPromise);
  try {

  const seqInfo = await nextProjectSeq();
  const projectNumber = `${seqInfo.prefix}${String(seqInfo.seq).padStart(2,'0')}`;
  const name = formatProjectName(info.customer, info.businessType, info.workshop, seqInfo.seq);
  const data = {
    name, projectNumber, businessType: BT[info.businessType] || info.businessType,
    workshop: info.workshop, requirement: info.requirement,
    source: marker ? `${info.source} ${marker}` : info.source,
    deliveryDate: new Date(info.deliveryDate).toISOString(), stage: 'PROPOSAL', companyId: info.companyId || undefined,
  };
  // 1) 建项目
  let proj;
  try {
    proj = globalThis.__BOT_TEST_PROJECT_FACTORY__
      ? await globalThis.__BOT_TEST_PROJECT_FACTORY__(data)
      : await createProjectRecord(data);
  }
  catch (e) { return { ok: false, code: 'PROJECT_FAILED', message: '建项目失败：' + e.message }; }
  // 2) 四负责人
  recordOwners(proj.id, proj.projectNumber, owners);
  // 2.5) 立项扩展字段（预算/毛利/付款/交付/验收/竞品/决策人/赢率/分级 + 附件）
  try { saveIntakeExtras(proj.id, { ...(info.extras || {}), attachmentId: info.attachmentId || (info.extras || {}).attachmentId || '' }); } catch { /* 扩展字段失败不影响主流程 */ }
  // 3) 首任务（默认：技术负责人编制技术方案；期限=交付日期前 5 天或 +5 天）
  const tech = owners.technical;
  const dueAt = info.task?.dueAt || new Date(new Date(info.deliveryDate).getTime() - 5*86400_000).toISOString();
  let taskRes = null;
  try {
    const t = globalThis.__BOT_TEST_TASK_FACTORY__
      ? await globalThis.__BOT_TEST_TASK_FACTORY__({ title: `【${tech}】编制技术方案：${proj.name}`, projectId: proj.id, assigneeName: tech, dueAt })
      : await createTaskRecord({
        title: `【${tech}】编制技术方案：${proj.name}`,
        projectId: proj.id, assigneeName: tech, dueAt,
      });
    taskRes = t;
    // 4) 登记协作库（可被网页接单）
    const db = ensureCollab();
    seedTaskFromTwenty({ id: t.id, title: `编制技术方案：${proj.name}`, projectId: proj.id, projectNumber: proj.projectNumber, assigneeName: tech, creatorUserId: user.userid, dueAt });
    queueNotify(db, 'task.assigned', tech, { taskId: t.id, title: `编制技术方案：${proj.name}`, project: proj.projectNumber, assignee: tech }, `assign:${t.id}`);
  } catch (e) {
    return { ok: true, partial: true, projectId: proj.id, projectNumber: proj.projectNumber, message: `项目已建（${proj.projectNumber}），但派单失败：${e.message}（不重复建项目，可补派单）。` };
  }
  log.info(`[立项派单] ${user.name} ${proj.projectNumber} → 技术任务给 ${tech}`);
  return {
    ok: true, projectId: proj.id, projectNumber: proj.projectNumber, name: proj.name, taskId: taskRes.id,
    message: `✅ 已立项并派单\n项目：${proj.projectNumber} ${proj.name}\n技术负责人：${tech}（任务已登记，可网页接单）\n四负责人：业务${owners.business}/技术${owners.technical}/商务${owners.commerce}/财务${owners.finance}`,
  };
  } finally {
    if (info.draftId) { INFLIGHT.delete(info.draftId); try { resolveLock && resolveLock(); } catch { } }
  }
}
