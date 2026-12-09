/**
 * Xiaoxin · 话题与工作状态（V3 §5.1/§5.5/§14）
 *
 * 频道 = 企业+机器人+用户（私聊）或 +群（群聊）。一个频道可有多个话题，
 * 每个用户有当前话题与最近话题栈。工作状态(L2)按 topic 持久化，带 revision 乐观锁。
 */
import { getDb, nowSql } from './db.js';

const INACTIVE_MS = 30 * 60 * 1000; // 30 分钟非活跃（§5.3 建议）

let seq = 0;
function genId(prefix) {
  seq = (seq + 1) % 100000;
  return `${prefix}-${Date.now()}-${seq}`;
}

export function channelIdOf({ userid, chattype = 'single', chatid = '' }) {
  // 私聊：企业+机器人+用户；群聊：企业+机器人+群
  return chattype === 'single' ? `demo:bot:dm:${userid}` : `demo:bot:group:${chatid || userid}`;
}

/** 取该用户在该频道的「活动话题」；无则新建 */
export function getOrCreateActiveTopic({ userid, chattype, chatid, title }) {
  const db = getDb();
  const ch = channelIdOf({ userid, chattype, chatid });
  const row = db
    .prepare(
      `SELECT * FROM topics WHERE channel_id = ? AND status = 'active' ORDER BY last_active_at DESC LIMIT 1`,
    )
    .get(ch);
  if (row) return row;
  return createTopic({ channelId: ch, ownerUserId: userid, title });
}

export function createTopic({ channelId, ownerUserId, title }) {
  const db = getDb();
  const ts = nowSql();
  const id = genId('topic');
  db.prepare(
    `INSERT INTO topics (id, channel_id, owner_user_id, title, status, revision, created_at, updated_at, last_active_at)
     VALUES (?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
  ).run(id, channelId, ownerUserId || null, title || '新话题', ts, ts, ts);
  return db.prepare(`SELECT * FROM topics WHERE id = ?`).get(id);
}

export function touchTopic(topicId, { projectRef, title } = {}) {
  const db = getDb();
  const ts = nowSql();
  if (projectRef !== undefined && title !== undefined) {
    db.prepare(`UPDATE topics SET project_ref=?, title=?, last_active_at=?, updated_at=? WHERE id=?`).run(projectRef, title, ts, ts, topicId);
  } else if (projectRef !== undefined) {
    db.prepare(`UPDATE topics SET project_ref=?, last_active_at=?, updated_at=? WHERE id=?`).run(projectRef, ts, ts, topicId);
  } else {
    db.prepare(`UPDATE topics SET last_active_at=? WHERE id=?`).run(ts, topicId);
  }
}

/** 活跃话题是否过期（用于「跨天」判断，仅提示，不删除）*/
export function isStale(topic) {
  return Boolean(topic?.last_active_at) && Date.now() - new Date(topic.last_active_at).getTime() > INACTIVE_MS;
}

/** 最近话题栈（本人频道内，按 last_active 倒序） */
export function recentTopics(channelId, limit = 5) {
  const db = getDb();
  return db
    .prepare(`SELECT * FROM topics WHERE channel_id = ? ORDER BY last_active_at DESC LIMIT ?`)
    .all(channelId, limit);
}

/** 切换到指定话题 */
export function switchTopic(topicId) {
  const db = getDb();
  const t = db.prepare(`SELECT * FROM topics WHERE id = ?`).get(topicId);
  if (!t) return null;
  touchTopic(topicId, {});
  return db.prepare(`SELECT * FROM topics WHERE id = ?`).get(topicId);
}

// ============================================================
// 工作状态 L2（topic_state）：槽位、草稿、待确认、候选实体、话题栈
// ============================================================
const DEFAULT_STATE = {
  draft: null,          // { fields:{customer,businessType,workshop,requirement,source,deliveryDate}, owners:{business,technical,commerce,finance}, missing:[] }
  pendingAction: null,  // { confirmationId, actionType, summary }
  activeEntities: [],   // 最近列表快照（项目/商机/任务…），供"第二个/那个"解析
  projectRef: null,
  lastAssistant: null,
};

export function getState(topicId) {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM topic_state WHERE topic_id = ?`).get(topicId);
  if (!row) {
    return { ...DEFAULT_STATE, revision: 0 };
  }
  let st = {};
  try {
    st = JSON.parse(row.state_json || '{}');
  } catch {
    st = {};
  }
  return { ...DEFAULT_STATE, ...st, revision: row.revision };
}

export function saveState(topicId, patch, expectedRevision) {
  const db = getDb();
  const cur = getState(topicId);
  if (expectedRevision != null && cur.revision !== expectedRevision) {
    return { ok: false, code: 'STALE', current: cur };
  }
  const next = { ...cur, ...patch };
  delete next.revision;
  const ts = nowSql();
  const exists = db.prepare(`SELECT 1 FROM topic_state WHERE topic_id = ?`).get(topicId);
  if (exists) {
    const r = db.prepare(`UPDATE topic_state SET state_json=?, revision=revision+1, updated_at=? WHERE topic_id=? AND revision=?`).run(
      JSON.stringify(next),
      ts,
      topicId,
      cur.revision,
    );
    if (!r.changes) return { ok: false, code: 'STALE', current: getState(topicId) };
  } else {
    db.prepare(`INSERT INTO topic_state (topic_id, state_json, revision, updated_at) VALUES (?, ?, 1, ?)`).run(
      topicId,
      JSON.stringify(next),
      ts,
    );
  }
  return { ok: true, state: getState(topicId) };
}

export function genConfirmationId() {
  return genId('cfm');
}
