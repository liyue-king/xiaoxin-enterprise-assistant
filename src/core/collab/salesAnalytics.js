/**
 * 销售分析：丢单复盘 + 回捞 + 成交统计 + 沉默预警 + 加权预测（CRM 融合方案 §三/§五）。
 * 数据源：商机主档 listOpportunitiesRaw / crm_stage_history / crm_opp_meta / cust_visits / 丢单回捞事件表。
 * 金额统一为「分」整数（fen = amountMicros / 10_000）。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction, canReadField, nameOfUserid } from '../authz.js';
import { getOpportunityById, listOpportunitiesRaw } from '../repo.js';
import { STAGES_CN } from '../crm.js';
import { metaOf, visibilityOf, amountFenOf, OPEN_STAGES, recordStageChange } from './funnel.js';
import { cancelOccurrencesForEntity } from '../reminders/occurrence.js';
import { canSeeOpportunity } from './visibility.js';
import { getProfile } from './opportunityProfile.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message) => ({ ok: false, code, message });
function ensure() { return ensureCollab(); }

function parseStoredJson(value) {
  if (value == null || value === '') return null;
  try { return JSON.parse(String(value)); } catch { return value; }
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, canonicalValue(value[key])]),
    );
  }
  return value === undefined ? null : value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

function readOperationAction(db, id) {
  const row = db.prepare('SELECT * FROM actions WHERE id=?').get(id);
  if (!row) return null;
  return {
    ...row,
    payload: parseStoredJson(row.payload),
    result: parseStoredJson(row.result),
  };
}

function operationPayload({ user, type, opportunityId, request }) {
  return {
    kind: type,
    actorUserid: String(user?.userid || ''),
    opportunityId: String(opportunityId || ''),
    request: request || {},
  };
}

function operationConflict(previous, expected) {
  if (!previous || !previous.payload || typeof previous.payload !== 'object') {
    return '该 requestId 已被其它动作占用';
  }
  if (String(previous.payload.kind || '') !== expected.kind) {
    return '同一 requestId 不能跨丢单/恢复动作复用';
  }
  if (String(previous.type || '') !== expected.kind) {
    return '该 requestId 已绑定其它动作类型';
  }
  if (String(previous.payload.actorUserid || '') !== expected.actorUserid) {
    return '同一 requestId 不能由其他人员复用';
  }
  if (String(previous.payload.opportunityId || '') !== expected.opportunityId) {
    return '同一 requestId 不能跨商机复用';
  }
  if (canonicalJson(previous.payload.request || {}) !== canonicalJson(expected.request || {})) {
    return '同一 requestId 的请求内容不一致';
  }
  return null;
}

function replayOperation(previous) {
  if (!previous) return null;
  if (previous.status === 'DONE') {
    return {
      ok: true,
      ...(previous.result && typeof previous.result === 'object' ? previous.result : {}),
      replayed: true,
    };
  }
  if (previous.status === 'EXECUTING' || previous.status === 'PENDING_SYNC') {
    return {
      ok: false,
      code: 'IN_PROGRESS',
      message: '该操作正在执行，请先查询原执行结果',
      replayed: true,
      status: previous.status,
    };
  }
  const result = previous.result && typeof previous.result === 'object' ? previous.result : {};
  return {
    ok: false,
    code: result.code || (previous.status === 'UNKNOWN' ? 'REMOTE_UNKNOWN' : 'REQUEST_FAILED'),
    message: result.message || '该 requestId 的历史执行未成功，未重复写入',
    replayed: true,
    status: previous.status,
  };
}

function normalizeOperation(user, {
  type,
  opportunityId,
  requestId,
  operationKey,
  request,
}) {
  const supplied = String(requestId || operationKey || '').trim();
  const id = supplied || uid('salesreq');
  if (id.length > 160) return fail('INVALID_REQUEST_ID', 'requestId 不能超过 160 个字符');
  const actionId = `sales-op:${id}`;
  const payload = operationPayload({
    user,
    type,
    opportunityId,
    request,
  });
  return ok({
    requestId: id,
    actionId,
    payload,
  });
}

async function loadOperationOpportunity(user, opportunityId, actionRequired = 'opportunity.manage') {
  const oid = String(opportunityId || '');
  if (!oid) return fail('NO_OPPORTUNITY', '缺少商机ID');
  if (!canDoAction(user, actionRequired)) return fail('FORBIDDEN', '无权操作该商机');
  let opp = null;
  try {
    opp = await getOpportunityById(oid);
  } catch (error) {
    return fail('REMOTE_FAILED', `读取商机失败：${error?.message || error}`);
  }
  const profile = getProfile(oid);
  if (!opp && !profile) return fail('NOT_FOUND', '商机不存在');
  if (!canSeeOpportunity(user, opp || profile || { id: oid })) {
    return fail('FORBIDDEN', '无权操作该商机');
  }
  return ok({ opportunity: opp, profile });
}

function writeOperationResult(db, actionId, actor, type, targetId, payload, status, result) {
  db.prepare(
    `INSERT INTO actions (id,actor,type,target_id,payload,status,result,created_at)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       actor=excluded.actor,
       type=excluded.type,
       target_id=excluded.target_id,
       payload=excluded.payload,
       status=excluded.status,
       result=excluded.result`,
  ).run(
    actionId,
    actor?.userid || actor?.name || null,
    type,
    targetId || null,
    JSON.stringify(payload || {}),
    status,
    result == null ? null : JSON.stringify(result),
    nowSql(),
  );
}

export const LOST_REASONS = ['PRICE', 'COMPETITOR', 'BUDGET', 'DEMAND_GONE', 'SHELVED', 'NO_CONTACT', 'OTHER'];
export const LOST_REASON_CN = {
  PRICE: '价格没谈拢', COMPETITOR: '被别人抢了', BUDGET: '预算不够', DEMAND_GONE: '需求没了',
  SHELVED: '搁置观望', NO_CONTACT: '联系不上', OTHER: '其他原因',
};
const LOST_REASON_SET = new Set(LOST_REASONS);
export const DEFAULT_RESTORE_STAGE = 'QUALIFIED';
export const DEFAULT_FORECAST_WEIGHTS = { CONTACTED: 0.1, QUALIFIED: 0.2, PROPOSAL: 0.4, NEGOTIATION: 0.6 };

const DAY_MS = 24 * 60 * 60 * 1000;
function isGlobalRole(user) { return !!user && (user.level >= 100 || user.roleCode === 'admin' || user.roleCode === 'partner'); }
function ymd(d) {
  if (!d) return null;
  const t = d instanceof Date ? d : new Date(d);
  if (!Number.isFinite(t.getTime())) return null;
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}
function startOfDay(d) {
  const t = d instanceof Date ? new Date(d.getTime()) : new Date(d);
  if (!Number.isFinite(t.getTime())) return null;
  t.setHours(0, 0, 0, 0);
  return t;
}
function dayDiff(fromDate, toDate) {
  const a = startOfDay(fromDate); const b = startOfDay(toDate);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / DAY_MS);
}
export function isSystemAction(actorName, note, actionId) {
  const an = String(actorName || '');
  if (/系统|派单|机器人|系统提示|system|bot|机械/.test(an)) return true;
  if (actionId && /sys|system|auto|meeting|dispatch|派单/.test(String(actionId))) return true;
  const nt = String(note || '');
  if (/^\[系统\]|早会派单|系统(备注|写入|生成)|自动生成/.test(nt)) return true;
  return false;
}

async function loadVisibleOpportunities(user, { ownerUserid } = {}) {
  const db = ensure();
  let opps = [];
  try { opps = await listOpportunitiesRaw({ limit: 500 }); } catch { opps = []; }
  const out = [];
  for (const opp of opps) {
    const meta = metaOf(opp.id);
    if (ownerUserid) {
      let owner = null;
      if (meta && meta.customer_id) {
        const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(meta.customer_id);
        owner = cust?.owner_userid || null;
      }
      if (!(owner === ownerUserid)) continue;
    }
    const vis = visibilityOf(user, opp, meta);
    if (!vis.visible) continue;
    out.push({ opp, meta });
  }
  return out;
}
function currencyOf(opp, meta) { return opp?.amount?.currencyCode || meta?.currency || 'CNY'; }

function latestLostEvent(opportunityId) {
  const db = ensure();
  return db.prepare('SELECT * FROM sales_lost_events WHERE opportunity_id=? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(String(opportunityId || '')) || null;
}
function reviveEventFor(lostEventId) {
  if (!lostEventId) return null;
  const db = ensure();
  return db.prepare('SELECT * FROM sales_revive_events WHERE lost_event_id=? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(String(lostEventId)) || null;
}
function lostEventIsRevived(lostEvent) { return !!reviveEventFor(lostEvent?.id); }
function mapReviveEvent(r) {
  return {
    id: r.id, opportunityId: r.opportunity_id, lostEventId: r.lost_event_id || null,
    reviveDate: r.revive_date || null, restoreStage: r.restore_stage || null,
    restoreStageName: STAGES_CN[r.restore_stage] || r.restore_stage || null,
    note: r.note || null, createdAt: r.created_at, createdBy: r.created_by || null,
  };
}

// 1) 丢单标记
export async function markLost(user, {
  opportunityId,
  reason,
  note,
  lostDate,
  requestId,
  operationKey,
} = {}) {
  const oid = String(opportunityId || '');
  if (!oid) return fail('NO_OPPORTUNITY', '缺少商机ID');
  if (!canDoAction(user, 'opportunity.manage')) return fail('FORBIDDEN', '无权标记商机丢单');
  if (!reason || !LOST_REASON_SET.has(String(reason))) return fail('BAD_REASON', `非法丢单原因：${reason}`);
  const date = (lostDate && String(lostDate).trim())
    ? String(lostDate).trim().slice(0, 10)
    : ymd(new Date());
  const operation = normalizeOperation(user, {
    type: 'sales.lost',
    opportunityId: oid,
    requestId,
    operationKey,
    request: {
      reason: String(reason),
      note: note == null || note === '' ? null : String(note),
      lostDate: date,
    },
  });
  if (!operation.ok) return operation;

  const db = ensure();
  const previous = readOperationAction(db, operation.actionId);
  if (previous) {
    const conflict = operationConflict(previous, operation.payload);
    if (conflict) return fail('CONFLICT', conflict);
    return replayOperation(previous);
  }

  const loaded = await loadOperationOpportunity(user, oid);
  if (!loaded.ok) return loaded;
  const opp = loaded.opportunity || {};
  const meta = metaOf(oid);
  const amountFen = amountFenOf(opp, meta);
  let local;
  try {
    db.exec('BEGIN IMMEDIATE');
    const raced = readOperationAction(db, operation.actionId);
    if (raced) {
      const conflict = operationConflict(raced, operation.payload);
      local = conflict
        ? { response: fail('CONFLICT', conflict) }
        : { response: replayOperation(raced) };
    } else {
      const latest = latestLostEvent(oid);
      if (latest && !lostEventIsRevived(latest)) {
        const response = ok({
          id: latest.id,
          opportunityId: oid,
          replayed: true,
          eventReplayed: true,
          remoteStageState: 'UNKNOWN',
        });
        writeOperationResult(
          db,
          operation.actionId,
          user,
          'sales.lost',
          oid,
          operation.payload,
          'DONE',
          response,
        );
        local = { response };
      } else {
        const eventId = uid('lost');
        db.prepare(`INSERT INTO sales_lost_events
          (id,opportunity_id,reason,note,lost_date,amount_fen,from_stage,created_at,created_by)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(
          eventId,
          oid,
          String(reason),
          note == null || note === '' ? null : String(note),
          date,
          amountFen == null ? null : Math.round(amountFen),
          opp.stage || null,
          nowSql(),
          user?.name || user?.userid || null,
        );
        const pending = {
          id: eventId,
          opportunityId: oid,
          remoteStageState: 'PENDING',
        };
        writeOperationResult(
          db,
          operation.actionId,
          user,
          'sales.lost',
          oid,
          operation.payload,
          'EXECUTING',
          pending,
        );
        local = { eventId, pending };
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return fail('EVENT_WRITE_FAILED', `丢单事件写入失败：${error?.message || error}`);
  }
  if (local.response) return local.response;

  let remoteStageState = 'UNKNOWN';
  try {
    const repoMod = await import('../repo.js');
    if (typeof repoMod.updateOpportunityStageRecord === 'function') {
      const updated = await repoMod.updateOpportunityStageRecord(oid, 'LOST');
      remoteStageState = updated ? 'SYNCED' : 'UNKNOWN';
      if (updated) {
        // Twenty 的 CUSTOMER 同时承载 SIGNED/LOST，必须补记本地阶段历史，
        // 否则 toOpportunityView 会把丢单商机还原成已签约。
        recordStageChange(user, {
          opportunityId: oid,
          fromStage: opp.stage || null,
          toStage: 'LOST',
          note: '丢单标记',
        });
      }
    }
  } catch { /* 事件已记，远端阶段待核对；同 requestId 不得重复写事件 */ }
  try {
    cancelOccurrencesForEntity({
      entityType: 'opportunity',
      entityId: oid,
      reason: { terminalStage: 'LOST', lostEventId: local.eventId },
      cancelledBy: user?.userid || 'system:sales-lost',
    });
  } catch { /* worker 会在发送前再次检查未回捞丢单事件 */ }
  const result = ok({
    id: local.eventId,
    opportunityId: oid,
    remoteStageState,
  });
  writeOperationResult(
    db,
    operation.actionId,
    user,
    'sales.lost',
    oid,
    operation.payload,
    'DONE',
    result,
  );
  return result;
}

