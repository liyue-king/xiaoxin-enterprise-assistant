/**
 * 多动作批次（S044）：一条输入拆成多个业务动作，每个动作独立状态、授权与幂等。
 * 安全边界：批次归属只认创建者；空身份/跨用户/跨会话拒绝；执行以条件 UPDATE 原子领取。
 * 执行器不复制业务逻辑：走访走 CRM.createInteraction，商机走 CRM.createOpportunity。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { createHash } from 'node:crypto';

function db() { return ensureCollab(); }
function ensureSchema() {
  const d = db();
  d.exec(`
    CREATE TABLE IF NOT EXISTS multi_action_batches (
      id TEXT PRIMARY KEY, channel_type TEXT, channel_id TEXT, userid TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS multi_action_items (
      id TEXT PRIMARY KEY, batch_id TEXT, seq INTEGER, kind TEXT, status TEXT NOT NULL DEFAULT 'PENDING',
      payload_json TEXT, result_json TEXT, authorized_by TEXT, executed_at TEXT, created_at TEXT, updated_at TEXT
    );
  `);
  for (const [col, type] of [['operation_key','TEXT'],['params_hash','TEXT'],['claimed_at','TEXT'],['remote_object_id','TEXT']]) {
    try { d.exec(`ALTER TABLE multi_action_items ADD COLUMN ${col} ${type}`); } catch { /* already exists */ }
  }
}
function batchOf(id) { return db().prepare('SELECT * FROM multi_action_batches WHERE id=?').get(String(id)); }
function rowOf(batchId, itemId) { return db().prepare('SELECT * FROM multi_action_items WHERE batch_id=? AND id=?').get(String(batchId), String(itemId)); }
function isOwner(user, b) { return Boolean(user && user.userid && b && String(user.userid) === String(b.userid)); }
function sessionOf(b) { return `${b?.channel_type || ''}:${b?.channel_id || ''}`; }
function sessionOk(b, sessionKey) { return sessionKey == null || String(sessionKey) === sessionOf(b); }
function view(r) {
  if (!r) return null;
  let payload = {}; let result = null;
  try { payload = JSON.parse(r.payload_json || '{}'); } catch {}
  try { result = r.result_json ? JSON.parse(r.result_json) : null; } catch {}
  return { id: r.id, seq: r.seq, kind: r.kind, status: r.status, payload, result, authorizedBy: r.authorized_by, executedAt: r.executed_at };
}

