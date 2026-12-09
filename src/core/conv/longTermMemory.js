/**
 * 作用域化长期记忆。
 *
 * 只保存用户明确要求记住的偏好、事实或工作约定。每条记录带来源、置信度和权限
 * 版本，并在读取时同时绑定 owner_user_id 与 scope_key，禁止跨用户/跨会话拼接。
 */
import { createHash, randomUUID } from 'node:crypto';
import { getPolicyVersion } from '../authz.js';
import { execWithBusyRetry, getDb, nowSql } from './db.js';

export const MEMORY_TYPES = Object.freeze({
  PREFERENCE: 'preference',
  FACT: 'fact',
  PROFILE: 'profile',
  INSTRUCTION: 'instruction',
});

const MEMORY_TYPE_VALUES = new Set(Object.values(MEMORY_TYPES));
const SENSITIVE = /(?:身份证|银行卡|密码|密钥|健康|病历|诊断|护照号|\bpassword\b|\bsecret\b|\baccess[_ -]?token\b)/i;

let ensured = false;

function memoryError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function requiredText(value, field, maxLength = 200) {
  const text = String(value || '').trim();
  if (!text) throw memoryError('MISSING_REQUIRED', `${field} 不能为空`);
  if (text.length > maxLength) throw memoryError('INVALID_INPUT', `${field} 过长`);
  return text;
}

function normalizeContent(value) {
  const text = String(value || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length < 2) throw memoryError('CONTENT_TOO_SHORT', '记忆内容太短');
  if (text.length > 1200) throw memoryError('CONTENT_TOO_LONG', '单条记忆最多 1200 字');
  return text;
}

function normalizeType(value) {
  const type = String(value || MEMORY_TYPES.PREFERENCE).trim().toLowerCase();
  if (!MEMORY_TYPE_VALUES.has(type)) {
    throw memoryError('INVALID_MEMORY_TYPE', 'type 仅支持 preference/fact/profile/instruction');
  }
  return type;
}

function normalizeConfidence(value) {
  const confidence = value == null ? 0.8 : Number(value);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw memoryError('INVALID_CONFIDENCE', 'confidence 必须在 0–1 之间');
  }
  return confidence;
}

function normalizeSource(value) {
  const source = typeof value === 'string' ? { type: value.trim() } : value;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw memoryError('MISSING_SOURCE', '长期记忆必须带 source');
  }
  const allowed = [
    'type', 'sourceId', 'turnId', 'messageId', 'channel', 'observedAt',
    'actorUserId', 'objectType', 'objectId', 'url',
  ];
  const normalized = {};
  for (const key of allowed) {
    if (source[key] == null || source[key] === '') continue;
    normalized[key] = String(source[key]).slice(0, key === 'url' ? 1000 : 300);
  }
  normalized.type = requiredText(normalized.type, 'source.type', 80);
  const serialized = JSON.stringify(normalized);
  if (serialized.length > 3000) throw memoryError('SOURCE_TOO_LARGE', 'source 过大');
  return normalized;
}

function fingerprintFor({ ownerUserId, scopeKey, type, content }) {
  return createHash('sha256')
    .update(JSON.stringify([ownerUserId, scopeKey, type, content.toLocaleLowerCase()]))
    .digest('hex');
}

function hydrateFact(row) {
  if (!row) return null;
  let source = null;
  try {
    source = JSON.parse(row.source_json || 'null');
  } catch {
    source = null;
  }
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    scopeKey: row.scope_key,
    type: row.type,
    content: row.content,
    confidence: Number(row.confidence),
    source,
    fingerprint: row.fingerprint,
    status: row.status,
    policyVersion: Number(row.policy_version),
    confirmationCount: Number(row.confirmation_count || 1),
    lastConfirmedAt: row.last_confirmed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    forgottenAt: row.forgotten_at || null,
  };
}

