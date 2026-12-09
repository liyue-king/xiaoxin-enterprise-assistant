// Bot 与 HTTP 共用执行器；真实写入由业务服务鉴权。
import * as CD from './changeDraft.js';
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction } from '../authz.js';
import { canSeeOpportunity } from './visibility.js';

// ============================================================
// 执行器白名单动作（S4a §5/§7）
// ------------------------------------------------------------
// 只认下列受控动作码（op / 字段 / targetType 分派），**不接受任何自由 SQL/GraphQL/URL**
// 作为执行指令。未在白名单的 targetType 保持 FAILED 如实（不假装成功）。
// ============================================================
export const WHITELIST_OPS = Object.freeze({
  'opportunity.intake_confirm': 'opportunity.intake_confirm', // 确认建档（发号+写 Twenty）
  'opportunity.assign_owner': 'opportunity.assign_owner',     // 设主维护/决策/协作（setMembers）
  'opportunity.update_fields': 'opportunity.update_fields',   // 更新档案字段（upsertProfile）
  'project.intake_create': 'project.intake_create',           // 审核通过后真实立项
  'customer.create': 'customer.create',                       // 审核通过后真实建客户
  'contact.create': 'contact.create',                         // 审核通过后真实建联系人
  'project.convert': 'project.convert',                        // 商机转项目
  'contract.verify': 'contract.verify',                        // 合同核验
  'project.start_implementation': 'project.start_implementation', // 启动实施
});

/**
 * 判定某执行项应走的白名单动作（显式 op 优先；再按 targetType/字段推断）。
 * 返回白名单码，或 null（未命中 → 上层 FAILED 如实）。
 */
export function resolveWhitelistOp(it = {}) {
  const op = it.op != null ? String(it.op) : '';
  if (WHITELIST_OPS[op]) return WHITELIST_OPS[op];
  const tt = String(it.targetType || '');
  const field = String(it.field || '');
  // targetType 直映射
  if (tt === 'opportunity_intake') return WHITELIST_OPS['opportunity.intake_confirm'];
  if (tt === 'opportunity_assignment') return WHITELIST_OPS['opportunity.assign_owner'];
  if (tt === 'project_intake') return WHITELIST_OPS['project.intake_create'];
  if (tt === 'customer_intake') return WHITELIST_OPS['customer.create'];
  if (tt === 'contact_intake') return WHITELIST_OPS['contact.create'];
  if (tt === 'project' && /start_implementation|启动实施/i.test(field)) return WHITELIST_OPS['project.start_implementation'];
  if (tt === 'contract' || /contract/i.test(tt)) return WHITELIST_OPS['contract.verify'];
  // 字段名信号（仅白名单内的键，绝不把字段名当代码执行）
  if (/convert.*project|转项目|to_project/i.test(field)) return WHITELIST_OPS['project.convert'];
  if (/assign|owner|maintenance|collaborator/i.test(field)) return WHITELIST_OPS['opportunity.assign_owner'];
  return null;
}

