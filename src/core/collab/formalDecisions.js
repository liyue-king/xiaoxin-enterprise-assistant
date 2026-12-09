/**
 * 正式会议决定的写入与确认服务。
 *
 * 模型或纪要抽取结果只能创建 PROPOSED 候选。只有会议组织人或全局管理岗位
 * 可确认。确认、替代和作废均使用 revision CAS，
 * 防止并发请求覆盖已生效事实。
 */
import { ensureCollab, nowSql, uid } from './schema.js';

const STATUS = Object.freeze({
  PROPOSED: 'PROPOSED',
  CONFIRMED: 'CONFIRMED',
  SUPERSEDED: 'SUPERSEDED',
  VOIDED: 'VOIDED',
});

function fail(code, message) {
  return { ok: false, code, message };
}

function text(value, maxLength = 4000) {
  return String(value ?? '').trim().slice(0, maxLength);
}

function positiveRevision(value) {
  const revision = Number(value);
  return Number.isInteger(revision) && revision > 0 ? revision : null;
}

function globalUser(user) {
  return Number(user?.level || 0) >= 100
    || ['admin', 'partner'].includes(String(user?.roleCode || user?.role || ''));
}

function accessProject(db, user, projectId) {
  if (globalUser(user)) return true;
  const project = text(projectId, 240);
  if (!project) return false;
  return Boolean(db.prepare(`
    SELECT 1 AS allowed
    FROM project_members
    WHERE project_id=? AND userid=? AND active=1
    LIMIT 1
  `).get(project, text(user?.userid, 200)));
}

function meetingAllowsCandidate(db, user, meeting) {
  if (!meeting) return false;
  if (globalUser(user)) return true;
  if (String(meeting.organizer_userid || '') === String(user?.userid || '')) return true;
  const projects = db.prepare(`
    SELECT DISTINCT project_id
    FROM mtg_action_items
    WHERE meeting_id=? AND project_id IS NOT NULL AND project_id!=''
  `).all(meeting.id);
  return projects.some((row) => accessProject(db, user, row.project_id));
}

function meetingConfirmerIds(meeting) {
  const out = new Set();
  for (const value of [meeting?.organizer_userid, meeting?.recorder_userid]) {
    const userid = text(value, 200);
    if (userid) out.add(userid);
  }
  if (meeting?.confirm_userids_json) {
    try {
      const values = JSON.parse(meeting.confirm_userids_json);
      for (const value of Array.isArray(values) ? values : []) {
        const userid = text(value, 200);
        if (userid) out.add(userid);
      }
    } catch { /* invalid stored JSON does not grant access */ }
  }
  return out;
}

function canConfirmMeeting(db, user, meeting) {
  if (!meeting) return false;
  if (globalUser(user)) return true;
  return meetingConfirmerIds(meeting).has(String(user?.userid || ''));
}

function canVoidMeeting(user, meeting) {
  if (!meeting) return false;
  if (globalUser(user)) return true;
  return String(meeting.organizer_userid || '') === String(user?.userid || '');
}

function canReadDecision(db, user, decision) {
  if (globalUser(user)) return true;
  if (decision.project_id) return accessProject(db, user, decision.project_id);
  const meeting = db.prepare(
    'SELECT organizer_userid,recorder_userid,confirm_userids_json FROM mtg_meetings WHERE id=?',
  ).get(decision.meeting_id);
  return meetingConfirmerIds(meeting).has(String(user?.userid || ''));
}

function jsonOrNull(value) {
  if (value == null) return null;
  return JSON.stringify(value);
}

