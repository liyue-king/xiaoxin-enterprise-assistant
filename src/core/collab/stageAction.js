/**
 * 商机阶段写入一致性（CRM 融合方案 §二「先修阶段写入」）。
 *
 * 目标：让「远端（Twenty）失败不再返回成功」，并支持：
 *   · requestId 幂等重放（同 requestId 直接返回原结果，history 不重复写）；
 *   · 核对中（UNKNOWN）：远端是否已改成功无法判定时，不假装成功，标记为待核对；
 *   · 重启恢复（recoverPendingStageActions）：对遗留 PENDING_SYNC / UNKNOWN 动作重新核对远端。
 *
 * 状态机（actions.status，type='opp.stage'）：
 *   PENDING_SYNC 已受理、远端未确认
 *     ├─ 远端抛错/失败 → FAILED（可重试） 或 UNKNOWN（超时/无法判定，可核对）
 *     ├─ 远端成功后回读 == toStage → DONE（补记 history）
 *     └─ 远端成功后回读 != toStage → UNKNOWN（REMOTE_DIVERGED，人工核对）
 *
 * 事务：history 与 actions 的本地提交在同一 BEGIN/COMMIT；远端调用在事务外（外部系统）。
 *
 * 返回统一为 {ok:true,...} / {ok:false,code,message}（与 collab 目录其它模块一致）。
 */
import { ensureCollab, nowSql } from './schema.js';
import { recordStageChange } from './funnel.js';
import {
  listOpportunitiesRaw,
  getOpportunityById,
  toTwentyOpportunityStage,
  updateOpportunityStageRecord,
} from '../repo.js';
import { cancelOccurrencesForEntity } from '../reminders/occurrence.js';
import { canDoAction } from '../authz.js';
import { canSeeOpportunity } from './visibility.js';
import { getProfile, listMembers } from './opportunityProfile.js';
import { getFields } from './fieldDictionary.js';
import { assertPatch, stageGate } from './fieldPolicy.js';
import { createHash } from 'node:crypto';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message) => ({ ok: false, code, message });

const STAGE_NAME_TO_CODE = Object.freeze({
  线索: 'LEAD',
  初步对接: 'CONTACTED',
  需求确认: 'QUALIFIED',
  方案阶段: 'PROPOSAL',
  方案: 'PROPOSAL',
  商务谈判: 'NEGOTIATION',
  商务: 'NEGOTIATION',
  合同签订: 'SIGNED',
  签单: 'SIGNED',
  赢单: 'SIGNED',
  丢失: 'LOST',
  项目关闭: 'CLOSED',
});

function normalizeStageCode(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  const upper = text.toUpperCase();
  if (['LEAD', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION', 'SIGNED', 'LOST', 'CLOSED'].includes(upper)) {
    return upper;
  }
  return STAGE_NAME_TO_CODE[text] || null;
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalValue(value[key])]),
    );
  }
  return value;
}

function snapshotHash(value) {
  return createHash('sha256')
    .update(JSON.stringify(canonicalValue(value)))
    .digest('hex');
}

/** actions 幂等键：oppstage:<oppId>:<requestId> */
export function actionKeyFor(opportunityId, requestId) {
  return `oppstage:${String(opportunityId)}:${String(requestId)}`;
}

/** 安全读取 actions（result/payload 解析为对象）。 */
function readAction(db, id) {
  const row = db.prepare('SELECT * FROM actions WHERE id=?').get(id);
  if (!row) return null;
  try { row.result = row.result ? JSON.parse(row.result) : null; } catch { /* keep raw */ }
  try { row.payload = row.payload ? JSON.parse(row.payload) : null; } catch { /* keep raw */ }
  return row;
}

function writeAction(db, id, actor, opportunityId, payload, status, result) {
  db.prepare(
    'INSERT OR REPLACE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(
    id, actor || null, 'opp.stage', String(opportunityId),
    payload ? JSON.stringify(payload) : null, status,
    result ? JSON.stringify(result) : null, nowSql(),
  );
}