export async function executeConfirmedDraft(user, draftId, executionList) {
  const A = await import('./actions.js');
  const M = await import('./meeting.js');
  const FN = await import('./funnel.js');
  const SA = await import('./stageAction.js');

  const results = [];

  // 商机接入草稿是“整张草稿一次建档”，字段项只是快照差异；
  // 不能先 markExecuting 再调用 confirmIntake：confirmIntake 自己会原子领取
  // EXECUTING 状态；提前置 EXECUTING 会让它误判为“正在建档”。
  const intakeItem = executionList.find((it) => String(it.targetType || '') === 'opportunity_intake');
  if (intakeItem) {
    const revision = Number(intakeItem.revision ?? 0);
    const outcome = await runWhitelistOp(user, 'opportunity.intake_confirm', {
      ...intakeItem,
      draftId,
      revision: Number.isFinite(revision) ? revision : undefined,
      requestId: `intake:${draftId}`,
    });
    const resultRef = outcome?.ok
      ? (outcome.resultRef || null)
      : { error: outcome?.message || '商机建档失败', code: outcome?.code || 'INTAKE_FAILED' };
    if (!outcome?.ok) {
      for (const it of executionList) {
        CD.markItemResult(user, draftId, it.itemId, { status: 'FAILED', resultRef });
      }
    }
    for (const it of executionList) {
      results.push({
        itemId: it.itemId,
        field: it.field,
        targetType: it.targetType,
        status: outcome?.ok ? 'SUCCEEDED' : 'FAILED',
        op: 'opportunity.intake_confirm',
        ...(outcome?.ok ? (outcome.extra || {}) : { reason: outcome?.message, code: outcome?.code }),
      });
    }
    let done = { status: outcome?.ok ? 'SUCCEEDED' : 'FAILED' };
    if (!outcome?.ok) {
      if (outcome?.code !== 'IN_PROGRESS') {
        try {
          const returned = CD.markReturnedForResubmit(
            draftId,
            `审核执行失败：${outcome?.message || '请修正后重新提交'}`,
          );
          if (returned?.ok) done = { status: 'READY' };
        } catch {
          // Keep the failed status if the draft cannot be returned.
        }
      }
    }
    return {
      ok: done.status === 'SUCCEEDED',
      code: done.code || done.status,
      draftStatus: done.status,
      results,
    };
  }

  const claim = CD.markExecuting(user, draftId);
  if (!claim.ok) return { ok: false, draftStatus: CD.getDraft(draftId, user).draft?.status, results: [], code: claim.code };

  // 逐项分派（尽量按白名单分派；白名单失败与未命中都如实回 FAILED，不假装成功）
  for (const it of executionList) {
    const { itemId, targetType, targetId, field, newValue } = it;
    try {
      const wlOp = resolveWhitelistOp(it);
      if (wlOp) {
        const outcome = await runWhitelistOp(user, wlOp, it);
        if (outcome && outcome.ok) {
          CD.markItemResult(user, draftId, itemId, { status: 'DONE', resultRef: outcome.resultRef || null });
          results.push({ itemId, field, targetType, status: 'SUCCEEDED', op: wlOp, ...(outcome.extra || {}) });
        } else {
          const unk = outcome && ['REMOTE_UNKNOWN', 'REMOTE_DIVERGED'].includes(outcome.code);
          CD.markItemResult(user, draftId, itemId, { status: unk ? 'UNKNOWN' : 'FAILED', resultRef: { error: outcome && outcome.message, code: outcome && outcome.code } });
          results.push({ itemId, field, targetType, status: unk ? 'UNKNOWN' : 'FAILED', op: wlOp, reason: (outcome && outcome.message) || `${wlOp} 执行失败`, code: outcome && outcome.code });
        }
        continue;
      }
      // 1) 早会行动项 → 建任务（真实建单）
      if (targetType === 'meeting_item' || (targetType === 'task' && /createtask|建单|建任务|派单/i.test(String(field || '')))) {
        const nv = newValue && typeof newValue === 'object' ? newValue : {};
        const r = await M.assignActionItem(user, targetId, {
          confirm: true,
          ownerUserid: nv.ownerUserid || nv.owner_userid,
          ownerName: nv.ownerName || nv.owner_name,
          dueDate: nv.dueDate || nv.due_date,
          projectId: nv.projectId || nv.project_id,
        });
        if (r && r.ok) {
          CD.markItemResult(user, draftId, itemId, { status: 'DONE', resultRef: { taskId: r.taskId || null, idempotent: r.idempotent === true } });
          results.push({ itemId, field, targetType, status: 'SUCCEEDED', taskId: r.taskId || null });
        } else {
          const code = r && r.code;
          const st = code === 'TASK_CREATE_FAILED' || code === 'IN_PROGRESS' ? 'FAILED' : 'FAILED';
          CD.markItemResult(user, draftId, itemId, { status: st, resultRef: { error: r && r.message, code } });
          results.push({ itemId, field, targetType, status: 'FAILED', reason: (r && r.message) || '建单失败', code });
        }
        continue;
      }

      // 2) 商机字段变更：阶段走漏斗+远端；金额等其它字段暂未接执行 → FAILED 如实回执
      if (targetType === 'opportunity') {
        if (/阶段|stage/i.test(String(field || ''))) {
          const frm = it.oldValue != null ? String(it.oldValue) : undefined;
          const to = newValue != null && typeof newValue === 'object' ? (newValue.text ?? newValue.value) : newValue;
          const sa = await SA.changeOpportunityStage(user, targetId, to == null ? '' : String(to), {
            requestId: `chg:${draftId}:${itemId}`,
            note: '变更草稿确认执行',
            expectedFromStage: frm,
          });
          if (sa && sa.ok) {
            CD.markItemResult(user, draftId, itemId, { status: 'DONE', resultRef: { opportunityId: targetId, toStage: String(to) } });
            results.push({ itemId, field, targetType, status: 'SUCCEEDED', opportunityId: targetId, toStage: String(to) });
          } else {
            const unk = sa && ['REMOTE_UNKNOWN', 'REMOTE_DIVERGED'].includes(sa.code);
            CD.markItemResult(user, draftId, itemId, { status: unk ? 'UNKNOWN' : 'FAILED', resultRef: { error: sa && sa.message, code: sa && sa.code } });
            results.push({ itemId, field, targetType, status: unk ? 'UNKNOWN' : 'FAILED', reason: (sa && sa.message) || '阶段变更失败', code: sa && sa.code });
          }
          continue;
        }
        // 未接执行的商机字段（金额/其它）：不假装成功，标 FAILED 如实说明
        CD.markItemResult(user, draftId, itemId, { status: 'FAILED', resultRef: { error: `商机字段「${field}」暂未接入自动执行，请人工办理` } });
        results.push({ itemId, field, targetType, status: 'FAILED', reason: `商机字段「${field}」暂未接入自动执行` });
        continue;
      }

      // 3) 项目阶段：暂未接具体项目阶段推进服务 → FAILED 如实说明
      if (targetType === 'project') {
        CD.markItemResult(user, draftId, itemId, { status: 'FAILED', resultRef: { error: `项目字段「${field}」暂未接入自动执行，请人工办理` } });
        results.push({ itemId, field, targetType, status: 'FAILED', reason: `项目字段「${field}」暂未接入自动执行` });
        continue;
      }

      // 4) 无法处理的 targetType → FAILED 如实说明
      CD.markItemResult(user, draftId, itemId, { status: 'FAILED', resultRef: { error: `不支持的 targetType「${targetType}」` } });
      results.push({ itemId, field, targetType, status: 'FAILED', reason: `不支持的 targetType「${targetType}」` });
    } catch (e) {
      try { CD.markItemResult(user, draftId, itemId, { status: 'UNKNOWN', resultRef: { error: e.message } }); } catch { /* ignore */ }
      results.push({ itemId, field, targetType, status: 'UNKNOWN', reason: e.message });
    }
  }
  const done = CD.markDone(user, draftId);
  const db = ensureCollab();
  const requests = db.prepare("SELECT DISTINCT recipient_user_id,payload FROM outbox WHERE event='change.requested'").all();
  for (const row of requests) {
    const payload = JSON.parse(row.payload);
    if (payload.draftId !== draftId) continue;
    db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
      uid('notify'), 'change.finished', row.recipient_user_id, row.payload, 'PENDING', `change-finished:${draftId}:${row.recipient_user_id}`, nowSql(),
    );
  }
  if (!done.ok) {
    return {
      ok: false,
      code: done.code || 'EXECUTION_FINALIZATION_FAILED',
      draftStatus: CD.getDraft(draftId, user).draft?.status || 'UNKNOWN',
      results,
    };
  }
  return {
    ok: done.status === 'SUCCEEDED',
    code: done.status,
    draftStatus: done.status,
    results,
  };
}

