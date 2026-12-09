/**
 * 小新 · 业务流程编排（A 阶段闭环）
 *
 * 把「纯规则（state.js）」「数据访问（repo.js）」「权限（authz.js）」
 * 串成受控动作。所有写操作必须经过这里，禁止 router 直接调用 updateProject。
 *
 * 关键原则：
 *   · 缺条件不流转、缺人不推进
 *   · 派单失败不报成功
 *   · 立项重复提交只建一次
 */
import { createLogger } from '../logger.js';
import { config } from '../config.js';
import {
  validateIntake,
  resolveCompany,
  EVENTS,
  STAGES,
  formatProjectName,
} from './state.js';
import {
  setDb,
  getDb,
  findCompanies,
  nextProjectSeq,
  createProjectRecord,
  findProjectBySourceMarker,
  getProjectById,
  findProjectsRaw,
  updateProjectStage,
  createTaskRecord,
  memberIdOf,
} from './repo.js';
import { assertAction, canAccessProject, nameOfUserid } from './authz.js';

const log = createLogger(config.app.logLevel);

export { setDb, getDb };

const BUSINESS_TYPE_MAP = {
  工业视觉: 'VISION',
  SOP视觉AI识别: 'SOP_AI',
  可视化平台: 'DASHBOARD',
  AGV集成: 'AGV',
  智慧园区: 'SMART_PARK',
  AI智慧视觉: 'AI_VISION',
  备品备件: 'BJ',
};
export const BUSINESS_TYPES = BUSINESS_TYPE_MAP;

function idempotencyMarker(draftId) {
  return draftId ? `[draft:${draftId}]` : '';
}

/**
 * 立项（确认建项目）。
 * @param info { customer, businessType, workshop, requirement, source, deliveryDate, draftId?, ownerUserid? }
 */
