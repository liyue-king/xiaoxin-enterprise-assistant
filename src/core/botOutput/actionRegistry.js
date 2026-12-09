/**
 * 动作注册表（任务书 §4、§5；《机器人可点击交互定稿》§六.3/§六.7）。
 *
 * 只允许预定义白名单动作；按钮 key 只引用「服务器持久动作记录」的随机 opaque token，
 * 不含敏感业务字段/授权凭据。
 *
 * 持久化实现：
 *   · actionToken(action, ref) 生成随机 opaque token（crypto.randomUUID），并把业务引用
 *     （action/objectType/objectId/draftId/expectedRevision/requestId/owner/chatid）
 *     写入协作库 card_actions（status=PENDING，expires_at=now+24h），返回 token 字符串。
 *   · resolveAction(token) 查 card_actions → 校验白名单、status=PENDING、未过期 →
 *     返回记录字段；非法/不存在/过期/已处理 → {ok:false, code}。
 *   · 兼容旧卡片：decodeLegacyToken(token) 解析旧 base64url(JSON) token；resolveAction 对
 *     无表记录的 token 退回解析旧 token（仍校验白名单），用于历史卡。
 *   · markActionHandled(token, {status,result,by}) 落处理结果；__resetCardActionsForTest() 清表。
 */
import crypto from 'node:crypto';
import { getDb as _syncGetDb } from '../conv/db.js';

/** 预定义动作白名单。 */
export const ACTIONS = Object.freeze({
  CONFIRM_DRAFT: 'confirm_draft',
  // 「新增商机」草稿三段卡动作（§三）
  FILL_DRAFT: 'fill_draft',     // 补全信息（缺负责人时主动作）
  EDIT_DRAFT: 'edit_draft',     // 查看/修改信息
  CANCEL_DRAFT: 'cancel_draft', // 取消草稿
  VIEW_DETAIL: 'view_detail',
  OPEN_TASK: 'open_task',
  RECEIVE_HANDOFF: 'receive_handoff',
  REJECT_HANDOFF: 'reject_handoff',
  APPROVE_HANDOFF: 'approve_handoff',
  OPEN_OPPORTUNITY: 'open_opportunity',
  OPEN_PROJECT: 'open_project',
  OPEN_FILE: 'open_file',
  RESEND_FILE: 'resend_file', // C17 导出结果卡：重新发送（复用同一 artifact 重发原生文件）
  IMPORT_CONFIRM: 'import_confirm',
  CONFIRM_IMPORT: 'confirm_import',   // C16 文件导入确认卡：确认导入（带 batchId）
  DOWNLOAD_ERRORS: 'download_errors', // C16 文件导入确认卡：查看/下载错误清单（带 batchId）
  APPROVE_TASK: 'approve_task',
  REJECT_TASK: 'reject_task',
  CANCEL: 'cancel',
  AGENT_CONFIRM: 'agent_confirm',
});

const ACTION_SET = new Set(Object.values(ACTIONS));

/** 动作的中文按钮文案（渲染用；缺省回退动作名）。 */
export const ACTION_LABELS = Object.freeze({
  [ACTIONS.CONFIRM_DRAFT]: '确认',
  [ACTIONS.FILL_DRAFT]: '补全信息',
  [ACTIONS.EDIT_DRAFT]: '查看/修改信息',
  [ACTIONS.CANCEL_DRAFT]: '取消',
  [ACTIONS.VIEW_DETAIL]: '查看详情',
  [ACTIONS.OPEN_TASK]: '打开任务',
  [ACTIONS.RECEIVE_HANDOFF]: '接收交接',
  [ACTIONS.REJECT_HANDOFF]: '退回交接',
  [ACTIONS.APPROVE_HANDOFF]: '批准交接',
  [ACTIONS.OPEN_OPPORTUNITY]: '查看商机',
  [ACTIONS.OPEN_PROJECT]: '查看项目',
  [ACTIONS.OPEN_FILE]: '查看文件',
  [ACTIONS.RESEND_FILE]: '重新发送',
  [ACTIONS.IMPORT_CONFIRM]: '确认导入',
  [ACTIONS.CONFIRM_IMPORT]: '确认导入',
  [ACTIONS.DOWNLOAD_ERRORS]: '查看错误清单',
  [ACTIONS.APPROVE_TASK]: '同意',
  [ACTIONS.REJECT_TASK]: '退回',
  [ACTIONS.CANCEL]: '取消',
  [ACTIONS.AGENT_CONFIRM]: '确认执行',
});

