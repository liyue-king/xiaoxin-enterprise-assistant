/**
 * 项目看板（项目清单 Excel 原表结构）。
 *
 * 设计口径：
 *   - 项目级字段：项目名、项目编号、项目联系人、项目位置、是否已出方案；
 *   - 一个项目下允许多条“识别内容”，每条带识别类型和数量（套）；
 *   - 页面按 Excel 的合并单元格样式展示项目级字段；
 *   - 业务要求“所有人可编辑”，因此本模块不按岗位裁剪写权限，但必须登录；
 *     每次新增/修改/删除都写入 project_board_audit，保留修改前快照、操作人和时间；
 *   - 看板是独立于 Twenty 项目主档的清单视图，project_id 仅作可选关联，
 *     不复制项目流程状态，也不参与商机转项目等既有流程。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureCollab, nowSql, uid } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SEED_PATH = join(HERE, '../../../config/project-board-seed.json');
const SEED_KEY = 'project-board-seed-version';
const MAX_ITEMS = 200;

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function text(value, { field, max = 200, required = false } = {}) {
  const valueText = String(value ?? '').trim();
  if (!valueText) {
    if (required) throw Object.assign(new Error(`${field}不能为空`), { code: 'MISSING_REQUIRED' });
    return '';
  }
  if (valueText.length > max) {
    throw Object.assign(new Error(`${field}过长（最多 ${max} 字）`), { code: 'INVALID_INPUT' });
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(valueText)) {
    throw Object.assign(new Error(`${field}包含无效字符`), { code: 'INVALID_INPUT' });
  }
  return valueText;
}

function quantity(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 10_000_000) {
    throw Object.assign(new Error('数量必须是 0 到 10000000 之间的数字'), { code: 'INVALID_INPUT' });
  }
  return Math.round(number * 1000) / 1000;
}

function normalizeItem(raw, index) {
  return {
    recognitionType: text(raw?.recognitionType, { field: `第 ${index + 1} 行识别类型`, max: 60 }),
    recognitionContent: text(raw?.recognitionContent, { field: `第 ${index + 1} 行识别内容`, max: 2000 }),
    quantity: quantity(raw?.quantity),
  };
}

function normalizeInput(input = {}) {
  const items = Array.isArray(input.items) ? input.items.slice(0, MAX_ITEMS) : null;
  return {
    name: text(input.name, { field: '项目名', max: 200, required: true }),
    number: text(input.number, { field: '项目编号', max: 80 }),
    contact: text(input.contact, { field: '项目联系人', max: 200 }),
    location: text(input.location, { field: '项目位置', max: 200 }),
    proposalStatus: text(input.proposalStatus, { field: '是否已出方案', max: 40 }),
    projectId: text(input.projectId, { field: '关联项目 ID', max: 240 }),
    items: items ? items.map(normalizeItem) : null,
  };
}

function actorOf(user) {
  return {
    userid: String(user?.userid || '').trim() || null,
    name: String(user?.name || '').trim() || null,
  };
}

function requireActor(user) {
  const actor = actorOf(user);
  if (!actor.userid) throw Object.assign(new Error('请先登录'), { code: 'UNAUTHORIZED' });
  return actor;
}

function audit(db, { projectId, action, actor, before, after }) {
  db.prepare(`
    INSERT INTO project_board_audit
      (id, board_project_id, action, actor_userid, actor_name, before_json, after_json, at)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(
    uid('pba'),
    projectId || null,
    action,
    actor.userid,
    actor.name,
    before ? JSON.stringify(before) : null,
    after ? JSON.stringify(after) : null,
    nowSql(),
  );
}

function itemRows(db, projectId) {
  return db.prepare(`
    SELECT id, recognition_type, recognition_content, quantity, sort_order
    FROM project_board_items
    WHERE board_project_id=?
    ORDER BY sort_order, created_at
  `).all(projectId);
}

function toProject(row, items) {
  return {
    id: row.id,
    projectId: row.project_id || null,
    number: row.project_number || '',
    name: row.name || '',
    contact: row.contact || '',
    location: row.location || '',
    proposalStatus: row.proposal_status || '',
    revision: Number(row.revision || 0),
    createdBy: row.created_by || null,
    createdAt: row.created_at || null,
    updatedBy: row.updated_by || null,
    updatedAt: row.updated_at || null,
    items: items.map((item) => ({
      id: item.id,
      recognitionType: item.recognition_type || '',
      recognitionContent: item.recognition_content || '',
      quantity: item.quantity == null ? null : Number(item.quantity),
      sortOrder: Number(item.sort_order || 0),
    })),
  };
}

function seedProjectBoardIfNeeded(db) {
  const existing = db.prepare('SELECT value FROM project_board_meta WHERE key=?').get(SEED_KEY);
  if (existing) return false;
  let seed;
  try {
    seed = JSON.parse(readFileSync(SEED_PATH, 'utf8'));
  } catch {
    return false;
  }
  const count = Number(db.prepare('SELECT COUNT(*) AS n FROM project_board_projects').get()?.n || 0);
  if (count > 0) {
    db.prepare('INSERT OR REPLACE INTO project_board_meta (key,value,updated_at) VALUES (?,?,?)')
      .run(SEED_KEY, String(seed.version || 'existing'), nowSql());
    return false;
  }
  const at = nowSql();
  db.exec('BEGIN IMMEDIATE');
  try {
    const projects = Array.isArray(seed.projects) ? seed.projects : [];
    for (let i = 0; i < projects.length; i += 1) {
      const project = projects[i];
      const id = uid('pbp');
      db.prepare(`
        INSERT INTO project_board_projects
          (id, project_id, project_number, name, contact, location, proposal_status, sort_order,
           revision, created_by, created_at, updated_by, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id, null, String(project.number || '').trim(), String(project.name || '').trim(),
        String(project.contact || '').trim(), String(project.location || '').trim(),
        String(project.proposalStatus || '').trim(), i, 1, 'seed', at, 'seed', at,
      );
      const items = Array.isArray(project.items) ? project.items : [];
      for (let j = 0; j < items.length; j += 1) {
        const item = items[j];
        db.prepare(`
          INSERT INTO project_board_items
            (id, board_project_id, recognition_type, recognition_content, quantity, sort_order, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?)
        `).run(
          uid('pbi'), id, String(item.recognitionType || '').trim(),
          String(item.recognitionContent || '').trim(), quantity(item.quantity), j, at, at,
        );
      }
    }
    db.prepare('INSERT OR REPLACE INTO project_board_meta (key,value,updated_at) VALUES (?,?,?)')
      .run(SEED_KEY, String(seed.version || '2026-12-10'), nowSql());
    db.exec('COMMIT');
    return true;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function ensureProjectBoardSchema() {
  const db = ensureCollab();
  seedProjectBoardIfNeeded(db);
  return db;
}

export function listProjectBoard() {
  const db = ensureProjectBoardSchema();
  const projects = db.prepare(`
    SELECT * FROM project_board_projects ORDER BY sort_order, created_at
  `).all();
  const itemByProject = new Map();
  for (const item of db.prepare(`
    SELECT * FROM project_board_items ORDER BY sort_order, created_at
  `).all()) {
    const key = item.board_project_id;
    if (!itemByProject.has(key)) itemByProject.set(key, []);
    itemByProject.get(key).push(item);
  }
  return projects.map((project) => toProject(project, itemByProject.get(project.id) || []));
}

export function getProjectBoardProject(id) {
  const db = ensureProjectBoardSchema();
  const projectId = String(id || '').trim();
  if (!projectId) return null;
  const row = db.prepare('SELECT * FROM project_board_projects WHERE id=?').get(projectId);
  return row ? toProject(row, itemRows(db, projectId)) : null;
}

export function createProjectBoardProject(user, input = {}) {
  let normalized;
  try {
    const actor = requireActor(user);
    normalized = normalizeInput(input);
    if (!normalized.items) normalized.items = [];
    const db = ensureProjectBoardSchema();
    const id = uid('pbp');
    const at = nowSql();
    const nextSort = Number(db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM project_board_projects').get()?.n || 0);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO project_board_projects
          (id, project_id, project_number, name, contact, location, proposal_status, sort_order,
           revision, created_by, created_at, updated_by, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id, normalized.projectId || null, normalized.number, normalized.name, normalized.contact,
        normalized.location, normalized.proposalStatus, nextSort, 1, actor.userid, at, actor.userid, at,
      );
      normalized.items.forEach((item, index) => {
        db.prepare(`
          INSERT INTO project_board_items
            (id, board_project_id, recognition_type, recognition_content, quantity, sort_order, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?)
        `).run(uid('pbi'), id, item.recognitionType, item.recognitionContent, item.quantity, index, at, at);
      });
      const after = getProjectBoardProject(id);
      audit(db, { projectId: id, action: 'create', actor, after });
      db.exec('COMMIT');
      return { ok: true, project: after };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  } catch (error) {
    if (/UNIQUE constraint failed/i.test(String(error?.message || ''))) {
      return fail('DUPLICATE_PROJECT_NUMBER', '项目编号已存在，请检查是否重复');
    }
    return fail(error?.code || 'INVALID_INPUT', error?.message || '保存项目看板失败');
  }
}

export function updateProjectBoardProject(user, id, input = {}, { expectedRevision = null } = {}) {
  try {
    const actor = requireActor(user);
    const projectId = String(id || '').trim();
    if (!projectId) return fail('NOT_FOUND', '项目不存在');
    const db = ensureProjectBoardSchema();
    const before = getProjectBoardProject(projectId);
    if (!before) return fail('NOT_FOUND', '项目不存在');
    if (expectedRevision != null && Number(expectedRevision) !== Number(before.revision)) {
      return fail('STALE_REVISION', '该项目已被其他人修改，请刷新后再保存', { current: before });
    }
    const normalized = normalizeInput({
      ...before,
      ...input,
      items: Array.isArray(input.items) ? input.items : before.items,
    });
    const at = nowSql();
    const currentRevision = Number(before.revision || 0);
    db.exec('BEGIN IMMEDIATE');
    try {
      const updated = db.prepare(`
        UPDATE project_board_projects
        SET project_id=?, project_number=?, name=?, contact=?, location=?, proposal_status=?,
            revision=revision+1, updated_by=?, updated_at=?
        WHERE id=? AND revision=?
      `).run(
        normalized.projectId || null, normalized.number, normalized.name, normalized.contact,
        normalized.location, normalized.proposalStatus, actor.userid, at, projectId, currentRevision,
      );
      if (!updated.changes) {
        db.exec('ROLLBACK');
        const current = getProjectBoardProject(projectId);
        return fail('STALE_REVISION', '该项目已被其他人修改，请刷新后再保存', { current });
      }
      db.prepare('DELETE FROM project_board_items WHERE board_project_id=?').run(projectId);
      normalized.items.forEach((item, index) => {
        db.prepare(`
          INSERT INTO project_board_items
            (id, board_project_id, recognition_type, recognition_content, quantity, sort_order, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?)
        `).run(uid('pbi'), projectId, item.recognitionType, item.recognitionContent, item.quantity, index, at, at);
      });
      const after = getProjectBoardProject(projectId);
      audit(db, { projectId, action: 'update', actor, before, after });
      db.exec('COMMIT');
      return { ok: true, project: after };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  } catch (error) {
    if (/UNIQUE constraint failed/i.test(String(error?.message || ''))) {
      return fail('DUPLICATE_PROJECT_NUMBER', '项目编号已存在，请检查是否重复');
    }
    return fail(error?.code || 'INVALID_INPUT', error?.message || '保存项目看板失败');
  }
}

export function deleteProjectBoardProject(user, id) {
  try {
    const actor = requireActor(user);
    const projectId = String(id || '').trim();
    const db = ensureProjectBoardSchema();
    const before = getProjectBoardProject(projectId);
    if (!before) return fail('NOT_FOUND', '项目不存在');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM project_board_items WHERE board_project_id=?').run(projectId);
      db.prepare('DELETE FROM project_board_projects WHERE id=?').run(projectId);
      audit(db, { projectId, action: 'delete', actor, before });
      db.exec('COMMIT');
      return { ok: true, deleted: projectId };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  } catch (error) {
    return fail(error?.code || 'DELETE_FAILED', error?.message || '删除项目失败');
  }
}

export function listProjectBoardAudit(id, { limit = 50 } = {}) {
  const db = ensureProjectBoardSchema();
  return db.prepare(`
    SELECT * FROM project_board_audit
    WHERE board_project_id=?
    ORDER BY at DESC
    LIMIT ?
  `).all(String(id || ''), Math.max(1, Math.min(200, Number(limit) || 50)));
}

export function seedProjectBoardFromFile() {
  const db = ensureCollab();
  db.prepare('DELETE FROM project_board_meta WHERE key=?').run(SEED_KEY);
  return seedProjectBoardIfNeeded(db);
}

export function __resetProjectBoardForTest() {
  const db = ensureCollab();
  db.exec('DELETE FROM project_board_items; DELETE FROM project_board_projects; DELETE FROM project_board_audit; DELETE FROM project_board_meta;');
  return db;
}
