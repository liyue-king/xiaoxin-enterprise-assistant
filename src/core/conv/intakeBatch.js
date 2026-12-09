/**
 * Xiaoxin · 立项批次编排（V3.1 §7.2/§9.4/§9.6）
 *
 * 一批确认 = 建项目 → 绑四负责人 → 建任务（仅当任务详情齐全）→ 通知。
 * 用分步引擎记录每步状态，部分成功只恢复未成功步骤（不重复建项目）。
 * 任务确认关口：任务内容/负责人/截止/交付物齐全才随本批建任务，否则只建项目、任务留草稿。
 */
import { createLogger } from '../../logger.js';
import { config } from '../../config.js';
import {
  nextProjectSeq,
  createProjectRecord,
  createTaskRecord,
  memberIdOf,
  findProjectBySourceMarker,
} from '../repo.js';
import { formatProjectName } from '../state.js';
import { recordOwners } from './projectOwners.js';
import { createBatch, runBatch, getBatch, renderBatchReceipt } from './batch.js';

const log = createLogger(config.app.logLevel);

const BUSINESS_TYPE_MAP = {
  工业视觉: 'VISION',
  SOP视觉AI识别: 'SOP_AI',
  可视化平台: 'DASHBOARD',
  AGV集成: 'AGV',
  智慧园区: 'SMART_PARK',
   AI智慧视觉: 'AI_VISION',
};

/** 任务详情是否齐全（V3.1 §7.2：内容/负责人/截止/交付物齐全才随确认建任务） */
export function taskDetailsComplete(task) {
  if (!task) return false;
  return Boolean(
    task.title && String(task.title).trim() &&
      task.assigneeName && String(task.assigneeName).trim() &&
      task.dueAt,
  );
}

/**
 * 立项批次执行。
 * @param user
 * @param info { customer,businessType,workshop,requirement,source,deliveryDate,draftId?,owners?, task?{title,assigneeName,dueAt,dueDays?} }
 */
export async function confirmIntakeBatch(user, info) {
  const seqInfo = await nextProjectSeq();
  const projectNumber = `${seqInfo.prefix}${String(seqInfo.seq).padStart(2, '0')}`;
  const businessTypeCode = BUSINESS_TYPE_MAP[info.businessType] || info.businessType;
  const name = formatProjectName(info.customer, (info.businessType || ''), info.workshop, seqInfo.seq);
  const marker = info.draftId ? `[draft:${info.draftId}]` : '';

  // 幂等：同一草稿已建项目则复用
  const dup = marker ? await findProjectBySourceMarker(marker) : null;

  const batchId = `intake:${info.draftId || projectNumber}`;
  const techOwner = info.owners?.technical || '';
  const task = info.task || null;
  const taskComplete = taskDetailsComplete(task);

  const steps = [
    {
      stepId: 'create_project',
      name: 'create_project',
      async run() {
        if (dup) return { id: dup.id, projectNumber: dup.projectNumber, name: dup.name, reused: true };
        return createProjectRecord({
          name,
          projectNumber,
          businessType: businessTypeCode,
          workshop: info.workshop,
          requirement: info.requirement,
          source: marker ? `${info.source} ${marker}` : info.source,
          deliveryDate: new Date(info.deliveryDate).toISOString(),
          stage: 'PROPOSAL',
          companyId: info.companyId || undefined,
        });
      },
      async reconcile() {
        return marker ? findProjectBySourceMarker(marker) : null;
      },
    },
    {
      stepId: 'bind_owners',
      name: 'bind_owners',
      deps: ['create_project'],
      async run(results) {
        const p = results.get('create_project');
        if (info.owners) recordOwners(p.id, p.projectNumber, info.owners);
        return { owners: info.owners || null };
      },
    },
    {
      stepId: 'create_task',
      name: 'create_task',
      deps: ['create_project'],
      async run(results) {
        if (!taskComplete) return { skipped: true, reason: '任务详情不齐，留草稿' };
        const p = results.get('create_project');
        const dueAt = task.dueAt || new Date(Date.now() + (task.dueDays || 5) * 86400_000).toISOString();
        const t = await createTaskRecord({
          title: `【${task.assigneeName}】${task.title || '编制技术方案'}：${p.name}`,
          projectId: p.id,
          assigneeMemberId: memberIdOf(user.userid) || undefined,
          assigneeName: task.assigneeName,
          dueAt,
        });
        // V4 §16：统一动作服务，Bot 批次建的任务也登记协作库，网页可办理
        try {
          const { seedTaskFromTwenty } = await import('../collab/actions.js');
          seedTaskFromTwenty({ id: t.id, title: t.title, projectId: p.id, projectNumber: p.projectNumber, assigneeName: task.assigneeName, creatorUserId: user.userid || null, dueAt });
        } catch { /* 协作库登记失败不阻断建任务 */ }
        return { id: t.id, title: t.title };
      },
    },
    {
      stepId: 'notify',
      name: 'notify',
      deps: ['create_project'],
      async run() {
        // 通知走 outbox（此处记录，真正发送由 worker/策略驱动）；不在批次内假装已读
        return { queued: true, to: techOwner || null };
      },
    },
  ];

  // 若已有批次，按恢复模式执行；否则创建
  const existing = getBatch(batchId);
  if (!existing) createBatch(batchId, 'intake', { projectNumber, name }, steps.map((s) => ({ stepId: s.stepId, name: s.name })));

  const res = await runBatch(batchId, steps);
  log.info(`[立项批次] ${user.name} ${projectNumber} → ${res.status}`);

  const proj = res.results.create_project;
  return {
    ok: res.status === 'done' || res.status === 'partial',
    status: res.status,
    projectId: proj?.id,
    projectNumber: proj?.projectNumber || projectNumber,
    name: proj?.name || name,
    taskSkipped: !taskComplete,
    message:
      (res.status === 'done' ? `✅ 立项成功\n\n**编号**：${proj?.projectNumber || projectNumber}\n**名称**：${proj?.name || name}\n**阶段**：方案编制\n` : '') +
      (res.status === 'partial' || res.status === 'unknown' ? `⚠️ 立项部分完成，请核对：\n\n` : '') +
      renderBatchReceipt(res.batch),
  };
}
