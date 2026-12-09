/**
 * 业务类型主数据（管理员维护）。
 *
 * 编号类别码是发号规则的一部分：已有类别码不可重排/删除；新增业务类型只能使用
 * 尚未占用的两位数字类别码。默认的 01-06 与 numberSequence.CATEGORIES 保持一致。
 */
import { ensureCollab, nowSql } from './schema.js';

const DEFAULT_TYPES = [
  { code: '01', name: '工业视觉', aliases: ['VISION'] },
  { code: '02', name: 'SOP智能化', aliases: ['SOP_AI', 'SOP', 'SOP视觉AI识别'] },
  { code: '03', name: '数据看板', aliases: ['DASHBOARD'] },
  { code: '04', name: 'AGV与物流', aliases: ['AGV'] },
  { code: '05', name: '智慧园区', aliases: ['SMART_PARK'] },
  { code: '06', name: 'AI视觉', aliases: ['AI_VISION', 'AI智慧视觉'] },
];

function ensure() {
  const db = ensureCollab();
  db.exec(`CREATE TABLE IF NOT EXISTS business_types (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    aliases TEXT NOT NULL DEFAULT '[]',
    active INTEGER NOT NULL DEFAULT 1,
    created_by TEXT,
    created_at TEXT NOT NULL
  )`);
  const count = db.prepare('SELECT COUNT(*) AS c FROM business_types').get().c;
  if (!count) {
    const insert = db.prepare(
      'INSERT INTO business_types(code,name,aliases,active,created_by,created_at) VALUES(?,?,?,?,?,?)',
    );
    for (const item of DEFAULT_TYPES) {
      insert.run(item.code, item.name, JSON.stringify(item.aliases), 1, 'system', nowSql());
    }
  }
  return db;
}

function normalize(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[\s\u3000_-]+/g, '')
    .toUpperCase();
}

function parseAliases(raw) {
  if (Array.isArray(raw)) return raw.map((item) => String(item).trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item).trim()).filter(Boolean);
    } catch { /* 普通逗号分隔 */ }
    return raw.split(/[,，;；]/).map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function rowView(row) {
  return {
    code: row.code,
    name: row.name,
    aliases: parseAliases(row.aliases),
    active: Boolean(row.active),
  };
}

export function listBusinessTypes({ includeInactive = false } = {}) {
  const db = ensure();
  const rows = db.prepare(
    `SELECT * FROM business_types ${includeInactive ? '' : 'WHERE active=1'} ORDER BY code ASC`,
  ).all();
  return { ok: true, items: rows.map(rowView) };
}

export function findBusinessType(businessType) {
  const raw = String(businessType || '').trim();
  if (!raw) return null;
  const key = normalize(raw);
  const db = ensure();
  const rows = db.prepare('SELECT * FROM business_types WHERE active=1').all();
  for (const row of rows) {
    const names = [row.name, ...parseAliases(row.aliases)];
    if (names.some((name) => normalize(name) === key)) return rowView(row);
    if (String(row.code) === raw) return rowView(row);
  }
  return null;
}

export function createBusinessType(user, { name, code, aliases } = {}) {
  if (!user || !['admin', 'partner'].includes(String(user.roleCode || ''))) {
    return { ok: false, code: 'FORBIDDEN', message: '只有管理员可以新增业务类型' };
  }
  const db = ensure();
  const nm = String(name || '').trim();
  if (!nm) return { ok: false, code: 'NO_NAME', message: '业务类型名称不能为空' };
  const exist = db.prepare('SELECT * FROM business_types WHERE name=?').get(nm);
  if (exist) return { ok: false, code: 'DUPLICATE_TYPE', message: '该业务类型已存在' };
  let cc = String(code || '').trim();
  if (cc) {
    if (!/^\d{2}$/.test(cc)) return { ok: false, code: 'INVALID_CODE', message: '类别码必须是两位数字' };
    if (db.prepare('SELECT 1 FROM business_types WHERE code=?').get(cc)) {
      return { ok: false, code: 'DUPLICATE_CODE', message: `类别码 ${cc} 已被占用，不能重排已有编号` };
    }
  } else {
    const used = new Set(db.prepare('SELECT code FROM business_types').all().map((row) => String(row.code)));
    cc = '';
    for (let i = 1; i <= 99; i += 1) {
      const candidate = String(i).padStart(2, '0');
      if (!used.has(candidate)) { cc = candidate; break; }
    }
    if (!cc) return { ok: false, code: 'CODE_EXHAUSTED', message: '两位类别码已用完' };
  }
  const aliasList = parseAliases(aliases);
  db.prepare(
    'INSERT INTO business_types(code,name,aliases,active,created_by,created_at) VALUES(?,?,?,?,?,?)',
  ).run(cc, nm, JSON.stringify(aliasList), 1, user.userid || user.name || null, nowSql());
  return { ok: true, item: rowView({ code: cc, name: nm, aliases: aliasList, active: 1 }) };
}

export function isValidCategoryCode(code) {
  const cc = String(code || '').trim();
  if (!cc) return false;
  try {
    return Boolean(ensure().prepare('SELECT 1 FROM business_types WHERE code=? AND active=1').get(cc));
  } catch {
    return false;
  }
}

/** 动态业务类型 → 类别码；未识别返回 null。 */
export function categoryCodeOfBusinessType(businessType) {
  try {
    return findBusinessType(businessType)?.code || null;
  } catch {
    return null;
  }
}