// 1b) 补改最近一次丢单原因（不改阶段、不新增丢单事件）
export function updateLostReason(user, { opportunityId, reason, note } = {}) {
  const oid = String(opportunityId || '');
  if (!oid) return fail('NO_OPPORTUNITY', '缺少商机ID');
  if (!canDoAction(user, 'opportunity.manage')) return fail('FORBIDDEN', '无权修改商机丢单原因');
  if (!reason || !LOST_REASON_SET.has(String(reason))) return fail('BAD_REASON', `非法丢单原因：${reason}`);
  const latest = latestLostEvent(oid);
  if (!latest) return fail('NOT_LOST', '该商机没有丢单记录，无法补改原因');
  const db = ensure();
  db.prepare('UPDATE sales_lost_events SET reason=?, note=? WHERE id=?').run(String(reason), note == null ? latest.note : String(note), latest.id);
  return ok({ id: latest.id, opportunityId: oid, reason: String(reason), note: note == null ? latest.note : String(note) });
}

// 2) 回捞
export async function reviveLost(user, {
  opportunityId,
  restoreStage,
  note,
  requestId,
  operationKey,
} = {}) {
  const oid = String(opportunityId || '');
  if (!oid) return fail('NO_OPPORTUNITY', '缺少商机ID');
  if (!canDoAction(user, 'opportunity.manage')) return fail('FORBIDDEN', '无权回捞商机');
  const restore = (restoreStage && STAGES_CN[restoreStage]) ? String(restoreStage) : DEFAULT_RESTORE_STAGE;
  const operation = normalizeOperation(user, {
    type: 'sales.revive',
    opportunityId: oid,
    requestId,
    operationKey,
    request: {
      restoreStage: restore,
      note: note == null || note === '' ? null : String(note),
    },
  });
  if (!operation.ok) return operation;

  const db = ensure();
  const previous = readOperationAction(db, operation.actionId);
  if (previous) {
    const conflict = operationConflict(previous, operation.payload);
    if (conflict) return fail('CONFLICT', conflict);
    return replayOperation(previous);
  }

  const loaded = await loadOperationOpportunity(user, oid);
  if (!loaded.ok) return loaded;
  let local;
  try {
    db.exec('BEGIN IMMEDIATE');
    const raced = readOperationAction(db, operation.actionId);
    if (raced) {
      const conflict = operationConflict(raced, operation.payload);
      local = conflict
        ? { response: fail('CONFLICT', conflict) }
        : { response: replayOperation(raced) };
    } else {
      const latest = latestLostEvent(oid);
      if (!latest) {
        local = { response: fail('NOT_LOST', '该商机没有丢单记录，无法回捞') };
      } else {
        const existingRevive = reviveEventFor(latest.id);
        if (existingRevive) {
          const response = ok({
            reviveId: existingRevive.id,
            opportunityId: oid,
            restoreStage: existingRevive.restore_stage,
            replayed: true,
            eventReplayed: true,
            remoteStageState: 'UNKNOWN',
          });
          writeOperationResult(
            db,
            operation.actionId,
            user,
            'sales.revive',
            oid,
            operation.payload,
            'DONE',
            response,
          );
          local = { response };
        } else {
          const reviveId = uid('rev');
          db.prepare(`INSERT INTO sales_revive_events
            (id,opportunity_id,lost_event_id,revive_date,restore_stage,note,created_at,created_by)
            VALUES (?,?,?,?,?,?,?,?)`).run(
            reviveId,
            oid,
            latest.id,
            ymd(new Date()),
            restore,
            note == null || note === '' ? null : String(note),
            nowSql(),
            user?.name || user?.userid || null,
          );
          const pending = {
            reviveId,
            opportunityId: oid,
            restoreStage: restore,
            remoteStageState: 'PENDING',
          };
          writeOperationResult(
            db,
            operation.actionId,
            user,
            'sales.revive',
            oid,
            operation.payload,
            'EXECUTING',
            pending,
          );
          local = { reviveId, pending };
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return fail('EVENT_WRITE_FAILED', `回捞事件写入失败：${error?.message || error}`);
  }
  if (local.response) return local.response;

  let remoteStageState = 'UNKNOWN';
  try {
    const repoMod = await import('../repo.js');
    if (typeof repoMod.updateOpportunityStageRecord === 'function') {
      const updated = await repoMod.updateOpportunityStageRecord(oid, restore);
      remoteStageState = updated ? 'SYNCED' : 'UNKNOWN';
      if (updated) {
        // 回捞同样要补记阶段历史，避免 Twenty CUSTOMER 投影回退为 SIGNED。
        recordStageChange(user, {
          opportunityId: oid,
          fromStage: 'LOST',
          toStage: restore,
          note: '丢单回捞',
        });
      }
    }
  } catch { /* 事件已记，远端阶段待核对；同 requestId 不得重复写事件 */ }
  const result = ok({
    reviveId: local.reviveId,
    opportunityId: oid,
    restoreStage: restore,
    remoteStageState,
  });
  writeOperationResult(
    db,
    operation.actionId,
    user,
    'sales.revive',
    oid,
    operation.payload,
    'DONE',
    result,
  );
  return result;
}

// 3) 丢单复盘
export async function lostReview(user, { ownerUserid, from, to } = {}) {
  const amountVisible = canReadField(user, 'opportunity.amount');
  const db = ensure();
  const pairs = await loadVisibleOpportunities(user, { ownerUserid });
  const visibleIds = new Set(pairs.map((p) => p.opp.id));
  const fromTs = from ? Date.parse(String(from)) : null;
  const toTs = to ? Date.parse(String(to)) : null;
  const inRange = (dateStr) => {
    const t = dateStr ? Date.parse(String(dateStr)) : null;
    if (t == null || !Number.isFinite(t)) return fromTs == null && toTs == null;
    if (fromTs != null && t < fromTs) return false;
    if (toTs != null && t > toTs + DAY_MS) return false;
    return true;
  };

  let currentLostCount = 0;
  let currentLostAmountFen = 0;
  let wonCount = 0;
  for (const { opp, meta } of pairs) {
    if (opp.stage === 'LOST') {
      currentLostCount += 1;
      const fen = amountFenOf(opp, meta);
      if (fen != null && fen > 0) currentLostAmountFen += fen;
    } else if (opp.stage === 'SIGNED') {
      wonCount += 1;
    }
  }
  const denom = wonCount + currentLostCount;
  let closedLostRate; let noSample = false;
  if (denom === 0) { closedLostRate = null; noSample = true; } else { closedLostRate = currentLostCount / denom; }

  const lostRows = db.prepare('SELECT * FROM sales_lost_events ORDER BY created_at ASC, id ASC').all()
    .filter((r) => visibleIds.has(r.opportunity_id))
    .filter((r) => inRange(r.lost_date || r.created_at));

  const reasonAgg = new Map();
  let historicalLostCount = 0;
  let historicalLostAmountFen = 0;
  let unfilledReasonCount = 0;
  for (const r of lostRows) {
    historicalLostCount += 1;
    const fen = r.amount_fen == null ? null : Number(r.amount_fen);
    if (fen != null) historicalLostAmountFen += fen;
    const key = (r.reason && LOST_REASON_CN[r.reason]) ? r.reason : '__EMPTY__';
    if (key === '__EMPTY__') unfilledReasonCount += 1;
    if (!reasonAgg.has(key)) reasonAgg.set(key, { count: 0, amountFen: 0 });
    const a = reasonAgg.get(key);
    a.count += 1;
    if (fen != null) a.amountFen += fen;
  }

  const lostByReason = [...reasonAgg.entries()].map(([key, a]) => ({
    reason: key === '__EMPTY__' ? null : key,
    reasonName: key === '__EMPTY__' ? '未填写' : (LOST_REASON_CN[key] || key),
    count: a.count,
    amountFen: amountVisible ? a.amountFen : null,
  })).sort((x, y) => (y.amountFen || 0) - (x.amountFen || 0) || y.count - x.count);

  const currentLostItems = [];
  for (const { opp, meta } of pairs) {
    if (opp.stage !== 'LOST') continue;
    const ev = latestLostEvent(opp.id);
    const fen = amountFenOf(opp, meta);
    currentLostItems.push({
      opportunityId: opp.id, name: opp.name, company: opp.company?.name || null,
      amountFen: amountVisible ? (fen == null ? null : fen) : null,
      reason: ev?.reason || null,
      reasonName: ev?.reason ? (LOST_REASON_CN[ev.reason] || ev.reason) : '未填写',
      lostDate: ev?.lost_date || null,
    });
  }

  const oppNameById = new Map(pairs.map((p) => [p.opp.id, p.opp.name]));
  const allLostVisible = db.prepare('SELECT * FROM sales_lost_events ORDER BY created_at ASC, id ASC').all()
    .filter((r) => visibleIds.has(r.opportunity_id));
  const pendingRevive = [];
  for (const r of allLostVisible) {
    if (lostEventIsRevived(r)) continue;
    pendingRevive.push({
      opportunityId: r.opportunity_id, name: oppNameById.get(r.opportunity_id) || null,
      lostEventId: r.id, reason: r.reason || null,
      reasonName: r.reason ? (LOST_REASON_CN[r.reason] || r.reason) : '未填写',
      lostDate: r.lost_date || null,
      amountFen: amountVisible ? (r.amount_fen == null ? null : Number(r.amount_fen)) : null,
    });
  }

  const reviveHistory = [];
  const reviveRows = db.prepare('SELECT * FROM sales_revive_events ORDER BY created_at ASC, id ASC').all()
    .filter((r) => visibleIds.has(r.opportunity_id));
  for (const r of reviveRows) {
    const m = mapReviveEvent(r);
    m.name = oppNameById.get(r.opportunity_id) || null;
    if (r.lost_event_id) {
      const le = db.prepare('SELECT * FROM sales_lost_events WHERE id=?').get(r.lost_event_id);
      m.amountFen = amountVisible ? (le?.amount_fen == null ? null : Number(le.amount_fen)) : null;
      m.reasonName = le?.reason ? (LOST_REASON_CN[le.reason] || le.reason) : null;
    }
    reviveHistory.push(m);
  }

  const out = {
    ok: true,
    currentLostCount,
    currentLostAmountFen: amountVisible ? currentLostAmountFen : null,
    wonCount,
    closedLostRate,
    historicalLostCount,
    historicalLostAmountFen: amountVisible ? historicalLostAmountFen : null,
    lostByReason,
    currentLostItems,
    pendingRevive,
    reviveHistory,
    unfilledReasonCount,
    ownerFilter: ownerUserid || null,
    range: { from: from || null, to: to || null },
    dataTime: nowSql(),
  };
  if (noSample) out.noSample = true;
  if (!amountVisible) out.amountHidden = true;
  return out;
}

// 4) 成交统计
export async function dealStats(user, { from, to, ownerUserid } = {}) {
  const amountVisible = canReadField(user, 'opportunity.amount');
  const db = ensure();
  const pairs = await loadVisibleOpportunities(user, { ownerUserid });
  const byId = new Map(pairs.map((p) => [p.opp.id, p]));
  const fromTs = from ? Date.parse(String(from)) : null;
  const toTs = to ? Date.parse(String(to)) : null;

  const signedRows = db.prepare("SELECT * FROM crm_stage_history WHERE to_stage='SIGNED' ORDER BY changed_at ASC, id ASC").all();
  const firstSignedAt = new Map();
  for (const h of signedRows) {
    if (!byId.has(h.opportunity_id)) continue;
    const t = Date.parse(h.changed_at);
    if (!Number.isFinite(t)) continue;
    if (fromTs != null && t < fromTs) continue;
    if (toTs != null && t > toTs + DAY_MS - 1) continue;
    if (!firstSignedAt.has(h.opportunity_id)) firstSignedAt.set(h.opportunity_id, h.changed_at);
  }

  const monthAgg = new Map();
  let dealAmountFen = 0;
  for (const [oppId, changedAt] of firstSignedAt.entries()) {
    const p = byId.get(oppId);
    const fen = amountFenOf(p.opp, p.meta);
    if (fen != null && fen > 0) dealAmountFen += fen;
    const month = String(changedAt).slice(0, 7);
    if (!monthAgg.has(month)) monthAgg.set(month, { count: 0, amountFen: 0 });
    const m = monthAgg.get(month);
    m.count += 1;
    if (fen != null && fen > 0) m.amountFen += fen;
  }

  const dealCount = firstSignedAt.size;
  const avgDealFen = dealCount > 0 ? Math.round(dealAmountFen / dealCount) : null;
  const byMonth = [...monthAgg.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([month, v]) => ({ month, count: v.count, amountFen: amountVisible ? v.amountFen : null }));

  const out = {
    ok: true, dealCount,
    dealAmountFen: amountVisible ? dealAmountFen : null,
    avgDealFen: amountVisible ? avgDealFen : null,
    byMonth, range: { from: from || null, to: to || null },
    ownerFilter: ownerUserid || null, dataTime: nowSql(),
  };
  if (dealCount === 0) out.noSample = true;
  if (!amountVisible) out.amountHidden = true;
  return out;
}

// 5) 沉默预警
export async function silentWarning(user, { thresholdDays = 14, today, ownerUserid } = {}) {
  const db = ensure();
  const pairs = await loadVisibleOpportunities(user, { ownerUserid });
  const now = today ? new Date(today) : new Date();
  const th = Number(thresholdDays) > 0 ? Number(thresholdDays) : 14;

  const items = [];
  for (const { opp, meta } of pairs) {
    if (!OPEN_STAGES.includes(opp.stage)) continue;
    let lastVisitAt = null;
    if (meta && meta.customer_id) {
      const row = db.prepare(`
        SELECT MAX(v.visited_at) AS lastAt FROM cust_visits v
          JOIN cust_entities e ON e.id = v.entity_id WHERE e.customer_id = ?
      `).get(meta.customer_id);
      lastVisitAt = row?.lastAt || null;
    }
    let lastFollowAt = null;
    const hist = db.prepare('SELECT * FROM crm_stage_history WHERE opportunity_id=? ORDER BY changed_at DESC, id DESC').all(opp.id);
    for (const h of hist) {
      if (isSystemAction(h.actor_name, h.note, h.action_id)) continue;
      lastFollowAt = h.changed_at; break;
    }
    let lastContactAt = null;
    for (const cand of [lastVisitAt, lastFollowAt]) {
      if (!cand) continue;
      if (!lastContactAt || Date.parse(cand) > Date.parse(lastContactAt)) lastContactAt = cand;
    }
    let fromCreate = false; let baseAt;
    if (lastContactAt) { baseAt = lastContactAt; }
    else { baseAt = meta?.created_business_date || opp.createdAt || opp.updatedAt || null; fromCreate = true; }
    const daysSilent = baseAt ? dayDiff(baseAt, now) : null;
    items.push({
      opportunityId: opp.id, name: opp.name,
      daysSilent: daysSilent == null ? null : Math.max(0, daysSilent),
      fromCreate, lastContactAt: lastContactAt || null,
      stage: opp.stage, stageName: STAGES_CN[opp.stage] || opp.stage,
    });
  }
  items.sort((a, b) => {
    const aFull = a.daysSilent != null && a.daysSilent >= th;
    const bFull = b.daysSilent != null && b.daysSilent >= th;
    if (aFull !== bFull) return aFull ? -1 : 1;
    const ad = a.daysSilent == null ? -1 : a.daysSilent;
    const bd = b.daysSilent == null ? -1 : b.daysSilent;
    return bd - ad;
  });
  return {
    ok: true, thresholdDays: th, count: items.length,
    triggered: items.filter((x) => x.daysSilent != null && x.daysSilent >= th).length,
    items,
  };
}

// 6) 加权预测
export async function weightedForecast(user, { weights, ownerUserid, weightVersion } = {}) {
  const amountVisible = canReadField(user, 'opportunity.amount');
  const w = { ...DEFAULT_FORECAST_WEIGHTS };
  if (weights && typeof weights === 'object') {
    for (const k of Object.keys(DEFAULT_FORECAST_WEIGHTS)) {
      if (weights[k] != null && Number.isFinite(Number(weights[k]))) w[k] = Number(weights[k]);
    }
  }
  const pairs = await loadVisibleOpportunities(user, { ownerUserid });
  let inPipelineWeightedFen = 0;
  let wonFen = 0;
  const byCurrency = {};
  const getCur = (cur) => {
    if (!byCurrency[cur]) byCurrency[cur] = { inPipelineWeightedFen: 0, wonFen: 0, combinedFen: 0 };
    return byCurrency[cur];
  };
  for (const { opp, meta } of pairs) {
    const fen = amountFenOf(opp, meta);
    if (fen == null || fen <= 0) continue;
    const cur = currencyOf(opp, meta);
    if (opp.stage === 'SIGNED') { wonFen += fen; getCur(cur).wonFen += fen; }
    else if (OPEN_STAGES.includes(opp.stage)) {
      const wt = w[opp.stage];
      if (wt == null) continue;
      const weighted = Math.round(fen * wt);
      inPipelineWeightedFen += weighted;
      getCur(cur).inPipelineWeightedFen += weighted;
    }
  }
  const combinedFen = inPipelineWeightedFen + wonFen;
  for (const cur of Object.keys(byCurrency)) {
    byCurrency[cur].combinedFen = byCurrency[cur].inPipelineWeightedFen + byCurrency[cur].wonFen;
    if (!amountVisible) {
      byCurrency[cur].inPipelineWeightedFen = null;
      byCurrency[cur].wonFen = null;
      byCurrency[cur].combinedFen = null;
    }
  }
  const out = {
    ok: true,
    inPipelineWeightedFen: amountVisible ? inPipelineWeightedFen : null,
    wonFen: amountVisible ? wonFen : null,
    combinedFen: amountVisible ? combinedFen : null,
    byCurrency, weights: w,
    weightVersion: weightVersion || 'v1-default',
    note: '权重为可配置的销售假设，界面需标明生效版本。',
    dataTime: nowSql(),
  };
  if (!amountVisible) out.amountHidden = true;
  return out;
}

/**
 * 商机统一审计时间线。
 *
 * 权限先于聚合：没有对象可见性时不读取任何来源表。单表/单数据源异常
 * 只把该来源标为失败，其余来源继续返回，整体标记 partial。
 */
export async function listOpportunityAudit(user, opportunityId, { limit = 200 } = {}) {
  const oid = String(opportunityId || '').trim();
  if (!oid) return fail('NO_OPPORTUNITY', '缺少商机ID');
  let opportunity = null;
  try {
    opportunity = await getOpportunityById(oid);
  } catch (error) {
    return fail('REMOTE_FAILED', `读取商机失败：${error?.message || error}`);
  }
  const profile = getProfile(oid);
  if (!opportunity && !profile) return fail('NOT_FOUND', '商机不存在');
  if (!canSeeOpportunity(user, opportunity || profile || { id: oid })) {
    return fail('FORBIDDEN', '无权查看该商机历史');
  }

  const max = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)));
  const db = ensure();
  const ids = [...new Set([oid, profile?.local_id].filter(Boolean).map(String))];
  const placeholders = ids.map(() => '?').join(',');
  const items = [];
  const sourceStatus = {};

  const runSource = (source, loader) => {
    try {
      const rows = loader() || [];
      sourceStatus[source] = { ok: true, count: rows.length };
      return rows;
    } catch (error) {
      sourceStatus[source] = {
        ok: false,
        count: 0,
        error: String(error?.message || error),
      };
      return [];
    }
  };

  const stageRows = runSource('crm_stage_history', () => db.prepare(
    `SELECT * FROM crm_stage_history
     WHERE opportunity_id IN (${placeholders})
     ORDER BY changed_at DESC, id DESC`,
  ).all(...ids));
  for (const row of stageRows) {
    items.push({
      id: row.id,
      objectId: oid,
      type: 'stage_changed',
      actorUserid: row.actor_userid || null,
      actorName: row.actor_name || null,
      at: row.changed_at,
      diff: {
        fromStage: row.from_stage || null,
        toStage: row.to_stage || null,
        note: row.note || null,
        actionId: row.action_id || null,
      },
      status: 'DONE',
      source: 'crm_stage_history',
    });
  }

  const lostRows = runSource('sales_lost_events', () => db.prepare(
    `SELECT * FROM sales_lost_events
     WHERE opportunity_id IN (${placeholders})
     ORDER BY created_at DESC, id DESC`,
  ).all(...ids));
  for (const row of lostRows) {
    items.push({
      id: row.id,
      objectId: oid,
      type: 'sales_lost',
      actorUserid: null,
      actorName: row.created_by || null,
      at: row.created_at,
      diff: {
        reason: row.reason || null,
        note: row.note || null,
        lostDate: row.lost_date || null,
        amountFen: row.amount_fen == null ? null : Number(row.amount_fen),
        fromStage: row.from_stage || null,
      },
      status: 'LOST',
      source: 'sales_lost_events',
    });
  }

  const reviveRows = runSource('sales_revive_events', () => db.prepare(
    `SELECT * FROM sales_revive_events
     WHERE opportunity_id IN (${placeholders})
     ORDER BY created_at DESC, id DESC`,
  ).all(...ids));
  for (const row of reviveRows) {
    items.push({
      id: row.id,
      objectId: oid,
      type: 'sales_revive',
      actorUserid: null,
      actorName: row.created_by || null,
      at: row.created_at,
      diff: {
        lostEventId: row.lost_event_id || null,
        reviveDate: row.revive_date || null,
        restoreStage: row.restore_stage || null,
        note: row.note || null,
      },
      status: 'REVIVED',
      source: 'sales_revive_events',
    });
  }

  const draftRows = runSource('change_drafts', () => db.prepare(
    `SELECT * FROM change_drafts
     WHERE target_type='opportunity'
       AND target_id IN (${placeholders})
     ORDER BY updated_at DESC, id DESC`,
  ).all(...ids));
  for (const row of draftRows) {
    let draftItems = [];
    try {
      draftItems = db.prepare(
        `SELECT id,field,old_value,new_value,evidence,op,exec_status,created_at
         FROM change_draft_items
         WHERE draft_id=?
         ORDER BY created_at ASC, id ASC`,
      ).all(row.id).map((itemRow) => ({
        id: itemRow.id,
        field: itemRow.field,
        oldValue: itemRow.old_value,
        newValue: itemRow.new_value,
        evidence: itemRow.evidence,
        op: itemRow.op,
        executionStatus: itemRow.exec_status,
      }));
    } catch (error) {
      sourceStatus.change_drafts = {
        ...(sourceStatus.change_drafts || { count: draftRows.length }),
        ok: false,
        error: String(error?.message || error),
      };
    }
    items.push({
      id: row.id,
      objectId: oid,
      type: 'field_change_draft',
      actorUserid: row.initiator_userid || null,
      actorName: row.initiator_name || null,
      at: row.updated_at || row.created_at,
      diff: {
        items: draftItems,
        revision: Number(row.revision || 0),
        payloadHash: row.payload_hash || null,
        rejectReason: row.reject_reason || null,
      },
      status: row.status,
      source: 'change_drafts',
    });
  }

  const handoffRows = runSource('stage_handoffs', () => db.prepare(
    `SELECT * FROM stage_handoffs
     WHERE object_type='opportunity'
       AND object_id IN (${placeholders})
     ORDER BY updated_at DESC, id DESC`,
  ).all(...ids));
  for (const row of handoffRows) {
    const actorUserid = row.accepted_by || row.decision_by || row.from_userid || null;
    items.push({
      id: row.id,
      objectId: oid,
      type: 'stage_handoff',
      actorUserid,
      actorName: actorUserid ? (nameOfUserid(String(actorUserid)) || String(actorUserid)) : null,
      at: row.updated_at || row.created_at,
      diff: {
        fromStage: row.from_stage || null,
        toStage: row.to_stage || null,
        fromUserid: row.from_userid || null,
        toUserid: row.to_userid || null,
        acceptedBy: row.accepted_by || null,
        decisionBy: row.decision_by || null,
        requestId: row.request_id || null,
        payloadHash: row.payload_hash || null,
        rejectionReason: row.rejection_reason || null,
        payload: parseStoredJson(row.payload),
      },
      status: row.status,
      source: 'stage_handoffs',
    });
  }

  items.sort((left, right) => {
    const leftTime = Date.parse(left.at || '');
    const rightTime = Date.parse(right.at || '');
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return rightTime - leftTime;
    }
    if (Number.isFinite(leftTime) !== Number.isFinite(rightTime)) {
      return Number.isFinite(leftTime) ? -1 : 1;
    }
    return String(right.id || '').localeCompare(String(left.id || ''));
  });

  return ok({
    opportunityId: oid,
    items: items.slice(0, max),
    partial: Object.values(sourceStatus).some((status) => status.ok === false),
    sourceStatus,
    dataTime: nowSql(),
  });
}

export function __resetSalesAnalyticsForTest() {
  const db = ensure();
  db.exec('DELETE FROM sales_lost_events; DELETE FROM sales_revive_events;');
  return db;
}