export async function confirmIntake(user, info) {
  try {
    assertAction(user, 'project.create');
  } catch (e) {
    return { ok: false, code: 'FORBIDDEN', message: `⛔ ${e.message}` };
  }

  const v = validateIntake(info);
  if (!v.ok) {
    return {
      ok: false,
      code: 'INCOMPLETE',
      message:
        `⛔ 信息不全，无法立项\n\n缺少 ${v.missing.length} 项：\n` +
        v.missing.map((m) => `  · ${m}`).join('\n') +
        `\n\n_六项不全不生成编号，不允许向下派任务_`,
    };
  }

  const marker = idempotencyMarker(info.draftId);
  if (marker) {
    const dup = await findProjectBySourceMarker(marker);
    if (dup) {
      return {
        ok: true,
        duplicate: true,
        projectNumber: dup.projectNumber,
        message: `ℹ️ 该立项已创建过，未重复建单。\n\n**编号**：${dup.projectNumber}`,
      };
    }
  }

  const candidates = await findCompanies(info.customer);
  const resolved = resolveCompany(candidates, info.customer);
  if (resolved.kind === 'ambiguous') {
    return {
      ok: false,
      code: 'AMBIGUOUS_COMPANY',
      message:
        `⚠️ 找到 ${resolved.candidates.length} 个相似客户，请说明是哪一个（回复客户全名）：\n\n` +
        resolved.candidates.map((c, i) => `${i + 1}. ${c.name}`).join('\n'),
      candidates: resolved.candidates,
    };
  }
  const company = resolved.kind === 'unique' ? resolved.company : null;

  const businessTypeCode = BUSINESS_TYPE_MAP[info.businessType] || info.businessType;
  let seqInfo = await nextProjectSeq();
  const projectNumber = `${seqInfo.prefix}${String(seqInfo.seq).padStart(2, '0')}`;
  const name = formatProjectName(info.customer, info.businessType, info.workshop, seqInfo.seq);

  const data = {
    name,
    projectNumber,
    businessType: businessTypeCode,
    workshop: info.workshop,
    requirement: info.requirement,
    source: marker ? `${info.source} ${marker}` : info.source,
    deliveryDate: new Date(info.deliveryDate).toISOString(),
    stage: 'PROPOSAL',
    companyId: company?.id || undefined,
    ownerId: info.ownerUserid ? memberIdOf(info.ownerUserid) || undefined : undefined,
  };

  let created;
  const actionId = `intake:${info.draftId || projectNumber}`;
  try {
    // M19：带外部回查的创建，超时/未知结果不盲目重复创建
    const { createWithReconcile } = await import('./conv/crmRefs.js');
    const res = await createWithReconcile({
      actionId,
      objectType: 'project',
      createFn: async () => {
        try {
          return await createProjectRecord(data);
        } catch (err) {
          if (/unique|duplicate/i.test(err.message)) {
            seqInfo = await nextProjectSeq();
            const pn2 = `${seqInfo.prefix}${String(seqInfo.seq).padStart(2, '0')}`;
            return createProjectRecord({
              ...data,
              projectNumber: pn2,
              name: formatProjectName(info.customer, info.businessType, info.workshop, seqInfo.seq),
            });
          }
          throw err;
        }
      },
      findFn: marker ? async () => findProjectBySourceMarker(marker) : null,
    });
    if (!res.ok) {
      return { ok: false, code: res.code, message: res.message };
    }
    created = res.created;
  } catch (err) {
    throw err;
  }

  log.info(`[立项] ${user.name} 创建 ${created.projectNumber}`);

  let assignMsg = '';
  const techOwner = info.owners?.technical || (info.ownerUserid ? nameOfUserid(info.ownerUserid) : '');
  try {
    const t = await createTaskRecord({
      title: `编制技术方案：${created.name}`,
      projectId: created.id,
      assigneeMemberId: data.ownerId || undefined,
      assigneeName: techOwner || null,
      dueAt: new Date(Date.now() + 5 * 86400_000).toISOString(),
    });
    // V4 §16：统一动作服务——Bot 建的任务也登记协作库，网页端"我的任务"可见并可办理
    try {
      const { seedTaskFromTwenty } = await import('./collab/actions.js');
      seedTaskFromTwenty({
        id: t.id, title: `编制技术方案：${created.name}`, projectId: created.id, projectNumber: created.projectNumber,
        assigneeName: techOwner || null, creatorUserId: user.userid || null, dueAt: new Date(Date.now() + 5 * 86400_000).toISOString(),
      });
    } catch (e) { log.warn('登记协作库任务失败：' + e.message); }
    assignMsg = techOwner
      ? `\n已派单：**编制技术方案** → ${techOwner}`
      : `\n⚠️ 未指定负责人，已建方案任务但未指派，请管理员指定负责人（不虚报派单成功）。`;
  } catch (err) {
    log.warn(`派首单失败 ${created.projectNumber}: ${err.message}`);
    assignMsg = `\n⚠️ 项目已建，但派首单失败：${err.message}（可稍后重试，不重复建项目）`;
  }

  // 记录四负责人槽位（sidecar，V3 §14 project_owners）
  if (info.owners) {
    try {
      const { recordOwners } = await import('./conv/projectOwners.js');
      recordOwners(created.id, created.projectNumber, info.owners);
    } catch (e) {
      log.warn(`记录四负责人失败：${e.message}`);
    }
  }

  return {
    ok: true,
    duplicate: false,
    projectId: created.id,
    projectNumber: created.projectNumber,
    name: created.name,
    message:
      `✅ 立项成功\n\n**编号**：${created.projectNumber}\n**名称**：${created.name}\n**阶段**：方案编制` +
      assignMsg,
  };
}

/**
 * 统一流转入口（§4.2 事件）。禁止通过通用字段更新直接改阶段。
 */
