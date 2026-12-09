/**
 * V4 §13.2 人事基础 / §13.3 固定资产基础（真实数据，协作库）
 * 人事：人员扩展档案（岗位/部门/在职状态/联系方式/证件/银行卡）；敏感字段仅财务/管理员可见，对他人脱敏。
 *      薪酬/社保/个税只记录「结果」，不自动计算（V4 明确）。
 * 资产：资产台账（编号/名称/类别型号/保管部门/使用人/位置/状态）+ 领用/归还/维修/报废流水（双向确认）。
 *      不自动生成残值/折旧结论。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction } from '../authz.js';

function ensure() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS hr_profiles (
      userid TEXT PRIMARY KEY, name TEXT, role TEXT, dept TEXT, employment TEXT DEFAULT 'ACTIVE',
      phone TEXT, id_no TEXT, bank TEXT, note TEXT, updated_by TEXT, updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS hr_pay_records (
      id TEXT PRIMARY KEY, userid TEXT, period TEXT, item TEXT, amount_fen INTEGER DEFAULT 0, note TEXT, created_by TEXT, created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY, asset_no TEXT UNIQUE, name TEXT, category TEXT, model TEXT,
      dept TEXT, holder_userid TEXT, location TEXT, status TEXT DEFAULT 'IN_STOCK',
      value_fen INTEGER DEFAULT 0, note TEXT, created_by TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS asset_logs (
      id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, action TEXT NOT NULL,           -- checkout(领用) | return(归还) | repair(维修) | scrap(报废)
      from_user TEXT, to_user TEXT, by_user TEXT, note TEXT, confirmed INTEGER DEFAULT 0,
      created_at TEXT
    );
  `);
  return db;
}

const SENSITIVE = ['idNo', 'bank', 'phone'];
function maskPublic(p) {
  // 非授权岗位：脱敏敏感字段
  const out = { ...p };
  if (p.idNo) out.idNo = maskId(p.idNo);
  if (p.bank) out.bank = maskBank(p.bank);
  if (p.phone) out.phone = maskPhone(p.phone);
  return out;
}
function maskId(s) { s = String(s || ''); return s.length > 6 ? s.slice(0, 3) + '****' + s.slice(-4) : '****'; }
function maskBank(s) { s = String(s || ''); return s.length > 8 ? s.slice(0, 4) + ' **** ' + s.slice(-4) : '****'; }
function maskPhone(s) { s = String(s || ''); return s.length >= 7 ? s.slice(0, 3) + '****' + s.slice(-4) : '****'; }

export function upsertProfile(actor, input) {
  if (!canDoAction(actor, 'finance.record')) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可维护人事档案' };
  const db = ensure();
  const exists = db.prepare('SELECT userid FROM hr_profiles WHERE userid=?').get(input.userid);
  const ts = nowSql();
  if (exists) {
    db.prepare('UPDATE hr_profiles SET name=?,role=?,dept=?,employment=?,phone=?,id_no=?,bank=?,note=?,updated_by=?,updated_at=? WHERE userid=?').run(
      input.name || '', input.role || '', input.dept || '', input.employment || 'ACTIVE', input.phone || '', input.idNo || '', input.bank || '', input.note || '', actor.name, ts, input.userid);
  } else {
    db.prepare('INSERT INTO hr_profiles (userid,name,role,dept,employment,phone,id_no,bank,note,updated_by,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      input.userid, input.name || '', input.role || '', input.dept || '', input.employment || 'ACTIVE', input.phone || '', input.idNo || '', input.bank || '', input.note || '', actor.name, ts);
  }
  return { ok: true, message: '人事档案已更新' };
}

/** 查询人员档案：授权岗位全量；他人脱敏 */
export function listProfiles(viewer) {
  const db = ensure();
  const rows = db.prepare('SELECT * FROM hr_profiles ORDER BY dept,name').all();
  const canSensitive = canDoAction(viewer, 'finance.record');
  return rows.map(r => {
    const base = { userid: r.userid, name: r.name, role: r.role, dept: r.dept, employment: r.employment, note: r.note, updated_at: r.updated_at };
    if (canSensitive) return { ...base, phone: r.phone, idNo: r.id_no, bank: r.bank };
    return { ...base, ...maskPublic({ phone: r.phone, idNo: r.id_no, bank: r.bank }) };
  });
}