function assertOwnerScope(ownerUserId, scopeKey, actorUserId = ownerUserId) {
  const owner = requiredText(ownerUserId, 'ownerUserId');
  const scope = requiredText(scopeKey, 'scopeKey', 300);
  if (String(actorUserId || '') !== owner) {
    throw memoryError('FORBIDDEN', '只能读写本人的长期记忆');
  }
  return { ownerUserId: owner, scopeKey: scope };
}

export function ensureLongTermMemorySchema() {
  if (ensured) return getDb();
  const db = getDb();
  execWithBusyRetry(db, `
    CREATE TABLE IF NOT EXISTS memory_facts (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'preference',
      content TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      source_json TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      policy_version INTEGER NOT NULL,
      confirmation_count INTEGER NOT NULL DEFAULT 1,
      last_confirmed_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      forgotten_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_memory_facts_owner_scope_fingerprint
      ON memory_facts(owner_user_id, scope_key, fingerprint);
    CREATE INDEX IF NOT EXISTS idx_memory_facts_context
      ON memory_facts(owner_user_id, scope_key, status, policy_version, confidence, updated_at);
  `);
  ensured = true;
  return db;
}

/** 启动时可显式调用的迁移入口；业务函数内部也会惰性调用。 */
export function migrateLongTermMemorySchema() {
  return ensureLongTermMemorySchema();
}

/**
 * 记住一条偏好/事实。相同 owner+scope+type+规范化内容会合并确认次数和最新来源，
 * 不新增重复行。
 */
export function rememberFact(input = {}) {
  const db = ensureLongTermMemorySchema();
  const ownerScope = assertOwnerScope(input.ownerUserId, input.scopeKey, input.actorUserId);
  const type = normalizeType(input.type);
  const content = normalizeContent(input.content);
  if (SENSITIVE.test(content)) {
    return {
      ok: false,
      code: 'SENSITIVE_CONTENT',
      message: '身份证、密码、密钥、健康等敏感信息不会保存为长期记忆',
    };
  }
  const confidence = normalizeConfidence(input.confidence);
  const source = normalizeSource(input.source);
  const fingerprint = fingerprintFor({ ...ownerScope, type, content });
  const policyVersion = Number(input.policyVersion ?? getPolicyVersion());
  const ts = nowSql();
  const existing = db.prepare(
    'SELECT * FROM memory_facts WHERE owner_user_id=? AND scope_key=? AND fingerprint=?',
  ).get(ownerScope.ownerUserId, ownerScope.scopeKey, fingerprint);
  if (existing) {
    db.prepare(`
      UPDATE memory_facts
      SET confidence=MAX(confidence, ?), source_json=?, status='active',
          policy_version=?, confirmation_count=confirmation_count+1,
          last_confirmed_at=?, updated_at=?, forgotten_at=NULL
      WHERE id=? AND owner_user_id=? AND scope_key=?
    `).run(
      confidence,
      JSON.stringify(source),
      policyVersion,
      ts,
      ts,
      existing.id,
      ownerScope.ownerUserId,
      ownerScope.scopeKey,
    );
    return {
      ok: true,
      created: false,
      fact: hydrateFact(db.prepare('SELECT * FROM memory_facts WHERE id=?').get(existing.id)),
    };
  }
  const id = randomUUID();
  db.prepare(`
    INSERT INTO memory_facts (
      id, owner_user_id, scope_key, type, content, confidence, source_json,
      fingerprint, status, policy_version, confirmation_count,
      last_confirmed_at, created_at, updated_at, forgotten_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?,NULL)
    ON CONFLICT(owner_user_id, scope_key, fingerprint) DO NOTHING
  `).run(
    id,
    ownerScope.ownerUserId,
    ownerScope.scopeKey,
    type,
    content,
    confidence,
    JSON.stringify(source),
    fingerprint,
    'active',
    policyVersion,
    ts,
    ts,
    ts,
  );
  const row = db.prepare(
    'SELECT * FROM memory_facts WHERE owner_user_id=? AND scope_key=? AND fingerprint=?',
  ).get(ownerScope.ownerUserId, ownerScope.scopeKey, fingerprint);
  return { ok: true, created: row.id === id, fact: hydrateFact(row) };
}

