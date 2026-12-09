/**
 * Xiaoxin · 长期记忆 L4（用户可管理偏好，V3 §5.5/§13.3/§14 memory_items）
 *
 * 只保存「用户明确要求记住的工作偏好/已确认个人约定」；本人可查看、纠正、停止使用；
 * 不得升级为公司规则；不保存身份证/密钥/健康等敏感信息（命中直接拒绝记录）。
 *
 * 存于 SQLite（conv.db）memory_items 表，按 owner_user_id 隔离。
 */
import { getDb, nowSql } from './db.js';
import { getPolicyVersion } from '../authz.js';

const SENSITIVE = /身份证|银行卡|密码|密钥|token|健康|病历/i;

let seq = 0;
function id() {
  seq = (seq + 1) % 100000;
  return `mem-${Date.now()}-${seq}`;
}

function ensureTable() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_items (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'preference',
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      policy_version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mem_owner ON memory_items(owner_user_id, status);
  `);
  // 兼容旧表：补 policy_version 列
  try {
    db.exec(`ALTER TABLE memory_items ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 0`);
  } catch {
    /* 已存在 */
  }
  return db;
}

/**
 * 记住一条偏好（本人）。
 */
export function remember(userid, text) {
  const db = ensureTable();
  const t = String(text || '').trim();
  if (t.length < 2) return { ok: false, message: '要记住的偏好太短。' };
  if (SENSITIVE.test(t)) return { ok: false, message: '⛔ 这类敏感信息（身份证/密码/密钥/健康等）不保存为偏好。' };
  const ts = nowSql();
  const rec = { id: id(), owner: userid, content: t, at: ts };
  db.prepare(
    `INSERT INTO memory_items (id, owner_user_id, type, content, status, policy_version, created_at, updated_at)
     VALUES (?, ?, 'preference', ?, 'active', ?, ?, ?)`,
  ).run(rec.id, userid, t, getPolicyVersion(), ts, ts);
  return { ok: true, message: `📌 记住了：${t}（可随时说「忘掉 ${t.slice(0, 6)}」停止使用）`, item: rec };
}

/** 本人所有活跃偏好（仅当前权限版本可见，M12：撤权/换版本后旧条目不再提供） */
export function list(userid) {
  const db = ensureTable();
  return db
    .prepare(`SELECT * FROM memory_items WHERE owner_user_id=? AND status='active' AND policy_version=? ORDER BY updated_at DESC`)
    .all(userid, getPolicyVersion());
}

/**
 * 纠正/覆盖某条偏好（按“旧片段”匹配，改内容）。
 * @returns {ok, message}
 */
export function correct(userid, oldFragment, newContent) {
  const db = ensureTable();
  const items = list(userid);
  const hit = items.find((m) => m.content.includes(oldFragment) || m.id.endsWith(oldFragment));
  if (!hit) return { ok: false, message: `没找到与「${oldFragment}」相关的偏好。` };
  db.prepare(`UPDATE memory_items SET content=?, updated_at=? WHERE id=?`).run(String(newContent).trim(), nowSql(), hit.id);
  return { ok: true, message: `✏️ 已更新偏好为：${String(newContent).trim()}` };
}

/** 停止使用某条偏好（软删除，不删审计） */
export function forget(userid, fragment) {
  const db = ensureTable();
  const items = list(userid);
  const hit = items.find((m) => m.content.includes(fragment) || m.id.endsWith(fragment));
  if (!hit) return { ok: false, message: `没找到与「${fragment}」相关的偏好。` };
  db.prepare(`UPDATE memory_items SET status='forgotten', updated_at=? WHERE id=?`).run(nowSql(), hit.id);
  return { ok: true, message: `🧹 已停止使用该偏好：${hit.content}` };
}

/** 渲染"你记住了我什么"（只显示本人偏好与未结话题，不曝光他人/日志） */
export function renderMemory(userid, state) {
  const items = list(userid);
  const lines = ['🧠 我记住的（仅你可管理）'];
  if (items.length) lines.push('**工作偏好：**\n' + items.map((m) => `· ${m.content}`).join('\n'));
  else lines.push('（暂无已记住的偏好）');
  const topics = [];
  if (state?.draft) topics.push('有一个进行中的立项草稿');
  if (state?.pendingAction) topics.push('有一个待确认动作');
  if (state?.summary) topics.push(`最近的未结话题：${String(state.summary).slice(0, 40)}…`);
  if (topics.length) lines.push('**未结话题：**\n' + topics.map((t) => `· ${t}`).join('\n'));
  lines.push('\n_说「忘掉 <关键词>」可停止使用某条偏好。_');
  return lines.join('\n');
}