function parseJson(value, fallback = null) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function decisionView(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    meetingId: row.meeting_id,
    projectId: row.project_id || null,
    companyId: row.company_id || null,
    statement: row.statement,
    sourceQuote: row.source_quote,
    sourceLocator: parseJson(row.source_locator_json, null),
    status: row.status,
    confirmed: row.status === STATUS.CONFIRMED,
    supersedesDecisionId: row.supersedes_decision_id || null,
    effectiveAt: row.effective_at || null,
    confirmedBy: row.confirmed_by || null,
    confirmedAt: row.confirmed_at || null,
    voidedBy: row.voided_by || null,
    voidedAt: row.voided_at || null,
    voidReason: row.void_reason || null,
    createdBy: row.created_by,
    revision: Number(row.revision || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getDecisionRow(db, id) {
  return db.prepare('SELECT * FROM mtg_decisions WHERE id=?').get(text(id, 200));
}

/**
 * 创建待确认决定。sourceQuote 必须来自纪要原文，调用方不能凭模型摘要代替。
 */
export function createDecisionCandidate(user, {
  meetingId,
  statement,
  sourceQuote,
  sourceLocator = null,
  projectId = null,
  companyId = null,
  supersedesDecisionId = null,
  effectiveAt = null,
  tenantId = 'demo',
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '无权限');
  if (text(tenantId, 80) !== 'demo') return fail('TENANT_NOT_SUPPORTED', '当前仅支持内置租户');
  const db = ensureCollab();
  const meeting = db.prepare('SELECT * FROM mtg_meetings WHERE id=?').get(text(meetingId, 200));
  if (!meeting) return fail('NO_MEETING', '纪要不存在');
  if (!meetingAllowsCandidate(db, user, meeting)) {
    return fail('FORBIDDEN', '无权为该纪要创建决定候选');
  }
  const statementText = text(statement, 4000);
  const quoteText = text(sourceQuote, 4000);
  if (!statementText || !quoteText) {
    return fail('MISSING_REQUIRED', '决定正文和纪要原话均不能为空');
  }
  if (!String(meeting.raw_text || '').includes(quoteText)) {
    return fail('SOURCE_QUOTE_NOT_FOUND', '决定原话未出现在该纪要正文中');
  }
  const project = text(projectId, 240) || null;
  if (project && !accessProject(db, user, project)) {
    return fail('FORBIDDEN', '无权关联该项目的决定');
  }
  const company = text(companyId, 240) || null;
  const supersedes = text(supersedesDecisionId, 200) || null;
  if (supersedes) {
    const previous = getDecisionRow(db, supersedes);
    if (!previous || previous.status !== STATUS.CONFIRMED) {
      return fail('SUPERSEDED_DECISION_INVALID', '被替代决定不存在或尚未确认');
    }
    if (!canReadDecision(db, user, previous)) {
      return fail('FORBIDDEN', '无权替代该决定');
    }
    if (
      String(previous.project_id || '') !== String(project || '')
      || String(previous.company_id || '') !== String(company || '')
    ) {
      return fail('SUPERSEDES_SCOPE_MISMATCH', '新旧决定必须属于同一项目与客户范围');
    }
  }
  const id = uid('dec');
  const ts = nowSql();
  db.prepare(`
    INSERT INTO mtg_decisions (
      id,tenant_id,meeting_id,project_id,company_id,statement,source_quote,
      source_locator_json,status,supersedes_decision_id,effective_at,
      created_by,revision,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    id,
    'demo',
    text(meetingId, 200),
    project,
    company,
    statementText,
    quoteText,
    jsonOrNull(sourceLocator),
    STATUS.PROPOSED,
    supersedes,
    effectiveAt ? text(effectiveAt, 80) : null,
    text(user.userid, 200),
    1,
    ts,
    ts,
  );
  return {
    ok: true,
    created: true,
    decision: decisionView(getDecisionRow(db, id)),
  };
}

/**
 * 确认候选。替代关系在同一事务中关闭旧决定。
 */
export function confirmDecision(user, {
  decisionId,
  expectedRevision,
  effectiveAt = null,
  confirmedAt = nowSql(),
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '无权限');
  const revision = positiveRevision(expectedRevision);
  if (!revision) return fail('STALE_DECISION_VERSION', '必须提供当前决定版本');
  const db = ensureCollab();
  const row = getDecisionRow(db, decisionId);
  if (!row) return fail('NOT_FOUND', '决定不存在');
  const meeting = db.prepare('SELECT * FROM mtg_meetings WHERE id=?').get(row.meeting_id);
  if (!canConfirmMeeting(db, user, meeting)) {
    return fail('FORBIDDEN', '只有会议主持人、记录人、指定确认人或管理员可确认决定');
  }
  if (row.project_id && !accessProject(db, user, row.project_id)) {
    return fail('FORBIDDEN', '无权确认该项目决定');
  }
  if (row.status !== STATUS.PROPOSED) {
    return fail('INVALID_STATUS', `当前状态 ${row.status} 不能确认`);
  }
  const ts = nowSql();
  db.exec('BEGIN IMMEDIATE');
  try {
    const changed = db.prepare(`
      UPDATE mtg_decisions
      SET status='CONFIRMED', confirmed_by=?, confirmed_at=?, effective_at=?,
          revision=revision+1, updated_at=?
      WHERE id=? AND status='PROPOSED' AND revision=?
    `).run(
      text(user.userid, 200),
      text(confirmedAt, 80),
      effectiveAt ? text(effectiveAt, 80) : (row.effective_at || text(confirmedAt, 80)),
      ts,
      row.id,
      revision,
    );
    if (Number(changed.changes) !== 1) {
      db.exec('ROLLBACK');
      return fail('STALE_DECISION_VERSION', '决定已被他人更新，请刷新后重试');
    }
    if (row.supersedes_decision_id) {
      const old = db.prepare(`
        UPDATE mtg_decisions
        SET status='SUPERSEDED', revision=revision+1, updated_at=?
        WHERE id=? AND status='CONFIRMED'
      `).run(ts, row.supersedes_decision_id);
      if (Number(old.changes) !== 1) throw new Error('被替代决定状态已变化');
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return fail('DECISION_CONFIRM_FAILED', String(error?.message || error));
  }
  return { ok: true, decision: decisionView(getDecisionRow(db, row.id)) };
}

export function voidDecision(user, {
  decisionId,
  expectedRevision,
  reason,
  voidedAt = nowSql(),
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '无权限');
  const revision = positiveRevision(expectedRevision);
  const why = text(reason, 1000);
  if (!revision) return fail('STALE_DECISION_VERSION', '必须提供当前决定版本');
  if (!why) return fail('MISSING_REQUIRED', '作废原因不能为空');
  const db = ensureCollab();
  const row = getDecisionRow(db, decisionId);
  if (!row) return fail('NOT_FOUND', '决定不存在');
  const meeting = db.prepare('SELECT * FROM mtg_meetings WHERE id=?').get(row.meeting_id);
  if (!canVoidMeeting(user, meeting)) {
    return fail('FORBIDDEN', '只有会议主持人或管理员可作废决定');
  }
  if (row.project_id && !accessProject(db, user, row.project_id)) {
    return fail('FORBIDDEN', '无权作废该项目决定');
  }
  const changed = db.prepare(`
    UPDATE mtg_decisions
    SET status='VOIDED', voided_by=?, voided_at=?, void_reason=?,
        revision=revision+1, updated_at=?
    WHERE id=? AND status='CONFIRMED' AND revision=?
  `).run(
    text(user.userid, 200),
    text(voidedAt, 80),
    why,
    nowSql(),
    row.id,
    revision,
  );
  if (Number(changed.changes) !== 1) {
    return fail('STALE_DECISION_VERSION', '决定状态或版本已变化，请刷新后重试');
  }
  return { ok: true, decision: decisionView(getDecisionRow(db, row.id)) };
}

export function getDecision(user, decisionId) {
  if (!user?.userid) return fail('FORBIDDEN', '无权限');
  const db = ensureCollab();
  const row = getDecisionRow(db, decisionId);
  if (!row) return fail('NOT_FOUND', '决定不存在');
  if (!canReadDecision(db, user, row)) return fail('FORBIDDEN', '无权查看该决定');
  return { ok: true, decision: decisionView(row) };
}

export function listConfirmedDecisionsForMeeting(user, {
  meetingId,
  limit = 20,
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '无权限');
  const db = ensureCollab();
  const meeting = db.prepare('SELECT * FROM mtg_meetings WHERE id=?').get(text(meetingId, 200));
  if (!meeting || !meetingAllowsCandidate(db, user, meeting)) {
    return fail('FORBIDDEN', '无权查看该纪要决定');
  }
  const cap = Math.min(50, Math.max(1, Number(limit) || 20));
  const rows = db.prepare(`
    SELECT *
    FROM mtg_decisions
    WHERE meeting_id=? AND status='CONFIRMED'
    ORDER BY COALESCE(effective_at,confirmed_at) DESC
    LIMIT ?
  `).all(meeting.id, cap);
  return {
    ok: true,
    decisions: rows.filter((row) => canReadDecision(db, user, row)).map((row) => {
      const decision = decisionView(row);
      decision.actionItems = db.prepare(`
        SELECT a.*
        FROM mtg_decision_action_items link
        JOIN mtg_action_items a ON a.id=link.action_item_id
        WHERE link.decision_id=?
        ORDER BY a.created_at,a.id
      `).all(row.id);
      return decision;
    }),
  };
}

export function linkDecisionActionItems(user, {
  decisionId,
  actionItemIds = [],
  expectedRevision,
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '无权限');
  const revision = positiveRevision(expectedRevision);
  if (!revision) return fail('STALE_DECISION_VERSION', '必须提供当前决定版本');
  const db = ensureCollab();
  const row = getDecisionRow(db, decisionId);
  if (!row) return fail('NOT_FOUND', '决定不存在');
  const meeting = db.prepare('SELECT * FROM mtg_meetings WHERE id=?').get(row.meeting_id);
  if (!canConfirmMeeting(db, user, meeting)) return fail('FORBIDDEN', '无权限关联行动项');
  if (!canReadDecision(db, user, row)) return fail('FORBIDDEN', '无权查看该决定');
  const ids = [...new Set(
    (Array.isArray(actionItemIds) ? actionItemIds : [])
      .map((id) => text(id, 200))
      .filter(Boolean),
  )];
  if (!ids.length) return fail('MISSING_REQUIRED', '至少提供一个行动项');
  const items = db.prepare(`
    SELECT * FROM mtg_action_items
    WHERE meeting_id=? AND id IN (${ids.map(() => '?').join(',')})
  `).all(row.meeting_id, ...ids);
  if (items.length !== ids.length) {
    return fail('ACTION_ITEM_SCOPE_MISMATCH', '行动项必须属于同一会议');
  }
  if (row.project_id && items.some((item) => String(item.project_id || '') !== row.project_id)) {
    return fail('ACTION_ITEM_SCOPE_MISMATCH', '行动项项目必须与决定项目一致');
  }
  const ts = nowSql();
  db.exec('BEGIN IMMEDIATE');
  try {
    const changed = db.prepare(`
      UPDATE mtg_decisions
      SET revision=revision+1, updated_at=?
      WHERE id=? AND revision=?
    `).run(ts, row.id, revision);
    if (Number(changed.changes) !== 1) throw new Error('决定版本已变化');
    const insert = db.prepare(`
      INSERT OR IGNORE INTO mtg_decision_action_items
        (decision_id,action_item_id,created_at)
      VALUES (?,?,?)
    `);
    for (const id of ids) insert.run(row.id, id, ts);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return fail('STALE_DECISION_VERSION', String(error?.message || error));
  }
  return { ok: true, decision: decisionView(getDecisionRow(db, row.id)) };
}

export function __decisionStatus() {
  return STATUS;
}