/** 薪酬结果记录（仅记录，不计算） */
export function addPayRecord(actor, { userid, period, item, amountYuan, note }) {
  if (!canDoAction(actor, 'finance.record')) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员' };
  const db = ensure();
  const id = uid('pay');
  db.prepare('INSERT INTO hr_pay_records (id,userid,period,item,amount_fen,note,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
    id, userid, period || '', item || '', Math.round(Number(amountYuan || 0) * 100), note || '', actor.name, nowSql());
  return { ok: true, id };
}
export function listPayRecords(userid) { const db = ensure(); return userid ? db.prepare('SELECT * FROM hr_pay_records WHERE userid=? ORDER BY created_at DESC').all(userid) : db.prepare('SELECT * FROM hr_pay_records ORDER BY created_at DESC').all(); }

// ---- 固定资产 ----
export function createAsset(actor, input) {
  if (!canDoAction(actor, 'finance.record')) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可登记资产' };
  if (!input.assetNo || !input.name) return { ok: false, code: 'MISSING', message: '资产编号与名称为必填' };
  const db = ensure();
  const dup = db.prepare('SELECT id FROM assets WHERE asset_no=?').get(input.assetNo);
  if (dup) return { ok: false, code: 'DUP_ASSET_NO', message: '资产编号已存在' };
  const id = uid('as');
  db.prepare('INSERT INTO assets (id,asset_no,name,category,model,dept,holder_userid,location,status,value_fen,note,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    id, input.assetNo, input.name, input.category || '', input.model || '', input.dept || '', input.holderUserid || null, input.location || '', input.status || 'IN_STOCK', Math.round(Number(input.valueYuan || 0) * 100), input.note || '', actor.name, nowSql(), nowSql());
  return { ok: true, id, message: `资产已登记 ${input.assetNo}` };
}
export function listAssets() { return ensure().prepare('SELECT * FROM assets ORDER BY created_at DESC').all(); }
export function getAsset(id) { const db = ensure(); const a = db.prepare('SELECT * FROM assets WHERE id=?').get(id); if (!a) return null; a.logs = db.prepare('SELECT * FROM asset_logs WHERE asset_id=? ORDER BY created_at').all(id); return a; }

/** 资产流水：领用/归还/维修/报废，双向登记（from/to + 确认） */
export function assetAction(actor, assetId, { action, toUser, note, confirm }) {
  if (!canDoAction(actor, 'finance.record')) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可登记资产流水' };
  const db = ensure();
  const a = db.prepare('SELECT * FROM assets WHERE id=?').get(assetId);
  if (!a) return { ok: false, code: 'NOT_FOUND', message: '资产不存在' };
  if (!['checkout', 'return', 'repair', 'scrap'].includes(action)) return { ok: false, code: 'BAD_ACTION', message: '非法动作' };
  if (action === 'checkout' && !toUser) return { ok: false, code: 'NO_HOLDER', message: '领用需指定使用人' };
  const id = uid('alg');
  const fromU = a.holder_userid;
  const toU = action === 'checkout' ? toUser : (action === 'return' ? null : a.holder_userid);
  let newStatus = a.status;
  if (action === 'checkout') newStatus = 'IN_USE';
  if (action === 'return') newStatus = 'IN_STOCK';
  if (action === 'repair') newStatus = 'REPAIRING';
  if (action === 'scrap') newStatus = 'SCRAPPED';
  db.prepare('INSERT INTO asset_logs (id,asset_id,action,from_user,to_user,by_user,note,confirmed,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
    id, assetId, action, fromU || null, toU || null, actor.name, note || '', confirm ? 1 : 0, nowSql());
  db.prepare('UPDATE assets SET holder_userid=?, status=?, updated_at=? WHERE id=?').run(toU || null, newStatus, nowSql(), assetId);
  return { ok: true, id, status: newStatus, message: `已登记 ${action}，资产状态 ${newStatus}` };
}


export function deleteAsset(actor, assetId) {
  if (!actor || !['admin','partner'].includes(actor.roleCode || actor.role)) return { ok:false, code:'FORBIDDEN' };
  const id=String(assetId||'').trim(); if(!id) return {ok:false,code:'MISSING_ASSET_ID'};
  const db=ensure(); const a=db.prepare('SELECT id FROM assets WHERE id=?').get(id); if(!a) return {ok:false,code:'NOT_FOUND'};
  db.prepare('DELETE FROM asset_logs WHERE asset_id=?').run(id); db.prepare('DELETE FROM assets WHERE id=?').run(id); return {ok:true,id};
}
export function __resetHrAssetsForTest() {
  const db = ensure();
  db.exec('DELETE FROM hr_profiles; DELETE FROM hr_pay_records; DELETE FROM assets; DELETE FROM asset_logs;');
  return db;
}