/** 动作记录有效期：24 小时。 */
export const CARD_ACTION_TTL_MS = 24 * 60 * 60 * 1000;

/** 默认领取租约（毫秒）：超过此窗口未回写结果 → 视为进程中断，lease 过期可重新领取。 */
export const DEFAULT_LEASE_MS = 30000;

/**
 * 写性动作集合（F09）：需要「一次办理」原子领取的动作。
 * 导航/编辑类（edit_draft / open_* / view_detail / fill_draft / download_errors）不锁死，可重复打开。
 */
export const WRITE_ACTIONS = Object.freeze(new Set([
  ACTIONS.CONFIRM_DRAFT,
  ACTIONS.CANCEL_DRAFT,
  ACTIONS.RECEIVE_HANDOFF,
  ACTIONS.REJECT_HANDOFF,
  ACTIONS.APPROVE_HANDOFF,
  ACTIONS.RESEND_FILE,
  ACTIONS.IMPORT_CONFIRM,
  ACTIONS.CONFIRM_IMPORT,
  ACTIONS.APPROVE_TASK,
  ACTIONS.REJECT_TASK,
  ACTIONS.CANCEL,
  ACTIONS.AGENT_CONFIRM,
]));

/** 动作是否为「写性」（需要 claim 一次办理）。 */
export function isWriteAction(action) {
  return WRITE_ACTIONS.has(String(action || ''));
}

// ------------------------------------------------------------------
// 持久层：card_actions（复用协作库 conv.db）
// 惰性 import 避免循环依赖（collab/schema 也依赖 conv/db）。
// ------------------------------------------------------------------
async function actionsDb() {
  const { ensureCollab } = await import('../collab/schema.js');
  return ensureCollab();
}

/** 生成随机 opaque token（不含任何明文业务字段）。 */
function newOpaqueToken() {
  try {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID().replace(/-/g, '');
  } catch { /* 回退 */ }
  return crypto.randomBytes(16).toString('hex');
}

/**
 * actionToken：生成随机 opaque token 并写入 card_actions（PENDING）。
 * @param {string} action 白名单动作
 * @param {object} [ref] { objectType, objectId, draftId, expectedRevision, requestId, ownerUserid/owner, chatid }
 * @returns {Promise<string>} token
 * @throws {Error} 动作不在白名单
 */
export async function actionToken(action, ref = {}) {
  const act = String(action || '');
  if (!ACTION_SET.has(act)) {
    throw new Error(`非法动作：${act}`);
  }
  const db = await actionsDb();
  const now = Date.now();
  const ts = new Date(now).toISOString();
  const expiresAt = new Date(now + CARD_ACTION_TTL_MS).toISOString();
  const owner = ref.ownerUserid != null ? String(ref.ownerUserid)
    : (ref.owner != null ? String(ref.owner) : null);
  let token = newOpaqueToken();
  // 极端碰撞时重试
  for (let i = 0; i < 5; i += 1) {
    const dup = db.prepare('SELECT 1 FROM card_actions WHERE token=?').get(token);
    if (!dup) break;
    token = newOpaqueToken();
  }
  db.prepare(
    `INSERT INTO card_actions
       (token, action, object_type, object_id, draft_id, expected_revision, request_id,
        owner_userid, chatid, status, result_json, handled_by, expires_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?, 'PENDING', NULL, NULL, ?, ?, ?)`,
  ).run(
    token, act,
    ref.objectType != null ? String(ref.objectType) : null,
    ref.objectId != null ? String(ref.objectId) : null,
    ref.draftId != null ? String(ref.draftId) : null,
    ref.expectedRevision != null ? Number(ref.expectedRevision) : null,
    ref.requestId != null ? String(ref.requestId) : null,
    owner,
    ref.chatid != null ? String(ref.chatid) : null,
    expiresAt, ts, ts,
  );
  return token;
}

/**
 * decodeLegacyToken：解析旧 base64url(JSON) token（无表记录的兼容路径）。
 * @returns {{ok:true, action, objectType, objectId, draftId, expectedRevision, requestId} | {ok:false, code}}
 */
export function decodeLegacyToken(token) {
  if (!token || typeof token !== 'string') return { ok: false, code: 'EMPTY_TOKEN' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'MALFORMED_TOKEN' };
  }
  if (!payload || typeof payload !== 'object' || !payload.a) {
    return { ok: false, code: 'MALFORMED_TOKEN' };
  }
  if (!ACTION_SET.has(payload.a)) {
    return { ok: false, code: 'UNKNOWN_ACTION' };
  }
  return {
    ok: true,
    action: payload.a,
    objectType: payload.t ?? null,
    objectId: payload.o ?? null,
    draftId: payload.d ?? null,
    expectedRevision: payload.r ?? null,
    requestId: payload.q ?? null,
  };
}