export async function advanceProject(user, keyword, event, opts = {}) {
  try {
    assertAction(user, 'project.advance');
  } catch (e) {
    return { ok: false, message: `⛔ ${e.message}` };
  }
  if (!EVENTS[event]) {
    return { ok: false, message: `⛔ 未知流转事件「${event}」` };
  }

  const list = await findProjectsRaw(keyword);
  if (!list.length) return { ok: false, message: `没找到匹配「${keyword}」的项目。` };
  if (list.length > 1) {
    return {
      ok: false,
      code: 'AMBIGUOUS_PROJECT',
      message:
        `找到 ${list.length} 个项目，请说得更具体（或直接说编号）：\n\n` +
        list.map((p, i) => `${i + 1}. ${p.name}\n   ${p.projectNumber}`).join('\n'),
    };
  }
  const project = await getProjectById(list[0].id);

  if (!canAccessProject(user, project, { stageRoles: true })) {
    return { ok: false, message: `⛔ 你不在该项目范围内，无法操作。` };
  }

  const checks = opts.checks ?? {};
  const ev = EVENTS[event];

  if (ev.requires.includes('ownerAssigned') && checks.ownerAssigned === undefined) {
    checks.ownerAssigned = Boolean(project.ownerMemberId);
  }
  if (ev.requires.includes('intakeComplete') && checks.intakeComplete === undefined) {
    checks.intakeComplete = validateIntake({
      customer: project.company?.name,
      businessType: project.businessType,
      workshop: project.workshop,
      requirement: project.requirement,
      source: project.source,
      deliveryDate: project.deliveryDate,
    }).ok;
  }
  if (ev.requires.includes('companyUnique') && checks.companyUnique === undefined) {
    checks.companyUnique = Boolean(project.company?.id);
  }
  if (ev.requires.includes('deliverablesComplete') && checks.deliverablesComplete === undefined) {
    const { deliverablesComplete } = await import('./store.js');
    checks.deliverablesComplete = deliverablesComplete(project.id);
  }
  if (ev.requires.includes('reasonFilled') && checks.reasonFilled === undefined) {
    checks.reasonFilled = Boolean(opts.reason && String(opts.reason).trim());
  }

  const { planTransition } = await import('./state.js');
  const plan = planTransition({
    event,
    userRole: user.roleCode,
    currentStage: project.stage,
    checks,
    projectRevision: opts.projectRevision,
    expectedRevision: opts.expectedRevision,
  });
  if (!plan.ok) {
    return { ok: false, code: plan.code, message: `⛔ ${plan.error}` };
  }

  // 合同实施门禁（任务书 §6/§7 服务端不可绕过）：进入履约阶段的受控事件先过门禁。
  // 用明确的「进入实施阶段」事件名单（ENTER_DELIVERING_EVENTS），不靠字符串随意匹配。
  {
    const { actionForEvent, check: gateCheck } = await import('./collab/implementationGate.js');
    const implAction = actionForEvent(event);
    if (implAction) {
      const gate = gateCheck(user, project.id, implAction, {
        project, requestId: opts.requestId, expectedRevision: opts.expectedRevision,
      });
      if (!gate.allowed) {
        return {
          ok: false,
          code: gate.blockers[0]?.code || 'IMPLEMENTATION_BLOCKED',
          blocked: true,
          blockers: gate.blockers,
          contractId: gate.contractId,
          implementationStatus: gate.implementationStatus,
          message: `⛔ 未通过合同实施门禁，暂不能进入履约：\n` +
            gate.blockers.map((b) => `  · ${b.message}（${b.code}）`).join('\n'),
        };
      }
    }
  }

  await updateProjectStage(project.id, plan.to);

  let assignMsg = '';
  const taskSpec = ON_SUCCESS_TASK[plan.onSuccess];
  if (taskSpec) {
    const memberId = project.ownerMemberId || memberIdOf(user.userid);
    if (!memberId) {
      assignMsg = `\n⚠️ 该阶段需要派给负责人，但项目未指定负责人，任务未指派（请管理员指定后再推进后续）。`;
    } else {
      try {
        await createTaskRecord({
          title: `${taskSpec.title}：${project.name}`,
          projectId: project.id,
          assigneeMemberId: memberId,
          assigneeName: project.ownerUserId ? nameOfUserid(project.ownerUserId) : user.name,
          dueAt: new Date(Date.now() + (taskSpec.days || 5) * 86400_000).toISOString(),
        });
        assignMsg = `\n已派单：**${taskSpec.title}**`;
      } catch (err) {
        assignMsg = `\n⚠️ 阶段已推进，但派单失败：${err.message}`;
      }
    }
  }

  log.info(`[流转] ${user.name} ${project.projectNumber}: ${project.stage} → ${plan.to} (${event})`);

  return {
    ok: true,
    fromStage: project.stage,
    fromStageName: STAGES[project.stage]?.name ?? project.stage,
    toStage: plan.to,
    toStageName: STAGES[plan.to]?.name ?? plan.to,
    label: plan.label,
    message:
      `✅ ${plan.label}成功\n\n**${project.name}**\n` +
      `${STAGES[project.stage]?.name ?? project.stage} → **${STAGES[plan.to]?.name ?? plan.to}**` +
      assignMsg,
  };
}