export function getMemoryFact({ id, ownerUserId, scopeKey, actorUserId = ownerUserId } = {}) {
  const ownerScope = assertOwnerScope(ownerUserId, scopeKey, actorUserId);
  const factId = requiredText(id, 'id');
  const row = ensureLongTermMemorySchema().prepare(
    'SELECT * FROM memory_facts WHERE id=? AND owner_user_id=? AND scope_key=?',
  ).get(factId, ownerScope.ownerUserId, ownerScope.scopeKey);
  return hydrateFact(row);
}

export function listRelevantMemory({
  ownerUserId,
  scopeKey,
  actorUserId = ownerUserId,
  types = null,
  limit = 20,
  policyVersion = getPolicyVersion(),
} = {}) {
  const ownerScope = assertOwnerScope(ownerUserId, scopeKey, actorUserId);
  const cap = Math.min(100, Math.max(1, Number(limit) || 20));
  const clauses = [
    "owner_user_id=?",
    "scope_key=?",
    "status='active'",
    'policy_version=?',
  ];
  const params = [ownerScope.ownerUserId, ownerScope.scopeKey, Number(policyVersion)];
  if (types) {
    const values = (Array.isArray(types) ? types : String(types).split(','))
      .map((type) => normalizeType(type))
      .filter(Boolean);
    if (values.length) {
      clauses.push(`type IN (${values.map(() => '?').join(',')})`);
      params.push(...values);
    }
  }
  params.push(cap);
  return ensureLongTermMemorySchema().prepare(`
    SELECT * FROM memory_facts
    WHERE ${clauses.join(' AND ')}
    ORDER BY confidence DESC, updated_at DESC, created_at DESC
    LIMIT ?
  `).all(...params).map(hydrateFact);
}

export function forgetFact({
  id = null,
  fingerprint = null,
  ownerUserId,
  scopeKey,
  actorUserId = ownerUserId,
} = {}) {
  const ownerScope = assertOwnerScope(ownerUserId, scopeKey, actorUserId);
  const db = ensureLongTermMemorySchema();
  let row;
  if (id) {
    row = db.prepare(
      'SELECT * FROM memory_facts WHERE id=? AND owner_user_id=? AND scope_key=?',
    ).get(requiredText(id, 'id'), ownerScope.ownerUserId, ownerScope.scopeKey);
  } else if (fingerprint) {
    row = db.prepare(
      'SELECT * FROM memory_facts WHERE fingerprint=? AND owner_user_id=? AND scope_key=?',
    ).get(requiredText(fingerprint, 'fingerprint', 128), ownerScope.ownerUserId, ownerScope.scopeKey);
  } else {
    throw memoryError('MISSING_REQUIRED', 'forgetFact 需要 id 或 fingerprint');
  }
  if (!row) return { ok: false, code: 'NOT_FOUND', message: '未找到该长期记忆' };
  const ts = nowSql();
  db.prepare(`
    UPDATE memory_facts
    SET status='forgotten', forgotten_at=?, updated_at=?
    WHERE id=? AND owner_user_id=? AND scope_key=?
  `).run(ts, ts, row.id, ownerScope.ownerUserId, ownerScope.scopeKey);
  return { ok: true, changed: true, fact: getMemoryFact({
    id: row.id,
    ownerUserId: ownerScope.ownerUserId,
    scopeKey: ownerScope.scopeKey,
    actorUserId: ownerScope.ownerUserId,
  }) };
}