/** 在本地事务内执行 fn，异常回滚。 */
function inTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

/** 判断远端异常是否属于「超时/无法判定」（→ UNKNOWN），否则视为普通失败（→ FAILED）。 */
function isUnknownError(e) {
  const msg = String((e && (e.message || e.code)) || e || '');
  return /timeout|timed\s*out|etimedout|econn(reset|refused|aborted)|socket hang up|network|unavailable|aborted/i.test(msg);
}

/** 读取远端当前 stage（找不到返回 undefined）。 */
async function readRemoteStage(opportunityId) {
  const all = await listOpportunitiesRaw({ limit: 500 });
  const o = all.find((x) => String(x.id) === String(opportunityId));
  if (!o) return undefined;
  return o.stage;
}

function sameTwentyStageProjection(actualStage, expectedStage) {
  return toTwentyOpportunityStage(actualStage) === toTwentyOpportunityStage(expectedStage);
}

function currentFieldValue(fieldKey, context) {
  const { raw, profile, opportunity, stage } = context;
  switch (fieldKey) {
    case 'opportunityNumber':
      return profile?.number ?? null;
    case 'name':
      return raw?.name ?? null;
    case 'customerId':
      return raw?.company?.id ?? profile?.customer_id ?? null;
    case 'categoryCode':
      return profile?.category_code ?? null;
    case 'maintenanceOwnerUserid':
      return profile?.maintenance_owner_userid ?? null;
    case 'decisionOwnerUserid':
      return profile?.decision_owner_userid ?? null;
    case 'collaboratorUserids':
      return opportunity?.collaboratorUserids || [];
    case 'stage':
      return stage ?? null;
    case 'closeDate':
      return raw?.closeDate ? String(raw.closeDate).slice(0, 10) : null;
    case 'nextFollowupAt':
      return profile?.next_followup_at ?? null;
    case 'amount': {
      const micros = raw?.amount?.amountMicros;
      const amount = Number(micros);
      return Number.isFinite(amount) ? Math.round(amount / 10_000) : null;
    }
    case 'sourceCode':
      return profile?.sourceCode ?? profile?.source ?? null;
    case 'requirementSummary':
      return profile?.requirementSummary ?? profile?.requirement ?? null;
    case 'contactIds': {
      const contacts = profile?.contactIds ?? profile?.contact ?? [];
      return Array.isArray(contacts) ? contacts : (contacts ? [contacts] : []);
    }
    default:
      return profile && Object.prototype.hasOwnProperty.call(profile, fieldKey)
        ? profile[fieldKey]
        : null;
  }
}

function collectCurrentValues(context) {
  const values = {};
  for (const field of getFields()) {
    values[field.key] = currentFieldValue(field.key, context);
  }
  return values;
}

function normalizeProposedValues(input) {
  if (input == null) return { ok: true, items: [] };
  if (Array.isArray(input)) {
    if (input.length > 100) return fail('TOO_MANY_FIELDS', '一次预检最多校验 100 个字段');
    const items = [];
    for (const entry of input) {
      const key = String(entry?.key ?? entry?.field ?? '').trim();
      if (!key) return fail('BAD_PROPOSED_VALUE', 'proposedValues 中存在空字段名');
      items.push({ key, value: entry?.value });
    }
    return ok({ items });
  }
  if (typeof input !== 'object') {
    return fail('BAD_PROPOSED_VALUE', 'proposedValues 必须是对象或字段数组');
  }
  const entries = Object.entries(input);
  if (entries.length > 100) return fail('TOO_MANY_FIELDS', '一次预检最多校验 100 个字段');
  return ok({
    items: entries.map(([key, value]) => ({ key: String(key), value })),
  });
}

/**
 * 商机阶段只读预检。
 *
 * 不写 actions、history、profile 或 Twenty。调用方确认 allowed 后，仍需走
 * changeOpportunityStage/change-draft 等既有受控写入路径。
 */