function rowToAction(row) {
  return {
    ok: true,
    action: row.action,
    objectType: row.object_type ?? null,
    objectId: row.object_id ?? null,
    draftId: row.draft_id ?? null,
    expectedRevision: row.expected_revision == null ? null : Number(row.expected_revision),
    requestId: row.request_id ?? null,
    ownerUserid: row.owner_userid ?? null,
    chatid: row.chatid ?? null,
    status: row.status,
    token: row.token,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at ?? null,
    executable: true,
  };
}

/**
 * resolveAction：查 card_actions → 校验白名单/状态/过期 → 返回动作记录；旧 token 兼容解析。
 * @param {string} token
 * @returns {Promise<object>} {ok:true, action, objectType, objectId, draftId, expectedRevision,
 *          requestId, ownerUserid, chatid, status, ...} | {ok:false, code, message}
 */
export async function resolveAction(token) {
  if (!token || typeof token !== 'string') {
    return { ok: false, code: 'INVALID_TOKEN', message: '缺少动作 token' };
  }
  const db = await actionsDb();
  const row = db.prepare('SELECT * FROM card_actions WHERE token=?').get(token);
  if (row) {
    if (!ACTION_SET.has(row.action)) {
      return { ok: false, code: 'INVALID_TOKEN', message: `动作不在白名单：${row.action}` };
    }
    if (row.status === 'HANDLED') {
      let result = null;
      try { result = row.result_json ? JSON.parse(row.result_json) : null; } catch { result = null; }
      // F03：保留 owner 元数据，供 dispatcher 在任何结果披露前做归属鉴权
      return {
        ok: false, code: 'ALREADY_HANDLED', status: 'HANDLED', result,
        action: row.action, ownerUserid: row.owner_userid ?? null, chatid: row.chatid ?? null,
        objectType: row.object_type ?? null, objectId: row.object_id ?? null,
        draftId: row.draft_id ?? null, requestId: row.request_id ?? null,
        message: '该操作已处理过',
      };
    }
    if (row.status === 'EXPIRED') {
      return {
        ok: false, code: 'EXPIRED', status: 'EXPIRED',
        action: row.action, ownerUserid: row.owner_userid ?? null, chatid: row.chatid ?? null,
        objectType: row.object_type ?? null, objectId: row.object_id ?? null,
        draftId: row.draft_id ?? null, requestId: row.request_id ?? null,
        message: '该操作已过期',
      };
    }
    // PENDING / FAILED 仍可（FAILED 允许重试，幂等以业务服务层为准）
    const exp = row.expires_at ? Date.parse(row.expires_at) : NaN;
    if (Number.isFinite(exp) && exp <= Date.now()) {
      try { db.prepare("UPDATE card_actions SET status='EXPIRED', updated_at=? WHERE token=?").run(new Date().toISOString(), token); } catch { /* ignore */ }
      return { ok: false, code: 'EXPIRED', status: 'EXPIRED', message: '该操作已过期' };
    }
    return rowToAction(row);
  }
  // 无表记录：旧 base64 token 仅兼容「解析/分类」，F10：不得作为执行凭证（executable:false）。
  const legacy = decodeLegacyToken(token);
  if (!legacy.ok) {
    return { ok: false, code: 'INVALID_TOKEN', message: '动作 token 无效' };
  }
  return {
    ok: true,
    action: legacy.action,
    objectType: legacy.objectType,
    objectId: legacy.objectId,
    draftId: legacy.draftId,
    expectedRevision: legacy.expectedRevision,
    requestId: legacy.requestId,
    ownerUserid: null,
    chatid: null,
    status: 'PENDING',
    legacy: true,
    executable: false, // 关键：旧构造 token 不作为执行凭证（仅提示「请重新发起操作」）
  };
}

/**
 * markActionHandled：落处理结果（status/result/handled_by）。
 * @param {string} token
 * @param {{status?:'HANDLED'|'FAILED'|'EXPIRED', result?:object, by?:string}} [info]
 */