export function createBatch(user, { channelType = 'single', channelId = '', actions = [] } = {}) {
  ensureSchema();
  if (!user?.userid) return { ok: false, code: 'MISSING_USER' };
  if (!Array.isArray(actions) || !actions.length) return { ok: false, code: 'NO_ACTIONS' };
  const d = db(); const id = uid('mab'); const ts = nowSql();
  d.prepare('INSERT INTO multi_action_batches (id,channel_type,channel_id,userid,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, channelType, channelId, user.userid, ts, ts);
  const ins = d.prepare('INSERT INTO multi_action_items (id,batch_id,seq,kind,status,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)');
  const items = actions.map((a, i) => { const iid = uid('mai'); ins.run(iid, id, i + 1, String(a.kind || ''), 'PENDING', JSON.stringify(a), ts, ts); const opKey = 'ma:' + iid; d.prepare("UPDATE multi_action_items SET operation_key=?,params_hash=? WHERE id=?").run(opKey, createHash('sha256').update(JSON.stringify(a)).digest('hex').slice(0,16), iid); return { id: iid, seq: i + 1, kind: a.kind, status: 'PENDING', operationKey: opKey }; });
  return { ok: true, batchId: id, items };
}

export function listBatch(batchId, viewer, sessionKey = null) {
  ensureSchema();
  const b = batchOf(batchId);
  if (!b) return { ok: false, code: 'NOT_FOUND' };
  if (!isOwner(viewer, b) || !sessionOk(b, sessionKey)) return { ok: false, code: 'FORBIDDEN' };
  return { ok: true, batchId: b.id, items: db().prepare('SELECT * FROM multi_action_items WHERE batch_id=? ORDER BY seq').all(b.id).map(view) };
}

export function authorizeAction(user, batchId, itemId, sessionKey = null) {
  ensureSchema();
  if (!user?.userid) return { ok: false, code: 'MISSING_USER' };
  const b = batchOf(batchId);
  if (!b) return { ok: false, code: 'NOT_FOUND' };
  if (!isOwner(user, b) || !sessionOk(b, sessionKey)) return { ok: false, code: 'FORBIDDEN' };
  const r = rowOf(batchId, itemId);
  if (!r) return { ok: false, code: 'NOT_FOUND' };
  const claimed = db().prepare("UPDATE multi_action_items SET status='AUTHORIZED',authorized_by=?,updated_at=? WHERE id=? AND status='PENDING'").run(user.userid, nowSql(), r.id);
  if (Number(claimed.changes) === 0) return { ok: false, code: 'BAD_STATE', status: rowOf(batchId, itemId)?.status };
  return { ok: true, itemId: r.id, status: 'AUTHORIZED' };
}

/** 执行一个已授权动作；其他动作保持 PENDING。同一动作并发只有一个执行者。 */
export async function resolveRemoteAction({ operationKey, payload } = {}) {
  // 只对支持 operationKey 的商机创建做远端核实；查不到/查询异常返回 unknown，不擅自重试。
  if (!operationKey) return { unknown: true };
  try {
    const CRM = await import('../crm.js');
    const r = CRM.findOpportunityByOperationKey(operationKey);
    if (r.found) return { found: true, remoteObjectId: r.opportunityId };
    return { unknown: true, reason: '远端暂未查到，不能认定未执行' };
  } catch (e) { return { unknown: true, reason: e.message }; }
}

export async function recoverAction(user, batchId, itemId, resolver = globalThis.__BOT_TEST_REMOTE_RESOLVER__ || resolveRemoteAction) {
  ensureSchema();
  if (!user?.userid) return { ok: false, code: 'MISSING_USER' };
  const b = batchOf(batchId);
  if (!b || !isOwner(user, b)) return { ok: false, code: 'FORBIDDEN' };
  const r = rowOf(batchId, itemId);
  if (!r) return { ok: false, code: 'NOT_FOUND' };
  if (r.status === 'DONE') return { ok: true, status: 'DONE', replayed: true, result: view(r).result };
  if (r.status !== 'EXECUTING') return { ok: false, code: 'NOT_EXECUTING', status: r.status };
  const age = Date.now() - (Date.parse(r.claimed_at || '') || 0);
  if (age < 5000) return { ok: false, code: 'IN_PROGRESS', status: 'EXECUTING' };
  if (typeof resolver !== 'function') {
    db().prepare("UPDATE multi_action_items SET status='UNKNOWN',updated_at=? WHERE id=?").run(nowSql(), r.id);
    return { ok: false, code: 'UNKNOWN', status: 'UNKNOWN', operationKey: r.operation_key };
  }
  const remote = await resolver({ operationKey: r.operation_key, payload: JSON.parse(r.payload_json || '{}') });
  if (remote && remote.found) {
    db().prepare("UPDATE multi_action_items SET status='DONE',remote_object_id=?,updated_at=? WHERE id=?").run(String(remote.remoteObjectId || ''), nowSql(), r.id);
    return { ok: true, status: 'DONE', recovered: true, remoteObjectId: remote.remoteObjectId || null };
  }
  if (remote && remote.notFound) {
    db().prepare("UPDATE multi_action_items SET status='AUTHORIZED',claimed_at=NULL,updated_at=? WHERE id=?").run(nowSql(), r.id);
    return { ok: true, status: 'AUTHORIZED', recovered: true, retryable: true };
  }
  db().prepare("UPDATE multi_action_items SET status='UNKNOWN',updated_at=? WHERE id=?").run(nowSql(), r.id);
  return { ok: false, code: 'UNKNOWN', status: 'UNKNOWN', operationKey: r.operation_key };
}

export async function executeAction(user, batchId, itemId, sessionKey = null) {
  ensureSchema();
  if (!user?.userid) return { ok: false, code: 'MISSING_USER' };
  const b = batchOf(batchId);
  if (!b) return { ok: false, code: 'NOT_FOUND' };
  if (!isOwner(user, b) || !sessionOk(b, sessionKey)) return { ok: false, code: 'FORBIDDEN' };
  let r = rowOf(batchId, itemId);
  if (!r) return { ok: false, code: 'NOT_FOUND' };
  // 先授权再回放：已完成结果也只允许批次归属者读取。
  if (r.status === 'DONE') return { ok: true, replayed: true, status: 'DONE', result: view(r).result };
  if (r.status === 'EXECUTING') return { ok: false, code: 'IN_PROGRESS', status: 'EXECUTING' };
  if (r.status !== 'AUTHORIZED') return { ok: false, code: 'NOT_AUTHORIZED', status: r.status };
  const claim = db().prepare("UPDATE multi_action_items SET status='EXECUTING',claimed_at=?,updated_at=? WHERE id=? AND status='AUTHORIZED'").run(nowSql(), nowSql(), r.id);
  if (Number(claim.changes) === 0) {
    r = rowOf(batchId, itemId);
    if (r?.status === 'DONE') return { ok: true, replayed: true, status: 'DONE', result: view(r).result };
    return { ok: false, code: 'IN_PROGRESS', status: r?.status || 'UNKNOWN' };
  }
  const payload = JSON.parse(r.payload_json || '{}');
  const startedAt = Date.now();
  let result;
  try {
    if (typeof globalThis.__BOT_TEST_ACTION_EXECUTOR__ === 'function') {
      result = await globalThis.__BOT_TEST_ACTION_EXECUTOR__({ kind: r.kind, payload, operationKey: r.operation_key, itemId: r.id });
    } else if (r.kind === 'visit') {
      const CRM = await import('../crm/interactions.js');
      const task = payload.task || {};
      let companyId = payload.companyId || task.slots?.companyId;
      if (!companyId && task.slots?.company) {
        const cands = await CRM.searchCompanies(user, task.slots.company);
        companyId = cands?.find((c) => String(c.name || '').trim() === String(task.slots.company).trim())?.id
          || cands?.find((c) => String(c.name || '').includes(String(task.slots.company)))?.id;
      }
      if (!companyId) throw Object.assign(new Error('缺少 companyId'), { code: 'MISSING_COMPANY_ID' });
      const it = await CRM.createInteraction(user, {
        companyId,
        interactionType: '拜访',
        summary: task.slots?.summary || task.slots?.requirement || '走访',
        needStatus: '暂无具体需求',
        occurredAt: task.slots?.date ? new Date(task.slots.date + 'T00:00:00+08:00').toISOString() : undefined,
        sourceType: 'bot',
        externalKey: 'multi:' + r.id,
      });
      result = { ok: true, interactionId: it.id, companyId };
    } else if (r.kind === 'opportunity') {
      const CRM = await import('../crm.js');
      result = await CRM.createOpportunity(user, { ...(payload.opportunity || {}), operationKey: r.operation_key || ('ma:' + r.id) });
    } else {
      throw Object.assign(new Error('UNKNOWN_KIND'), { code: 'UNKNOWN_KIND' });
    }
    if (result && result.ok === false) {
      db().prepare("UPDATE multi_action_items SET status='FAILED',result_json=?,updated_at=? WHERE id=?").run(JSON.stringify(result), nowSql(), r.id);
      return { ok: false, code: result.code || 'EXECUTE_FAILED', result };
    }
    db().prepare("UPDATE multi_action_items SET status='DONE',result_json=?,remote_object_id=?,executed_at=?,updated_at=? WHERE id=? AND status='EXECUTING'").run(JSON.stringify(result || null), result?.opportunity?.id || result?.interactionId || null, nowSql(), nowSql(), r.id);
    const { recordTool } = await import('../agent/trace.js');
    recordTool({ name: 'multiAction.' + r.kind, capabilityId: 'S044.' + r.kind, ok: true, ms: Date.now() - startedAt, resultRef: result?.opportunity?.id || result?.interactionId || null });
    return { ok: true, status: 'DONE', result };
  } catch (e) {
    const uncertain = /timeout|timed out|network|lost|after remote|unknown/i.test(String(e.message || ''));
    const { recordTool } = await import('../agent/trace.js');
    recordTool({ name: 'multiAction.' + r.kind, capabilityId: 'S044.' + r.kind, ok: false, ms: Date.now() - startedAt, errorCode: e.code || 'EXECUTE_FAILED' });
    db().prepare("UPDATE multi_action_items SET status=?,result_json=?,claimed_at=?,updated_at=? WHERE id=?")
      .run(uncertain ? 'EXECUTING' : 'FAILED', JSON.stringify({ message: e.message, code: e.code || 'EXECUTE_FAILED' }), uncertain ? nowSql() : null, nowSql(), r.id);
    return { ok: false, code: uncertain ? 'RESULT_UNKNOWN' : (e.code || 'EXECUTE_FAILED'), message: e.message, uncertain };
  }
}
