/**
 * V4 §14 知识库：原件元数据 + 分片全文索引 + 权限过滤检索 + 版本/撤稿失效
 * 存储：协作库（conv.db）。文本内容用于全文检索（真实文件仓为 P1，另接 StorageAdapter）。
 * 权限：文档带 roles（可见岗位白名单，缺省全员）；检索先按权限过滤再匹配（V4 §14.4）。
 * 撤稿/撤权：status 变更后检索与引用即时失效。
 */
import { createHash } from 'node:crypto';
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction } from '../authz.js';

/** V2 §14.2：审核结果通知提交人（走 outbox；未认证收件人由 worker 如实 FAILED） */
function notifySubmitter(db, doc, event, extra) {
  try {
    db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
      uid('ob'), event, doc.submitter || null,
      JSON.stringify({ docId: doc.id, title: doc.title, version: doc.version, ...extra }), 'PENDING',
      `kb:${event}:${doc.id}:${doc.version}`, nowSql(),
    );
  } catch { /* 通知失败不影响审核结果 */ }
}

function ensure() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS kb_docs (
      id TEXT PRIMARY KEY, category TEXT, title TEXT, version TEXT, submitter TEXT,
      hash TEXT, storage_status TEXT DEFAULT 'PARSED', roles TEXT DEFAULT '', acl TEXT DEFAULT '',
      status TEXT DEFAULT 'DRAFT', review_status TEXT DEFAULT 'PENDING',
      superseded_by TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS kb_chunks (
      id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, seq INTEGER, page TEXT, text TEXT, created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_kbchunk_doc ON kb_chunks(doc_id);
  `);
  return db;
}

/** 分片：按段落/长度切 */
function chunkText(text, maxLen = 400) {
  const paras = String(text || '').split(/\n{2,}|\r\n\r\n/).map(s => s.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';
  for (const p of paras.length ? paras : [String(text || '')]) {
    if ((buf + '\n' + p).length > maxLen && buf) { chunks.push(buf); buf = p; }
    else buf = buf ? buf + '\n' + p : p;
  }
  if (buf) chunks.push(buf);
  return chunks;
}

/**
 * 上传入库（文本）。返回 docId。
 * @param input { category, title, version, submitter, text, roles?:[], acl? }
 */
export function addDocument(user, input) {
  if (!canDoAction(user, 'knowledge.submit')) return { ok: false, code: 'FORBIDDEN', message: '无权提报资料' };
  if (!input.title || !input.text) return { ok: false, code: 'MISSING', message: '缺少标题或正文' };
  const db = ensure();
  const id = uid('doc');
  const hash = createHash('sha256').update(String(input.text)).digest('hex').slice(0, 16);
  const acl = input.acl == null
    ? ''
    : (typeof input.acl === 'string'
      ? input.acl
      : JSON.stringify(input.acl));
  db.prepare('INSERT INTO kb_docs (id,category,title,version,submitter,hash,storage_status,roles,acl,status,review_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    id, input.category || 'org', input.title, input.version || 'V1', user.name, hash, 'PARSED',
    JSON.stringify(input.roles || []), acl, 'DRAFT', 'PENDING', nowSql(), nowSql(),
  );
  const chunks = chunkText(input.text);
  chunks.forEach((c, i) => db.prepare('INSERT INTO kb_chunks (id,doc_id,seq,page,text,created_at) VALUES (?,?,?,?,?,?)').run(uid('ck'), id, i, `段${i + 1}`, c, nowSql()));
  return { ok: true, id, chunks: chunks.length, message: `资料已入库待审：${input.title} ${input.version}（${chunks.length} 段）` };
}

/** 审核发布 */
export function publishDoc(user, docId) {
  if (!canDoAction(user, 'knowledge.review')) return { ok: false, code: 'FORBIDDEN', message: '仅管理员可审核发布' };
  const db = ensure();
  const d = db.prepare('SELECT * FROM kb_docs WHERE id=?').get(docId);
  if (!d) return { ok: false, code: 'NOT_FOUND', message: '文档不存在' };
  db.prepare("UPDATE kb_docs SET status='PUBLISHED', review_status='APPROVED', updated_at=? WHERE id=?").run(nowSql(), docId);
  notifySubmitter(db, d, 'kb.published', {});
  return { ok: true, message: `已发布：${d.title} ${d.version}` };
}

/** 驳回 */
export function rejectDoc(user, docId, reason) {
  if (!canDoAction(user, 'knowledge.review')) return { ok: false, code: 'FORBIDDEN', message: '仅管理员' };
  if (!reason || !String(reason).trim()) return { ok: false, code: 'REASON_REQUIRED', message: '驳回需填原因' };
  const db = ensure();
  const d = db.prepare('SELECT * FROM kb_docs WHERE id=?').get(docId);
  if (!d) return { ok: false, code: 'NOT_FOUND', message: '文档不存在' };
  db.prepare("UPDATE kb_docs SET status='REJECTED', review_status='REJECTED', acl=?, updated_at=? WHERE id=?").run(String(reason).slice(0, 200), nowSql(), docId);
  notifySubmitter(db, d, 'kb.rejected', { reason });
  return { ok: true, message: `已驳回：${reason}` };
}

/** 撤稿（检索失效） */
export function retractDoc(user, docId) {
  if (!canDoAction(user, 'knowledge.review')) return { ok: false, code: 'FORBIDDEN', message: '仅管理员' };
  const db = ensure();
  const d = db.prepare('SELECT * FROM kb_docs WHERE id=?').get(docId);
  if (!d) return { ok: false, code: 'NOT_FOUND', message: '文档不存在' };
  db.prepare("UPDATE kb_docs SET status='RETRACTED', updated_at=? WHERE id=?").run(nowSql(), docId);
  notifySubmitter(db, d, 'kb.retracted', {});
  return { ok: true, message: '已撤稿，检索与引用即时失效' };
}

/** 新版本（旧版标记 superseded，保留） */
export function addNewVersion(user, docId, { text, version }) {
  const db = ensure();
  const old = db.prepare('SELECT * FROM kb_docs WHERE id=?').get(docId);
  if (!old) return { ok: false, code: 'NOT_FOUND', message: '文档不存在' };
  const r = addDocument(user, {
    category: old.category,
    title: old.title,
    version: version || (old.version + '-next'),
    text,
    roles: JSON.parse(old.roles || '[]'),
    acl: old.acl || '',
  });
  if (!r.ok) return r;
  db.prepare('UPDATE kb_docs SET superseded_by=?, status=?, updated_at=? WHERE id=?').run(r.id, 'SUPERSEDED', nowSql(), docId);
  // 旧版检索失效
  db.prepare("UPDATE kb_docs SET review_status='SUPERSEDED' WHERE id=?").run(docId);
  return r;
}

function listValue(value) {
  return Array.isArray(value)
    ? value.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
}

function parseAcl(raw) {
  const value = String(raw || '').trim();
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : { invalid: true };
  } catch {
    return { invalid: true };
  }
}

function projectMembership(userid, projectIds) {
  if (!userid || !projectIds.length) return false;
  try {
    const placeholders = projectIds.map(() => '?').join(',');
    return Boolean(ensure().prepare(`
      SELECT 1 AS allowed
      FROM project_members
      WHERE userid=? AND active=1 AND project_id IN (${placeholders})
      LIMIT 1
    `).get(String(userid), ...projectIds));
  } catch {
    return false;
  }
}

function restrictedAclValues(acl) {
  return {
    roles: listValue(acl.roles),
    departments: listValue(acl.departments || acl.depts),
    users: listValue(acl.userIds || acl.userids || acl.users),
    projects: listValue(acl.projectIds || acl.project_ids || acl.projects),
  };
}

function parsedRoles(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

function docVisible(user, d, { audience = null } = {}) {
  if (!user?.userid) return false;
  const roles = parsedRoles(d.roles);
  const roleRestricted = roles.length > 0;
  if (roleRestricted && !roles.includes(user.roleCode)) return false;

  const acl = parseAcl(d.acl);
  if (!acl.invalid) {
    const values = restrictedAclValues(acl);
    const restricted = values.roles.length
      || values.departments.length
      || values.users.length
      || values.projects.length;
    let permittedForAsker = !restricted
      || values.roles.includes(String(user.roleCode || user.role || ''))
      || values.departments.includes(String(user.dept || ''))
      || values.users.includes(String(user.userid || ''))
      || projectMembership(user.userid, values.projects);
    if (!permittedForAsker && canDoAction(user, 'knowledge.review')) {
      permittedForAsker = true;
    }
    if (!permittedForAsker) return false;
  } else if (!canDoAction(user, 'knowledge.review')) {
    return false;
  }

  const audienceIsPrivate = !audience
    || String(audience.type || '').trim().toLowerCase() === 'private';
  if (audienceIsPrivate) return true;

  // Any non-private audience can contain employees other than the asker.
  // Only unrestricted documents or an explicit company scope may cross that
  // boundary. Role, department, user and project ACLs remain private.
  if (roleRestricted || acl.invalid) return false;
  const values = restrictedAclValues(acl);
  const restricted = values.roles.length
    || values.departments.length
    || values.users.length
    || values.projects.length;
  if (restricted) return false;
  return acl.company === true
    || String(acl.visibility || acl.scope || '').trim().toLowerCase() === 'company'
    || Object.keys(acl).length === 0;
}

/**
 * 全文检索：仅 PUBLISHED + 权限可见；返回 doc/版本/页段/片段/来源。
 */
export function searchDocs(user, query, {
  limit = 5,
  category = null,
  audience = null,
} = {}) {
  const db = ensure();
  const q = String(query || '').trim();
  if (!q) return [];
  const docs = db.prepare("SELECT * FROM kb_docs WHERE status='PUBLISHED'").all()
    .filter((doc) => (
      (!category || doc.category === category)
      && docVisible(user, doc, { audience })
    ));
  const terms = [...new Set(q.split(/[\s,，。、]+/).filter(Boolean))];
  const scored = [];
  for (const d of docs) {
    const chunks = db.prepare('SELECT * FROM kb_chunks WHERE doc_id=? ORDER BY seq').all(d.id);
    let best = null; let score = 0;
    for (const c of chunks) {
      let s = 0;
      for (const t of terms) if (c.text.includes(t)) s += t.length >= 2 ? 2 : 1;
      if (s > score) { score = s; best = c; }
    }
    if (score > 0) scored.push({ doc: d, chunk: best, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ doc, chunk }) => ({
    docId: doc.id, title: doc.title, version: doc.version, category: doc.category,
    page: chunk.page, snippet: String(chunk.text).slice(0, 180),
    source: `${doc.title} ${doc.version} · ${chunk.page}`,
    updatedAt: doc.updated_at,
  }));
}

export function listDocs({ status, user = null } = {}) {
  const db = ensure();
  if (!user) return [];
  const isReviewer = canDoAction(user, 'knowledge.review');
  const rows = db.prepare('SELECT id,category,title,version,submitter,status,review_status,roles,updated_at FROM kb_docs ORDER BY created_at DESC').all();
  return rows.filter((d) => docVisible(user, d) && (status ? d.status === status : (isReviewer || d.status === 'PUBLISHED')));
}

export function __resetKnowledgeForTest() {
  const db = ensure();
  db.exec('DELETE FROM kb_chunks; DELETE FROM kb_docs;');
  return db;
}