export async function markActionHandled(token, info = {}) {
  if (!token) return false;
  const status = ['HANDLED', 'FAILED', 'EXPIRED'].includes(info.status) ? info.status : 'HANDLED';
  const db = await actionsDb();
  const row = db.prepare('SELECT 1 FROM card_actions WHERE token=?').get(token);
  if (!row) return false;
  let resultJson = null;
  if (info.result != null) {
    try { resultJson = JSON.stringify(info.result); } catch { resultJson = null; }
  }
  const ts = new Date().toISOString();
  // 回写终态时清空 lease（不再持有租约，避免后续误判 RUNNING）
  db.prepare(
    'UPDATE card_actions SET status=?, result_json=?, handled_by=?, lease_owner=NULL, lease_until=NULL, updated_at=? WHERE token=?',
  ).run(status, resultJson, info.by != null ? String(info.by) : null, ts, token);
  return true;
}

/**
 * claimAction：原子领取（CAS）一次办理（F09）。
 *
 * 事务内 `UPDATE card_actions SET status='RUNNING',handled_by=?,lease_until=?,updated_at=?
 *   WHERE token=? AND status='PENDING'`，仅当 changes===1 才视为领取成功。
 * 并发/跨进程：另一个 resolve 会拿到 status=RUNNING（lease 未过）→ IN_PROGRESS，不会重复执行。
 *
 * 状态分支：
 *   · PENDING（或 lease 已过期的 RUNNING/FAILED 可恢复）→ CAS 成功 → {ok:true, claimed:true, ...记录}
 *   · RUNNING 且 lease 未过 → {ok:false, code:'IN_PROGRESS'}
 *   · HANDLED → {ok:false, code:'ALREADY_HANDLED', result}
 *   · EXPIRED → {ok:false, code:'EXPIRED'}
 *   · 不存在/非法 → {ok:false, code:'INVALID_TOKEN'|'NOT_CLAIMABLE'}
 *
 * @param {string} token
 * @param {string} actor 领取者（handled_by/lease_owner）
 * @param {{leaseMs?:number, businessKey?:string}} [opts]
 */
