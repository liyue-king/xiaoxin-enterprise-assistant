/**
 * Xiaoxin · 消息与确认快照（V3 §5/§9.3）
 *
 * · addMessage：持久化用户/助手消息，外部消息ID去重（相同重试返回原结果）。
 * · createConfirmation：正式动作快照（action_id/payload_hash/expires 15min）。
 * · validateConfirmation：只对「展示过的版本」执行一次；改值→原确认失效；过期→失效。
 */
import { createHash } from 'node:crypto';
import { getDb, nowSql } from './db.js';
import { genConfirmationId } from './store.js';

const CONFIRM_TTL_MS = 15 * 60 * 1000;

let mseq = 0;
function msgId() {
  mseq = (mseq + 1) % 100000;
  return `msg-${Date.now()}-${mseq}`;
}

/** 记录一条消息；若 external_msg_id 重复，返回已有记录（幂等） */
export function addMessage({ topicId, channelId, sender, userId, externalMsgId, content, meta }) {
  const db = getDb();
  if (externalMsgId) {
    const dup = db.prepare(`SELECT * FROM messages WHERE external_msg_id = ?`).get(externalMsgId);
    if (dup) return { message: dup, duplicated: true };
  }
  const id = msgId();
  const ts = nowSql();
  db.prepare(
    `INSERT INTO messages (id, topic_id, channel_id, sender, user_id, external_msg_id, content, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, topicId, channelId, sender, userId || null, externalMsgId || null, String(content || ''), meta ? JSON.stringify(meta) : null, ts);
  return { message: db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id), duplicated: false };
}

/** 最近 N 条（L1 最近对话窗口） */
export function recentMessages(topicId, limit = 12) {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM messages WHERE topic_id = ? ORDER BY created_at DESC LIMIT ?`)
    .all(topicId, limit);
  return rows.reverse();
}

function hashPayload(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/** 创建确认快照 */
export function createConfirmation({ topicId, actorUserId, actionType, targetId, payload, summary }) {
  const db = getDb();
  const id = genConfirmationId();
  const hash = hashPayload(payload);
  const ts = nowSql();
  const exp = new Date(Date.now() + CONFIRM_TTL_MS).toISOString();
  // 同话题只保留一个当前写动作 → 之前 pending 标记 cancelled
  db.prepare(`UPDATE confirmations SET status='cancelled' WHERE topic_id=? AND status='pending'`).run(topicId);
  db.prepare(
    `INSERT INTO confirmations (id, topic_id, actor_user_id, action_type, target_id, payload_json, payload_hash, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(id, topicId, actorUserId, actionType, targetId || null, JSON.stringify(payload), hash, ts, exp);
  return { id, payloadHash: hash, expiresAt: exp, summary };
}

export function getPendingConfirmation(topicId) {
  const db = getDb();
  return db.prepare(`SELECT * FROM confirmations WHERE topic_id = ? AND status='pending' ORDER BY created_at DESC LIMIT 1`).get(topicId);
}

/**
 * 校验并消费确认。
 * @returns { ok, code?, confirmation?, message? }
 */
export function validateAndConsume(confirmationId, payloadNow) {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM confirmations WHERE id = ?`).get(confirmationId);
  if (!row) return { ok: false, code: 'NOT_FOUND', message: '确认已失效或不存在' };
  if (row.status !== 'pending') return { ok: false, code: 'NOT_PENDING', message: `该确认已${row.status === 'confirmed' ? '执行过' : '失效'}` };
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare(`UPDATE confirmations SET status='expired' WHERE id=?`).run(confirmationId);
    return { ok: false, code: 'EXPIRED', message: '确认已过期，请重新查看最新内容后再确认' };
  }
  if (payloadNow != null && hashPayload(payloadNow) !== row.payload_hash) {
    // 数据已变更 → 原确认失效
    db.prepare(`UPDATE confirmations SET status='cancelled' WHERE id=?`).run(confirmationId);
    return { ok: false, code: 'STALE', message: '数据已更新，原确认失效，请重新确认最新内容' };
  }
  db.prepare(`UPDATE confirmations SET status='confirmed' WHERE id=?`).run(confirmationId);
  return { ok: true, confirmation: row };
}

export function cancelConfirmation(confirmationId) {
  const db = getDb();
  db.prepare(`UPDATE confirmations SET status='cancelled' WHERE id=? AND status='pending'`).run(confirmationId);
}