/** 纠正事实内容。内容指纹重算，仍只在原 owner+scope 中修改。 */
export function correctFact({
  id,
  ownerUserId,
  scopeKey,
  actorUserId = ownerUserId,
  content,
  confidence = null,
  source = null,
} = {}) {
  const ownerScope = assertOwnerScope(ownerUserId, scopeKey, actorUserId);
  const db = ensureLongTermMemorySchema();
  const row = db.prepare(
    'SELECT * FROM memory_facts WHERE id=? AND owner_user_id=? AND scope_key=?',
  ).get(requiredText(id, 'id'), ownerScope.ownerUserId, ownerScope.scopeKey);
  if (!row) return { ok: false, code: 'NOT_FOUND', message: '未找到该长期记忆' };
  const nextContent = normalizeContent(content);
  if (SENSITIVE.test(nextContent)) {
    return { ok: false, code: 'SENSITIVE_CONTENT', message: '敏感信息不会保存为长期记忆' };
  }
  const nextType = normalizeType(row.type);
  const nextConfidence = confidence == null ? Number(row.confidence) : normalizeConfidence(confidence);
  const nextSource = source == null ? JSON.parse(row.source_json || '{"type":"user_edit"}') : normalizeSource(source);
  const nextFingerprint = fingerprintFor({
    ...ownerScope,
    type: nextType,
    content: nextContent,
  });
  const duplicate = db.prepare(
    'SELECT id FROM memory_facts WHERE owner_user_id=? AND scope_key=? AND fingerprint=? AND id<>?',
  ).get(ownerScope.ownerUserId, ownerScope.scopeKey, nextFingerprint, row.id);
  if (duplicate) {
    return { ok: false, code: 'DUPLICATE_MEMORY', message: '纠正后的内容已存在' };
  }
  db.prepare(`
    UPDATE memory_facts
    SET content=?, fingerprint=?, confidence=?, source_json=?, policy_version=?,
        last_confirmed_at=?, updated_at=?, forgotten_at=NULL
    WHERE id=? AND owner_user_id=? AND scope_key=?
  `).run(
    nextContent,
    nextFingerprint,
    nextConfidence,
    JSON.stringify(nextSource),
    getPolicyVersion(),
    nowSql(),
    nowSql(),
    row.id,
    ownerScope.ownerUserId,
    ownerScope.scopeKey,
  );
  return {
    ok: true,
    fact: getMemoryFact({
      id: row.id,
      ownerUserId: ownerScope.ownerUserId,
      scopeKey: ownerScope.scopeKey,
      actorUserId: ownerScope.ownerUserId,
    }),
  };
}

/**
 * 供 Agent context 组装的稳定函数。调用方把 text 放入 system/developer 上下文，
 * 或把 items 交给自定义 prompt 渲染；不会读取其他用户或 scope。
 */
export function buildMemoryContext({
  ownerUserId,
  scopeKey,
  actorUserId = ownerUserId,
  limit = 12,
  maxChars = 2400,
  types = null,
} = {}) {
  const policyVersion = getPolicyVersion();
  const items = listRelevantMemory({
    ownerUserId,
    scopeKey,
    actorUserId,
    limit,
    policyVersion,
    types,
  });
  if (!items.length) {
    return { count: 0, policyVersion, items: [], text: '' };
  }
  const typeLabels = {
    preference: '偏好',
    fact: '事实',
    profile: '资料',
    instruction: '工作约定',
  };
  const cap = Math.max(200, Number(maxChars) || 2400);
  const lines = ['以下是该用户本人明确确认的长期记忆，可帮助保持连贯性：'];
  let used = lines[0].length;
  let included = 0;
  for (const item of items) {
    const line = `- [${typeLabels[item.type] || item.type}] ${item.content}`;
    if (used + line.length + 1 > cap) break;
    lines.push(line);
    used += line.length + 1;
    included += 1;
  }
  return {
    count: included,
    policyVersion,
    items: items.slice(0, included),
    text: lines.join('\n'),
  };
}

/** 兼容只需要字符串 prompt 片段的调用方。 */
export function formatMemoryForContext(input = {}) {
  return buildMemoryContext(input).text;
}

export function memoryFingerprint(input = {}) {
  const ownerScope = assertOwnerScope(input.ownerUserId, input.scopeKey, input.actorUserId);
  return fingerprintFor({
    ...ownerScope,
    type: normalizeType(input.type),
    content: normalizeContent(input.content),
  });
}

export function __resetLongTermMemoryForTest() {
  const db = ensureLongTermMemorySchema();
  db.exec('DELETE FROM memory_facts;');
}