export async function claimAction(token, actor, opts = {}) {
  if (!token || typeof token !== 'string') {
    return { ok: false, code: 'INVALID_TOKEN', message: '缺少动作 token' };
  }
  const leaseMs = Number.isFinite(Number(opts.leaseMs)) && Number(opts.leaseMs) > 0
    ? Number(opts.leaseMs) : DEFAULT_LEASE_MS;
  const db = await actionsDb();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const leaseUntil = new Date(now + leaseMs).toISOString();
  const owner = actor != null ? String(actor) : null;

  let claimSucceeded = false;
  let lastRow = null;
  // 事务 CAS：只把 PENDING 抢占为 RUNNING；失败则回查判定状态（含过期恢复）
  try {
    db.exec('BEGIN IMMEDIATE');
    const upd = db.prepare(
      `UPDATE card_actions
         SET status='RUNNING', handled_by=?, lease_owner=?, lease_until=?, updated_at=?
       WHERE token=? AND status='PENDING'`,
    ).run(owner, owner, leaseUntil, nowIso, token);
    if (upd.changes === 1) {
      claimSucceeded = true;
    } else {
      // 回查当前状态：RUNNING 且 lease 已过期 → 恢复重领（进程中断场景）；FAILED → 允许重试
      lastRow = db.prepare('SELECT * FROM card_actions WHERE token=?').get(token);
      const st = lastRow ? lastRow.status : null;
      let canRecover = false;
      if (st === 'RUNNING') {
        const lu = lastRow.lease_until ? Date.parse(lastRow.lease_until) : NaN;
        canRecover = !Number.isFinite(lu) || lu <= now; // lease 缺失或已过期 → 允许恢复重领
      } else if (st === 'FAILED') {
        canRecover = true; // 失败允许重试（幂等以业务层为准）
      }
      if (canRecover) {
        const recover = db.prepare(
          `UPDATE card_actions
             SET status='RUNNING', handled_by=?, lease_owner=?, lease_until=?, updated_at=?
           WHERE token=? AND status=?`,
        ).run(owner, owner, leaseUntil, nowIso, token, st);
        if (recover.changes === 1) claimSucceeded = true;
        lastRow = db.prepare('SELECT * FROM card_actions WHERE token=?').get(token);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    return { ok: false, code: 'CLAIM_ERROR', message: String(err?.message || err).slice(0, 120) };
  }

  if (claimSucceeded) {
    const row = db.prepare('SELECT * FROM card_actions WHERE token=?').get(token);
    return { ok: true, claimed: true, ...rowToAction(row), leaseUntil, leaseOwner: owner };
  }

  // 未领到：判定拒绝原因
  const row = lastRow || db.prepare('SELECT * FROM card_actions WHERE token=?').get(token);
  if (!row) return { ok: false, code: 'INVALID_TOKEN', message: '动作 token 无效' };
  if (!ACTION_SET.has(row.action)) return { ok: false, code: 'INVALID_TOKEN', message: `动作不在白名单：${row.action}` };
  if (row.status === 'HANDLED') {
    let result = null;
    try { result = row.result_json ? JSON.parse(row.result_json) : null; } catch { result = null; }
    return {
      ok: false, code: 'ALREADY_HANDLED', status: 'HANDLED', result,
      action: row.action, ownerUserid: row.owner_userid ?? null, chatid: row.chatid ?? null,
      objectType: row.object_type ?? null, objectId: row.object_id ?? null, message: '该操作已处理过',
    };
  }
  if (row.status === 'EXPIRED') {
    return {
      ok: false, code: 'EXPIRED', status: 'EXPIRED', action: row.action,
      ownerUserid: row.owner_userid ?? null, chatid: row.chatid ?? null, message: '该操作已过期',
    };
  }
  if (row.status === 'RUNNING') {
    return {
      ok: false, code: 'IN_PROGRESS', status: 'RUNNING', action: row.action,
      leaseOwner: row.lease_owner ?? null, leaseUntil: row.lease_until ?? null, message: '处理中，请稍候',
    };
  }
  return { ok: false, code: 'NOT_CLAIMABLE', status: row.status, action: row.action, message: '该操作当前不可领取' };
}

/**
 * releaseAction：领取后执行失败/放弃时释还租约（F09）。
 * @param {string} token
 * @param {{requeue?:boolean, status?:'PENDING'|'FAILED', result?:object, by?:string}} [opts]
 *   requeue=true（默认）→ 置回 PENDING（可重试）；requeue=false → 置 FAILED 终态。
 */
export async function releaseAction(token, opts = {}) {
  if (!token || typeof token !== 'string') return false;
  const db = await actionsDb();
  const row = db.prepare('SELECT status FROM card_actions WHERE token=?').get(token);
  if (!row) return false;
  const requeue = opts.requeue !== false; // 默认重排
  const status = requeue ? 'PENDING' : (['FAILED', 'EXPIRED'].includes(opts.status) ? opts.status : 'FAILED');
  let resultJson = undefined;
  if (opts.result != null) {
    try { resultJson = JSON.stringify(opts.result); } catch { resultJson = null; }
  }
  const ts = new Date().toISOString();
  if (resultJson !== undefined) {
    db.prepare(
      'UPDATE card_actions SET status=?, result_json=?, handled_by=?, lease_owner=NULL, lease_until=NULL, updated_at=? WHERE token=?',
    ).run(status, resultJson, opts.by != null ? String(opts.by) : null, ts, token);
  } else {
    db.prepare(
      'UPDATE card_actions SET status=?, lease_owner=NULL, lease_until=NULL, updated_at=? WHERE token=?',
    ).run(status, ts, token);
  }
  return true;
}

/**
 * peekActionForTestSync：同步读取 card_actions（仅在 ensureCollab 已执行后可用），
 * 供 dispatcher 版本校验同步取 expectedRevision 等字段。
 * @returns {object|null} 记录（含 expectedRevision/status/ownerUserid）或 null
 */
export function peekCardActionSync(token) {
  try {
    const db = _syncGetDb();
    const row = db.prepare('SELECT * FROM card_actions WHERE token=?').get(String(token));
    return row ? rowToAction(row) : null;
  } catch {
    return null;
  }
}

/** 动作是否在白名单内。 */
export function isKnownAction(action) {
  return ACTION_SET.has(String(action || ''));
}

/**
 * 便捷：构造一个渲染用 action 对象（type + 中文 label + token）。
 * 注意：actionToken 现已 async（落库），makeAction 同步返回的 token 是 Promise，
 * 供旧调用方「读取 .token 断言」时被 await；渲染层（renderer/toWecom）会 await。
 * 为保持既有同步调用点无需改动，这里仍返回 token 为 Promise，调用方需 await。
 */
export function makeAction(action, ref = {}) {
  const act = String(action || '');
  return {
    type: act,
    label: ACTION_LABELS[act] || act,
    token: actionToken(act, ref),
  };
}

/** 便捷同步版：构造渲染用 action 对象，token 为 Promise（与 makeAction 一致）。 */
export function makeActionAsync(action, ref = {}) {
  return makeAction(action, ref);
}

/** 测试用：清空持久动作记录表。 */
export async function __resetCardActionsForTest() {
  const db = await actionsDb();
  try { db.exec('DELETE FROM card_actions;'); } catch { /* ignore */ }
}