export async function preflightOpportunityStage(user, opportunityId, {
  toStage,
  expectedFromStage,
  proposedValues,
} = {}) {
  const opportunityIdText = String(opportunityId || '').trim();
  if (!opportunityIdText) return fail('NO_OPPORTUNITY', '缺少商机ID');
  if (!canDoAction(user, 'opportunity.manage')) {
    return fail('FORBIDDEN', '无商机阶段推进权限');
  }

  const targetStage = normalizeStageCode(toStage);
  if (!targetStage) return fail('BAD_STAGE', '目标阶段无效');

  let raw;
  try {
    raw = await getOpportunityById(opportunityIdText);
  } catch (error) {
    return fail('REMOTE_FAILED', `读取商机上游失败：${error?.message || error}`);
  }
  const profile = getProfile(opportunityIdText);
  if (!raw && !profile) return fail('NOT_FOUND', '商机不存在');
  if (!canSeeOpportunity(user, raw || profile || { id: opportunityIdText })) {
    return fail('FORBIDDEN', '无权操作该商机');
  }

  const members = profile ? listMembers(profile.local_id || opportunityIdText) : [];
  const context = {
    raw,
    profile,
    stage: raw?.stage || profile?.stage || null,
    opportunity: {
      id: opportunityIdText,
      stage: raw?.stage || profile?.stage || null,
      maintenanceOwnerUserid: profile?.maintenance_owner_userid || null,
      decisionOwnerUserid: profile?.decision_owner_userid || null,
      collaboratorUserids: members
        .filter((member) => member.role === 'collaborator')
        .map((member) => String(member.userid)),
    },
  };

  const normalizedExpected = expectedFromStage == null || expectedFromStage === ''
    ? null
    : normalizeStageCode(expectedFromStage);
  if (expectedFromStage != null && expectedFromStage !== '' && !normalizedExpected) {
    return fail('BAD_STAGE', 'expectedFromStage 无效');
  }
  if (normalizedExpected && normalizedExpected !== normalizeStageCode(context.stage)) {
    return {
      ...fail('STALE_FROM', '商机当前阶段已变化，请刷新后重新预检'),
      currentStage: context.stage,
      expectedFromStage: normalizedExpected,
    };
  }

  const normalizedProposed = normalizeProposedValues(proposedValues);
  if (!normalizedProposed.ok) return normalizedProposed;
  const currentValues = collectCurrentValues(context);
  const valuesAfterProposal = { ...currentValues };
  const blockers = [];

  if (normalizedProposed.items.length) {
    const checked = assertPatch(user, normalizedProposed.items, {
      opportunity: context.opportunity,
      stage: targetStage,
    });
    if (!checked.ok) {
      blockers.push({
        code: checked.code,
        field: checked.field || null,
        message: `字段 ${checked.field || ''} 不可写或不合法`,
      });
    } else {
      for (const item of checked.results) valuesAfterProposal[item.key] = item.value;
    }
  }

  const gate = stageGate(targetStage, valuesAfterProposal);
  if (!gate.ok) {
    for (const item of gate.missing) {
      blockers.push({
        code: 'STAGE_GATE_BLOCKED',
        field: item.key,
        message: `缺少必填字段：${item.label || item.key}`,
      });
    }
  }
  if (normalizeStageCode(context.stage) === targetStage) {
    blockers.push({
      code: 'SAME_STAGE',
      field: 'stage',
      message: '商机已经在目标阶段',
    });
  }

  const expectedRevision = Number(profile?.revision || 0);
  const hash = snapshotHash({
    opportunityId: opportunityIdText,
    stage: context.stage || null,
    revision: expectedRevision,
    values: currentValues,
  });
  return ok({
    allowed: blockers.length === 0,
    opportunityId: opportunityIdText,
    currentStage: context.stage || null,
    toStage: targetStage,
    missing: gate.missing,
    blockers,
    expectedRevision,
    snapshotHash: hash,
  });
}

