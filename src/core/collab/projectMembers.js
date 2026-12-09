/**
 * projectOwners JSON → SQLite 迁移（任务书 §2 / §7.1 / 第1步设计 §6，验收迁移）
 *
 * 背景：旧实现 `src/core/conv/projectOwners.js` 以 JSON 文件保存项目四负责人（姓名为主），
 *       姓名易错被忽略。新权威表 `project_members(project_id, userid, role, active, revision)`，
 *       每岗位唯一主负责人（active=1 部分唯一索引）。
 *
 * 迁移策略：
 *   · 先备份 data/project_owners.json → project_owners.json.bak.<ts>。
 *   · 姓名 → userid：authz.USERS 按 name 唯一匹配；唯一且 verified → 写 project_members(active=1)。
 *   · 重名/未找到/pending 占位/未认证 → 进异常清单（不自动分配）。
 *   · 不长期双写：迁移后 SQLite 为权威；读时 SQLite 优先、JSON 兜底（过渡期）。
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ensureCollab, uid, nowSql } from './schema.js';
import { identityEntry, listVerifiedUsers } from '../authz.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', '..', 'data');

// 四负责人角色（JSON 键 → project_members.role 同名）
const ROLES = ['business', 'technical', 'commerce', 'finance'];

function ensure() {
  return ensureCollab();
}

/** 允许测试注入自定义 JSON 路径 / 数据目录。 */
let _jsonPathOverride = null;
function ownersJsonPath() {
  return _jsonPathOverride || join(DATA_DIR, 'project_owners.json');
}

// ------------------------------------------------------------------
// 姓名 → userid（唯一匹配且已认证）
// ------------------------------------------------------------------
/**
 * @returns {{ok:true,userid} | {ok:false,reason,matches?}}
 */
function resolveUseridByName(name) {
  if (name == null || String(name).trim() === '') return { ok: false, reason: 'EMPTY_NAME' };
  const target = String(name).trim();
  const matches = listVerifiedUsers().filter((u) => u.name === target);
  if (matches.length === 0) return { ok: false, reason: 'NOT_FOUND' };
  if (matches.length > 1) return { ok: false, reason: 'DUPLICATE_NAME', matches: matches.map((m) => m.userid) };
  const m = matches[0];
  if (m.userid.startsWith('pending:')) return { ok: false, reason: 'PENDING' };
  if (m.verified !== true) return { ok: false, reason: 'UNVERIFIED' };
  return { ok: true, userid: m.userid };
}

// ------------------------------------------------------------------
// 迁移
// ------------------------------------------------------------------
/**
 * 从 data/project_owners.json 迁移四负责人到 project_members。
 * @param {{jsonPath?:string}} [opts]
 * @returns {{migrated:number, exceptions:Array<{projectId,role,name,reason}>, backupPath:string|null, projects:number}}
 */
export function migrateOwnersFromJson(opts = {}) {
  if (opts.jsonPath) _jsonPathOverride = opts.jsonPath;
  const path = ownersJsonPath();
  const result = { migrated: 0, exceptions: [], backupPath: null, projects: 0 };

  if (!existsSync(path)) {
    return result; // 无 JSON，无迁移
  }

  let state = {};
  try {
    state = JSON.parse(readFileSync(path, 'utf8')) || {};
  } catch (e) {
    result.exceptions.push({ projectId: null, role: null, name: null, reason: `JSON_PARSE_ERROR:${e?.message || e}` });
    return result;
  }

  // 1) 备份
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${path}.bak.${ts}`;
    copyFileSync(path, backup);
    result.backupPath = backup;
  } catch {
    /* 备份失败不阻断迁移，但 backupPath 保持 null */
  }

  const db = ensure();
  const now = nowSql();

  for (const [projectId, rec] of Object.entries(state)) {
    if (!rec || typeof rec !== 'object') continue;
    result.projects += 1;
    for (const role of ROLES) {
      const name = rec[role];
      if (name == null || String(name).trim() === '') continue;
      const r = resolveUseridByName(name);
      if (!r.ok) {
        result.exceptions.push({ projectId, role, name: String(name), reason: r.reason });
        continue;
      }
      // 幂等：清掉该 (project, role) 既有 active 记录再写（每岗位唯一主负责人）
      db.prepare('DELETE FROM project_members WHERE project_id=? AND role=? AND active=1').run(String(projectId), role);
      db.prepare(
        `INSERT INTO project_members (id, project_id, userid, role, active, revision, created_at)
         VALUES (?,?,?,?,1,0,?)`,
      ).run(uid('pm'), String(projectId), r.userid, role, now);
      result.migrated += 1;
    }
  }

  return result;
}

// ------------------------------------------------------------------
// 读取：SQLite 优先，空则回退读 JSON
// ------------------------------------------------------------------
/**
 * 取项目四负责人。优先 SQLite project_members；为空时回退读 JSON。
 * @returns {{business,technical,commerce,finance}} 每值为 {userid,name}|null
 */
export function getProjectMembers(projectId) {
  const pid = String(projectId || '');
  const empty = { business: null, technical: null, commerce: null, finance: null };
  if (!pid) return empty;

  const db = ensure();
  const rows = db.prepare(
    'SELECT userid, role FROM project_members WHERE project_id=? AND active=1',
  ).all(pid);

  if (rows.length > 0) {
    const out = { ...empty };
    for (const r of rows) {
      if (!ROLES.includes(r.role)) continue;
      const u = identityEntry(r.userid);
      out[r.role] = { userid: r.userid, name: u?.name ?? null };
    }
    return out;
  }

  // 回退：读 JSON（过渡期兼容）
  return readFromJson(pid, empty);
}

/** 更新项目单个岗位负责人（只改 project_members，不动项目阶段）。 */
export function setProjectMemberRole(projectId, role, userid) {
  const pid = String(projectId || '');
  const r = String(role || '');
  if (!pid || !ROLES.includes(r)) return { ok: false, code: 'BAD_ROLE_OR_PROJECT' };
  const u = identityEntry(String(userid || ''));
  if (!u || u.verified !== true) return { ok: false, code: 'OWNER_UNVERIFIED', message: '人员未认证' };
  const db = ensure();
  db.prepare('DELETE FROM project_members WHERE project_id=? AND role=? AND active=1').run(pid, r);
  db.prepare('INSERT INTO project_members (id, project_id, userid, role, active, revision, created_at) VALUES (?,?,?,?,1,0,?)').run(uid('pm'), pid, String(userid), r, nowSql());
  return { ok: true, role: r, member: getProjectMembers(pid)[r] };
}

function readFromJson(projectId, empty) {
  const path = ownersJsonPath();
  if (!existsSync(path)) return empty;
  try {
    const state = JSON.parse(readFileSync(path, 'utf8')) || {};
    const rec = state[projectId];
    if (!rec) return empty;
    const out = { ...empty };
    for (const role of ROLES) {
      const name = rec[role];
      if (name == null || String(name).trim() === '') continue;
      // JSON 只有姓名；按名唯一匹配取 userid（仅供过渡展示，权威以 userid 为准）
      const r = resolveUseridByName(name);
      out[role] = { userid: r.ok ? r.userid : null, name: String(name) };
    }
    return out;
  } catch {
    return empty;
  }
}

/** 测试用：清空 project_members + 可注入 JSON 路径。 */
export function __resetProjectMembersForTest(jsonPath = null) {
  _jsonPathOverride = jsonPath;
  const db = ensure();
  db.exec('DELETE FROM project_members;');
  return db;
}

/** 仅供测试/调试：当前 JSON 路径。 */
export function __ownersJsonPath() {
  return ownersJsonPath();
}