// ============================================================
// 白名单动作执行（真实调用业务服务；均先校验权限）
// 返回 {ok:true, resultRef, extra} 或 {ok:false, code, message}
// ============================================================
async function runWhitelistOp(user, wlOp, it) {
  const targetId = it.targetId != null ? String(it.targetId) : '';
  const nv = it.newValue && typeof it.newValue === 'object' ? it.newValue : it.newValue;

  if (['opportunity', 'opportunity_assignment'].includes(String(it.targetType))
      && !canSeeOpportunity(user, { id: targetId })) {
    return { ok: false, code: 'FORBIDDEN', message: '无权办理该商机' };
  }

  // 1) 确认建档：opportunity_intake → confirmIntake（发号+写 Twenty）
  if (wlOp === 'opportunity.intake_confirm') {
    const INTAKE = await import('./opportunityIntake.js');
    // draftId 记录在 targetId（接入草稿的 targetId 即本地商机占位 id，确认草稿 id 由上层传入）
    const draftId = it.draftId || it.targetDraftId || it.targetId;
    const r = await INTAKE.confirmIntake(user, String(draftId), {
      revision: it.revision,
      requestId: it.requestId ? String(it.requestId) : null,
      finalFields: (nv && typeof nv === 'object') ? nv : {},
    });
    if (r.ok) return { ok: true, resultRef: { number: r.number, twentyId: r.twentyId }, extra: { number: r.number } };
    return { ok: false, code: r.code, message: r.message };
  }

  // 1b) 审核通过后真实立项
  if (wlOp === 'project.intake_create') {
    const payload = (nv && typeof nv === 'object' && !Array.isArray(nv)) ? nv : {};
    const INTAKE = await import('./intakeService.js');
    const r = await INTAKE.createAndDispatch(user, payload);
    if (r?.ok) {
      return {
        ok: true,
        resultRef: {
          projectId: r.projectId || r.id || null,
          projectNumber: r.projectNumber || r.number || null,
        },
        extra: { projectId: r.projectId || r.id || null, projectNumber: r.projectNumber || r.number || null },
      };
    }
    return { ok: false, code: r?.code || 'PROJECT_CREATE_FAILED', message: r?.message || '立项失败' };
  }

  // 1c) 审核通过后真实建客户
  if (wlOp === 'customer.create') {
    const payload = (nv && typeof nv === 'object' && !Array.isArray(nv)) ? nv : {};
    const CRM = await import('../crm/interactions.js');
    try {
      const r = await CRM.createCompany(user, payload.name, {
        operationKey: it.requestId || payload.requestId || undefined,
        ownerUserid: payload.ownerUserid || undefined,
      });
      if (r?.ok !== false) return { ok: true, resultRef: { companyId: r?.id || null }, extra: { companyId: r?.id || null } };
      return { ok: false, code: r?.code || 'CUSTOMER_CREATE_FAILED', message: r?.message || '客户创建失败' };
    } catch (error) {
      return { ok: false, code: error?.code || 'CUSTOMER_CREATE_FAILED', message: error?.message || String(error) };
    }
  }

  // 1d) 审核通过后真实建联系人
  if (wlOp === 'contact.create') {
    const payload = (nv && typeof nv === 'object' && !Array.isArray(nv)) ? nv : {};
    const CRM = await import('../crm/interactions.js');
    try {
      const r = await CRM.createPerson(user, {
        name: payload.name,
        companyId: payload.companyId,
        jobTitle: payload.jobTitle || '',
        phone: payload.phone || '',
        email: payload.email || '',
      });
      if (r?.ok !== false) return { ok: true, resultRef: { personId: r?.id || null }, extra: { personId: r?.id || null } };
      return { ok: false, code: r?.code || 'CONTACT_CREATE_FAILED', message: r?.message || '联系人创建失败' };
    } catch (error) {
      return { ok: false, code: error?.code || 'CONTACT_CREATE_FAILED', message: error?.message || String(error) };
    }
  }

  // 2) 商机人员：opportunity.assign_owner → setMembers（需 opportunity.manage）
  if (wlOp === 'opportunity.assign_owner') {
    if (!canDoAction(user, 'opportunity.manage')) return { ok: false, code: 'FORBIDDEN', message: '无商机人员管理权限' };
    const PROFILE = await import('./opportunityProfile.js');
    const payload = (nv && typeof nv === 'object') ? nv : {};
    const localId = PROFILE.getProfile(targetId)?.local_id || targetId;
    const r = PROFILE.setMembers(localId, {
      maintenanceOwnerUserid: payload.maintenanceOwnerUserid !== undefined ? payload.maintenanceOwnerUserid
        : (it.field === 'maintenanceOwnerUserid' && typeof nv === 'string' ? nv : undefined),
      decisionOwnerUserid: payload.decisionOwnerUserid,
      collaboratorUserids: payload.collaboratorUserids,
      roleSlots: payload.roleSlots,
    });
    if (r.ok) return { ok: true, resultRef: { members: r.members } };
    return { ok: false, code: r.code, message: r.message || '设置人员失败' };
  }

  // 3) 档案/商机字段：opportunity.update_fields → 按 storageMapping.store 分流，写失败如实（不假成功）
  if (wlOp === 'opportunity.update_fields') {
    if (!canDoAction(user, 'opportunity.manage')) return { ok: false, code: 'FORBIDDEN', message: '无商机字段修改权限' };
    const FD = await import('./fieldDictionary.js');
    const PROFILE = await import('./opportunityProfile.js');
    const payload = (nv && typeof nv === 'object' && !Array.isArray(nv))
      ? nv
      : { [it.field]: nv };
    const localId = PROFILE.getProfile(targetId)?.local_id || targetId;
    // 按存储权威分组
    const profileFields = {}; // store=opportunity_profiles 或 crm_opp_meta_ext（均经 upsertProfile 落本地）
    const twentyFields = {};  // store=twenty（写远端）
    const unsupported = [];
    for (const [k, v] of Object.entries(payload)) {
      const f = FD.getField(k);
      const store = f && f.storageMapping && f.storageMapping.store;
      if (!f) { unsupported.push({ key: k, reason: 'UNKNOWN_FIELD' }); continue; }
      if (store === 'twenty') twentyFields[k] = v;
      else if (store === 'opportunity_profiles' || store === 'crm_opp_meta_ext' || store === 'opportunity_members') profileFields[k] = v;
      else unsupported.push({ key: k, reason: 'NO_STORE_ADAPTER' });
    }
    // 本地档案字段
    if (Object.keys(profileFields).length) {
      const r = PROFILE.upsertProfile({ localId, ...profileFields });
      if (!r.ok) return { ok: false, code: r.code, message: r.message };
    }
    // Twenty 标准字段（真写远端；失败如实）
    if (Object.keys(twentyFields).length) {
      const REPO = await import('../repo.js');
      const tf = {};
      const mapped = new Set(['amount', 'closeDate', 'name', 'stage']);
      for (const k of Object.keys(twentyFields)) {
        if (!mapped.has(k)) unsupported.push({ key: k, reason: 'NO_STORE_ADAPTER' });
      }
      if (twentyFields.amount !== undefined) tf.amountYuan = twentyFields.amount;
      if (twentyFields.closeDate !== undefined) tf.closeDate = twentyFields.closeDate;
      if (twentyFields.name !== undefined) tf.name = twentyFields.name;
      if (twentyFields.stage !== undefined) tf.stage = twentyFields.stage;
      if (Object.keys(tf).length) {
        try {
          await REPO.updateOpportunityFields(targetId, tf);
        } catch (e) {
          return { ok: false, code: 'REMOTE_FAILED', message: `Twenty 写入失败：${e?.message || e}` };
        }
      }
    }
    if (unsupported.length) {
      return { ok: false, code: 'NO_STORE_ADAPTER', message: `字段无写适配：${unsupported.map((x) => x.key).join(',')}`, unsupported };
    }
    return { ok: true, resultRef: { profile: Object.keys(profileFields).length ? PROFILE.getProfile(localId) : null, twenty: Object.keys(twentyFields) } };
  }

  // 4) 商机转项目：project.convert → convertOpportunityToProject
  if (wlOp === 'project.convert') {
    const OPC = await import('./opportunityConvert.js');
    const opts = (nv && typeof nv === 'object') ? nv : {};
    const r = await OPC.convertOpportunityToProject(user, targetId, opts);
    if (r.ok) return { ok: true, resultRef: { projectId: r.projectId, projectNumber: r.projectNumber }, extra: { projectId: r.projectId } };
    return { ok: false, code: r.code, message: r.message };
  }

  // 5) 合同核验：contract.verify → submitForVerification + verifyContract
  if (wlOp === 'contract.verify') {
    const FL = await import('./financeLedger.js');
    const payload = (nv && typeof nv === 'object') ? nv : {};
    const cid = it.contractId || targetId;
    const contract = FL.getContract(String(cid));
    if (!contract) return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    const attachmentId = payload.attachmentId || contract.attachment_id;
    const attachment = FL.authorizeContractAttachment(user, attachmentId, {
      projectId: contract.project_id,
      contractId: String(cid),
    });
    if (!attachment.ok) return attachment;
    const requestId = payload.requestId
      ? String(payload.requestId)
      : `chg-contract:${it.itemId || it.draftId || targetId}:verify`;
    if (payload.expectedRevision == null || payload.expectedRevision === '') {
      return { ok: false, code: 'REVISION_REQUIRED', message: '合同核验草稿缺少创建时的 expectedRevision' };
    }
    let expectedRevision = Number(payload.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      return { ok: false, code: 'BAD_REVISION', message: 'expectedRevision 必须是非负整数' };
    }
    if (['DRAFT', 'REJECTED', 'LEGACY_UNVERIFIED'].includes(contract.verification_status)) {
      const sub = FL.submitForVerification(user, String(cid), {
        expectedRevision,
        requestId: `${requestId}:submit`,
      });
      if (!sub.ok) return { ok: false, code: sub.code, message: sub.message };
      expectedRevision = sub.revision;
    }
    const v = FL.verifyContract(user, String(cid), {
      evidence: payload.evidence,
      attachmentId: attachment.asset.id,
      effectiveFrom: payload.effectiveFrom,
      effectiveTo: payload.effectiveTo,
      noExpiry: payload.noExpiry,
      entityId: payload.entityId,
      expectedRevision,
      requestId,
    });
    if (v.ok) return { ok: true, resultRef: { contractId: cid, verificationStatus: v.verificationStatus } };
    return { ok: false, code: v.code, message: v.message };
  }

  // 6) 启动实施：project.start_implementation → startImplementation（门禁）
  if (wlOp === 'project.start_implementation') {
    const GATE = await import('./implementationGate.js');
    const payload = (nv && typeof nv === 'object') ? nv : {};
    const r = GATE.startImplementation(user, targetId, {
      requestId: payload.requestId != null ? String(payload.requestId) : `chg-start:${targetId}:${it.itemId || ''}`,
      expectedRevision: payload.expectedRevision,
      contractId: payload.contractId || undefined,
    });
    if (r.ok) return { ok: true, resultRef: { status: r.status, contractId: r.contractId }, extra: { implementationStatus: r.status } };
    return { ok: false, code: r.code, message: `启动实施未通过门禁：${(r.blockers || []).map((b) => b.message).join('；') || r.code}` };
  }

  return { ok: false, code: 'OP_NOT_ALLOWED', message: '执行动作不在白名单' };
}