/**
 * 变更商机阶段（带幂等 / 前置校验 / 核对中 / 重启恢复语义）。
 *
 * @param user  当前操作人 { userid,name,roleCode,level }
 * @param opportunityId 商机 id
 * @param toStage 目标阶段
 * @param opts  { requestId, note, expectedFromStage }
 * @returns
 *   {ok:true, id, replayed?}                          提交成功
 *   {ok:false,code:'NOT_FOUND'}                       商机不存在
 *   {ok:false,code:'BAD_STAGE'}                       目标阶段缺失
 *   {ok:false,code:'STALE_FROM',message}              原阶段已变化（冲突）
 *   {ok:false,code:'REMOTE_FAILED',message}           远端失败（可重试）
 *   {ok:false,code:'REMOTE_UNKNOWN',message}          超时/无法判定（待核对）
 *   {ok:false,code:'REMOTE_DIVERGED',message}         远端成功但回读不一致（核对中）
 *   幂等重放：{ok:true, replayed:true, status:<原status>}（原结果非 DONE 时 ok 按原 status 决定）
 */
export async function changeOpportunityStage(user, opportunityId, toStage, { requestId, note, expectedFromStage } = {}) {
  const db = ensureCollab();
  const oppId = String(opportunityId || '');
  const rid = requestId == null || requestId === '' ? null : String(requestId);
  const to = toStage == null ? '' : String(toStage);

  // 1) 幂等：同 requestId 已存在 → 直接返回原结果（但须校验重放参数一致，防"同 requestId 换目标"被静默复用）
  if (rid) {
    const key = actionKeyFor(oppId, rid);
    const prev = readAction(db, key);
    if (prev) {
      const prevTo = prev.payload && prev.payload.toStage != null ? String(prev.payload.toStage) : null;
      const prevFrom = prev.payload && prev.payload.fromStage != null ? String(prev.payload.fromStage) : null;
      // toStage 不一致 → 拒绝（同一 requestId 不应换目标阶段）
      if (prevTo != null && to && prevTo !== to) {
        return { ok: false, replayed: true, status: prev.status, code: 'CONFLICT', message: `同 requestId 已用于目标阶段「${prevTo}」，本次「${to}」不一致，请更换 requestId` };
      }
      if (expectedFromStage != null && expectedFromStage !== '' && prevFrom != null && String(expectedFromStage) !== prevFrom) {
        return { ok: false, replayed: true, status: prev.status, code: 'STALE_FROM', message: '同 requestId 的原阶段与本次 expectedFromStage 不一致' };
      }
      const status = prev.status;
      if (status === 'DONE') return ok({ replayed: true, status, id: prev.id });
      // 未完成的旧记录：返回其原语义（不重复写 history / 不重复打远端）
      const codeMap = {
        FAILED: 'REMOTE_FAILED',
        UNKNOWN: 'REMOTE_UNKNOWN',
        PENDING_SYNC: 'REMOTE_UNKNOWN',
      };
      return {
        ok: false,
        replayed: true,
        status,
        code: codeMap[status] || 'REMOTE_UNKNOWN',
        message: prev.result?.message || '该请求已受理，状态未确认，请核对',
      };
    }
  }

  // 2) 前置校验：读取当前 stage
  let currentStage;
  try {
    currentStage = await readRemoteStage(oppId);
  } catch (e) {
    // 读不到远端：无法判定商机是否存在/阶段，按 UNKNOWN（可后续核对）处理更稳妥
    return fail('REMOTE_UNKNOWN', `读取商机失败：${e.message || e}`);
  }
  if (currentStage === undefined) return fail('NOT_FOUND', '商机不存在');
  if (!to) return fail('BAD_STAGE', '缺少 toStage');
  if (expectedFromStage != null && expectedFromStage !== '' && String(expectedFromStage) !== String(currentStage)) {
    return fail('STALE_FROM', '原阶段已变化');
  }
  const fromStage = currentStage;

  // 3) 写「待处理动作」（核对中）：PENDING_SYNC，事务内
  const key = rid ? actionKeyFor(oppId, rid) : `oppstage:${oppId}:auto-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const payload = { toStage: to, fromStage, requestId: rid, actor: user?.name || null, note: note == null ? null : String(note) };
  inTransaction(db, () => {
    writeAction(db, key, user?.name, oppId, payload, 'PENDING_SYNC', { status: 'PENDING_SYNC' });
  });

  // 4) 调远端（事务外）
  try {
    await updateOpportunityStageRecord(oppId, to);
  } catch (e) {
    const unknown = isUnknownError(e);
    const status = unknown ? 'UNKNOWN' : 'FAILED';
    const message = String(e && e.message ? e.message : e);
    inTransaction(db, () => {
      writeAction(db, key, user?.name, oppId, payload, status, { status, message });
    });
    return fail(unknown ? 'REMOTE_UNKNOWN' : 'REMOTE_FAILED', message);
  }

  // 5) 远端成功后核对：重新读远端当前 stage
  let afterStage;
  try {
    afterStage = await readRemoteStage(oppId);
  } catch (e) {
    // 远端写入已发起成功，但回读失败 → 无法判定，标记 UNKNOWN 待核对
    const message = `回读失败：${e.message || e}`;
    inTransaction(db, () => {
      writeAction(db, key, user?.name, oppId, payload, 'UNKNOWN', { status: 'UNKNOWN', message });
    });
    return fail('REMOTE_UNKNOWN', message);
  }

  if (String(afterStage) === String(to) || sameTwentyStageProjection(afterStage, to)) {
    // 提交：history + actions DONE 同一事务
    const commit = inTransaction(db, () => {
      const r = recordStageChange(user, { opportunityId: oppId, fromStage, toStage: to, actionId: rid || undefined, note });
      writeAction(db, key, user?.name, oppId, payload, 'DONE', { status: 'DONE', id: r?.id || null, remoteStage: afterStage });
      return r;
    });
    if (!commit || commit.ok === false) {
      // history 写入失败（如非法阶段）→ 远端已改，只能标记 UNKNOWN 待人工核对
      try {
        inTransaction(db, () => writeAction(db, key, user?.name, oppId, payload, 'UNKNOWN', { status: 'UNKNOWN', message: commit?.message || 'history write failed' }));
      } catch { /* ignore */ }
      return fail('REMOTE_UNKNOWN', commit?.message || '历史写入失败，待核对');
    }
    if (['SIGNED', 'DONE', 'CLOSED', 'LOST', 'CANCELLED'].includes(
      String(to || '').toUpperCase(),
    )) {
      try {
        cancelOccurrencesForEntity({
          entityType: 'opportunity',
          entityId: oppId,
          reason: {
            terminalStage: String(to).toUpperCase(),
            actionId: rid || null,
          },
          cancelledBy: user?.userid || 'system:stage-action',
        });
      } catch { /* reminder cancellation cannot hide a successful stage write */ }
    }
    return ok({ id: commit.id || null });
  }

  // 远端成功但回读与预期不一致 → 核对中（UNKNOWN）
  const message = `远端当前阶段为 ${afterStage}，与预期 ${to} 不一致`;
  inTransaction(db, () => {
    writeAction(db, key, user?.name, oppId, payload, 'UNKNOWN', { status: 'UNKNOWN', remoteStage: afterStage, message });
  });
  return fail('REMOTE_DIVERGED', message);
}

/**
 * 重启恢复：对遗留 PENDING_SYNC / UNKNOWN 的 opp.stage 动作重新核对远端。
 *   · 远端 == 预期 toStage → 补记 history + 标 DONE；
 *   · 远端 != 预期 → 保持 UNKNOWN（附原因）；
 *   · 无法读取远端 → 标 FAILED（附原因，可重试）。
 *
 * @returns {ok:true, total, recovered, unresolved, failed}
 */
export async function recoverPendingStageActions() {
  const db = ensureCollab();
  const rows = db.prepare(
    "SELECT * FROM actions WHERE type='opp.stage' AND status IN ('PENDING_SYNC','UNKNOWN') ORDER BY created_at ASC",
  ).all();

  let recovered = 0;
  let unresolved = 0;
  let failed = 0;

  for (const row of rows) {
    let payload = {};
    try { payload = row.payload ? JSON.parse(row.payload) : {}; } catch { payload = {}; }
    const oppId = String(row.target_id || '');
    const to = payload.toStage;
    const fromStage = payload.fromStage;
    const rid = payload.requestId || null;

    let remoteStage;
    try {
      remoteStage = await readRemoteStage(oppId);
    } catch (e) {
      // 无法读取远端：保持/标 FAILED（可重试）
      db.prepare('UPDATE actions SET status=?, result=?, created_at=? WHERE id=?').run(
        'FAILED', JSON.stringify({ status: 'FAILED', message: `恢复时读取远端失败：${e.message || e}` }), nowSql(), row.id,
      );
      failed += 1;
      continue;
    }

    if (remoteStage !== undefined
      && (String(remoteStage) === String(to) || sameTwentyStageProjection(remoteStage, to))) {
      // 一致 → 补记 history（若尚未记）+ 标 DONE，事务内
      try {
        inTransaction(db, () => {
          // 精确判重：按本动作的 actionId(rid) 是否已在 history 中记录，避免用 (opp,to_stage) 误挡 A→B→A 合法二次变更
          const already = rid
            ? db.prepare('SELECT id FROM crm_stage_history WHERE action_id=? LIMIT 1').get(rid)
            : db.prepare('SELECT id FROM crm_stage_history WHERE opportunity_id=? AND to_stage=? AND action_id IS NULL ORDER BY changed_at DESC LIMIT 1').get(oppId, String(to));
          if (!already) {
            recordStageChange(
              { userid: null, name: payload.actor || null },
              { opportunityId: oppId, fromStage, toStage: to, actionId: rid || undefined, note: '恢复补记' },
            );
          }
          writeAction(db, row.id, payload.actor || null, oppId, payload, 'DONE', { status: 'DONE', remoteStage, recovered: true });
        });
        if (['SIGNED', 'DONE', 'CLOSED', 'LOST', 'CANCELLED'].includes(
          String(to || '').toUpperCase(),
        )) {
          try {
            cancelOccurrencesForEntity({
              entityType: 'opportunity',
              entityId: oppId,
              reason: {
                terminalStage: String(to).toUpperCase(),
                actionId: rid || null,
                recovered: true,
              },
              cancelledBy: 'system:stage-recovery',
            });
          } catch { /* reminder cancellation cannot hide a successful recovery */ }
        }
        recovered += 1;
      } catch (e) {
        db.prepare('UPDATE actions SET status=?, result=?, created_at=? WHERE id=?').run(
          'UNKNOWN', JSON.stringify({ status: 'UNKNOWN', message: `恢复补记失败：${e.message || e}`, remoteStage }), nowSql(), row.id,
        );
        unresolved += 1;
      }
    } else {
      // 不一致 / 远端无此商机 → 保持 UNKNOWN（人工核对）
      const message = remoteStage === undefined
        ? '远端已无此商机'
        : `远端当前阶段为 ${remoteStage}，与预期 ${to} 不一致`;
      db.prepare('UPDATE actions SET status=?, result=?, created_at=? WHERE id=?').run(
        'UNKNOWN', JSON.stringify({ status: 'UNKNOWN', message, remoteStage }), nowSql(), row.id,
      );
      unresolved += 1;
    }
  }

  return ok({ total: rows.length, recovered, unresolved, failed });
}