/**
 * 方案提交（§4.2 submit_proposal）：先落方案版本，再驱动流转。
 */
export async function submitProposal(user, keyword, info) {
  const list = await findProjectsRaw(keyword);
  if (!list.length) return { ok: false, message: `没找到匹配「${keyword}」的项目。` };
  if (list.length > 1) {
    return {
      ok: false,
      code: 'AMBIGUOUS_PROJECT',
      message: `找到 ${list.length} 个项目，请说得更具体：\n` + list.map((p, i) => `${i + 1}. ${p.name}（${p.projectNumber}）`).join('\n'),
    };
  }
  const project = await getProjectById(list[0].id);
  if (!canAccessProject(user, project, { stageRoles: true })) return { ok: false, message: `⛔ 你不在该项目范围内，无法操作。` };

  if (!['admin', 'solution'].includes(user.roleCode)) {
    return { ok: false, message: `⛔ 只有方案工程师/管理员可以提交方案。` };
  }
  if (!info?.technicalSummary || !info?.estimateSummary) {
    return { ok: false, message: `⛔ 提交审核需同时提供「技术方案摘要」和「商务审核摘要」（两个交付件）。` };
  }

  const { addProposal } = await import('./store.js');
  const rec = addProposal(project.id, {
    technicalSummary: info.technicalSummary,
    estimateSummary: info.estimateSummary,
    submitter: user.name,
    submitterRole: user.roleCode,
  });

  const r = await advanceProject(user, project.projectNumber || project.id, 'submit_proposal', {
    checks: { deliverablesComplete: true },
  });
  if (!r.ok) return r;
  return { ...r, version: rec.version, message: `📄 已提交方案 V${rec.version}（技术+商务摘要齐备）\n\n` + r.message };
}

/**
 * 商务审核决定（§4.2 approve_review / request_revision）。
 */
export async function decideReview(user, keyword, opts) {
  const list = await findProjectsRaw(keyword);
  if (!list.length) return { ok: false, message: `没找到匹配「${keyword}」的项目。` };
  if (list.length > 1) {
    return {
      ok: false,
      code: 'AMBIGUOUS_PROJECT',
      message: `找到 ${list.length} 个项目，请说得更具体：\n` + list.map((p, i) => `${i + 1}. ${p.name}（${p.projectNumber}）`).join('\n'),
    };
  }
  const project = await getProjectById(list[0].id);
  if (!canAccessProject(user, project, { stageRoles: true })) return { ok: false, message: `⛔ 你不在该项目范围内。` };

  const { latestProposal, addReview } = await import('./store.js');
  const p = latestProposal(project.id);
  if (!p) return { ok: false, message: `⛔ 该项目还没有提交方案，无法审核。` };

  if (opts.decision === 'return') {
    if (!opts.reason || !String(opts.reason).trim()) {
      return { ok: false, message: `⛔ 退回必须填写具体原因。` };
    }
    const r = await advanceProject(user, project.projectNumber || project.id, 'request_revision', {
      reason: opts.reason,
    });
    if (!r.ok) return r;
    addReview(project.id, { version: p.version, reviewer: user.name, decision: 'return', reason: opts.reason });
    return { ...r, message: `↩️ 已退回 V${p.version}，原因：${opts.reason}\n\n` + r.message };
  }

  const r = await advanceProject(user, project.projectNumber || project.id, 'approve_review', {});
  if (!r.ok) return r;
  addReview(project.id, { version: p.version, reviewer: user.name, decision: 'approve', reason: '' });
  return { ...r, message: `✅ 已审核通过 V${p.version}（审核通过不等于报价已发客户或已签约）\n\n` + r.message };
}

/** onSuccess → 下一阶段任务定义 */
const ON_SUCCESS_TASK = {
  assignProposalTask: { title: '编制技术方案', days: 5 },
  assignReviewTask:   { title: '商务审核方案与估算', days: 3 },
  assignRevisionTask: { title: '按意见修改方案', days: 3 },
  assignFollowupTask: { title: '商务跟进与报价准备', days: 5 },
  assignDeliveryTasks:{ title: '研发交付与实施', days: 10 },
  assignAcceptanceTask:{ title: '组织验收', days: 5 },
};
