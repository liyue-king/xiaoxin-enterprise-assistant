/**
 * Xiaoxin · CRM 商机管理（对应《完整实施方案》§3 CRM 商机管理规范）
 *
 * 商机八阶段：线索、初步对接、需求确认、方案阶段、商务谈判、合同签订、项目关闭、丢失。
 * 商机主档在 Twenty（name/stage/amount/closeDate/company）；Twenty 缺「行业/来源/联系人」字段，
 * 这里补充存 data/crm.json（按 opportunityId），并记录跟进历史，不改 Twenty schema。
 *
 * 权限（§3.5）：业务合伙人/管理员看完整商机（含预估金额）；其他岗位仅看分配给自己的，
 * 不可看预估金额（由 authz 输出裁剪兜底）。
 */
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getDb } from './conv/db.js';
import {
  findCompanies,
  createCompany,
  findOpportunitiesRaw,
  createOpportunityRecord,
  updateOpportunityStageRecord,
} from './repo.js';
import { canDoAction, canReadField } from './authz.js';
import { canSeeOpportunity, objectAdminUserForOpportunity } from './collab/visibility.js';
import { resolveCompany } from './state.js';
import { resolveOccurrencesForActivity } from './reminders/occurrence.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', 'data');
const TEST_MODE = Boolean(process.env.NODE_TEST_CONTEXT);
const LEGACY_STORE_PATH = process.env.CRM_LEGACY_STORE_PATH
  || (TEST_MODE ? join(DATA_DIR, `crm.test.${process.pid}.json`) : join(DATA_DIR, 'crm.json'));

let schemaEnsured = false;
let legacyMigrationChecked = false;

export function ensureCrmSchema() {
  const db = getDb();
  if (!schemaEnsured) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS crm_opportunity_meta (
        opportunity_id TEXT PRIMARY KEY,
        meta_json TEXT NOT NULL,
        operation_key TEXT UNIQUE,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crm_opportunity_meta_operation_key
        ON crm_opportunity_meta(operation_key);
      CREATE TABLE IF NOT EXISTS crm_followups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        opportunity_id TEXT NOT NULL,
        request_id TEXT,
        at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crm_followups_opportunity
        ON crm_followups(opportunity_id, id);
      CREATE TABLE IF NOT EXISTS crm_migrations (
        migration_key TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const followupColumns = db.prepare('PRAGMA table_info(crm_followups)').all();
    if (!followupColumns.some((column) => column.name === 'request_id')) {
      db.exec('ALTER TABLE crm_followups ADD COLUMN request_id TEXT');
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_followups_request
        ON crm_followups(opportunity_id, request_id)
        WHERE request_id IS NOT NULL;
    `);
    schemaEnsured = true;
  }
  if (!legacyMigrationChecked) {
    if (!TEST_MODE && existsSync(LEGACY_STORE_PATH)) migrateLegacyStore(db, LEGACY_STORE_PATH);
    legacyMigrationChecked = true;
  }
  return db;
}

function migrateLegacyStore(db, path) {
  let legacy;
  try {
    legacy = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return;
  }
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const applied = db.prepare(
      "SELECT 1 FROM crm_migrations WHERE migration_key='legacy_crm_json_v1'",
    ).get();
    if (applied) {
      db.exec('COMMIT');
      return;
    }
    const insertMeta = db.prepare(`
      INSERT OR IGNORE INTO crm_opportunity_meta
        (opportunity_id, meta_json, operation_key, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const [opportunityId, meta] of Object.entries(legacy?.meta || {})) {
      insertMeta.run(
        String(opportunityId),
        JSON.stringify(meta && typeof meta === 'object' ? meta : {}),
        meta?.operationKey == null ? null : String(meta.operationKey),
        now,
      );
    }
    const insertFollowup = db.prepare(`
      INSERT INTO crm_followups(opportunity_id, at, created_by, text)
      VALUES (?, ?, ?, ?)
    `);
    for (const [opportunityId, followups] of Object.entries(legacy?.followups || {})) {
      for (const followup of Array.isArray(followups) ? followups : []) {
        insertFollowup.run(
          String(opportunityId),
          String(followup?.at || now),
          String(followup?.by || ''),
          String(followup?.text || ''),
        );
      }
    }
    db.prepare(
      'INSERT INTO crm_migrations(migration_key, applied_at) VALUES (?, ?)',
    ).run('legacy_crm_json_v1', now);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

function readMeta(opportunityId) {
  const row = ensureCrmSchema().prepare(
    'SELECT meta_json FROM crm_opportunity_meta WHERE opportunity_id=?',
  ).get(String(opportunityId || ''));
  if (!row) return {};
  try {
    return JSON.parse(row.meta_json || '{}');
  } catch {
    return {};
  }
}

function saveMeta(opportunityId, meta) {
  ensureCrmSchema().prepare(`
    INSERT INTO crm_opportunity_meta(opportunity_id, meta_json, operation_key, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(opportunity_id) DO UPDATE SET
      meta_json=excluded.meta_json,
      operation_key=excluded.operation_key,
      updated_at=excluded.updated_at
  `).run(
    String(opportunityId),
    JSON.stringify(meta || {}),
    meta?.operationKey == null ? null : String(meta.operationKey),
    new Date().toISOString(),
  );
}

export function __resetCrmForTest() {
  const db = ensureCrmSchema();
  db.exec('DELETE FROM crm_followups; DELETE FROM crm_opportunity_meta; DELETE FROM crm_migrations;');
  legacyMigrationChecked = true;
}

export const STAGES_CN = {
  LEAD: '线索', CONTACTED: '初步对接', QUALIFIED: '需求确认', PROPOSAL: '方案阶段',
  NEGOTIATION: '商务谈判', SIGNED: '合同签订', CLOSED: '项目关闭', LOST: '丢失',
};
export const STAGE_CODE = Object.fromEntries(Object.entries(STAGES_CN).map(([k, v]) => [v, k]));

/**
 * 新增商机（§3.2）。
 * @param input { customer, name?, industry, contact, source, amountYuan, closeDate, stage? }
 */
export async function createOpportunity(user, input) {  if (!canDoAction(user, 'opportunity.manage')) {
    return { ok: false, message: '⛔ 只有业务/合伙人/管理员可新增商机。' };
  }
  if (!input.customer || !String(input.customer).trim()) {
    return { ok: false, message: '⛔ 缺少客户名称。' };
  }
  // 客户消歧
  const candidates = await findCompanies(input.customer);
  const resolved = resolveCompany(candidates, input.customer);
  if (resolved.kind === 'ambiguous') {
    return {
      ok: false,
      code: 'AMBIGUOUS_COMPANY',
      message: `⚠️ 找到 ${resolved.candidates.length} 个相似客户，请说明：\n` + resolved.candidates.map((c, i) => `${i + 1}. ${c.name}`).join('\n'),
    };
  }
  let company = resolved.kind === 'unique' ? resolved.company : null;
  if (!company) {
    try {
      company = await createCompany(String(input.customer).trim());
    } catch (e) {
      company = null;
    }
  }
  const stage = input.stage && STAGE_CODE[input.stage] ? STAGE_CODE[input.stage] : 'LEAD';
  const name = (input.name && String(input.name).trim()) || `${input.customer}-商机`;
  // operationKey 幂等：同 key 已建过则回放，不再调用远端创建
  if (input.operationKey) {
    const hit = findOpportunityByOperationKey(input.operationKey);
    if (hit.found) {
      return {
        ok: true,
        replayed: true,
        operationKey: String(input.operationKey),
        opportunity: { id: hit.opportunityId, name: hit.name || name },
        message: `♻️ 已回放商机 ${hit.name || name}`,
      };
    }
  }

  const opp = await createOpportunityRecord({
    name,
    stage,
    amountYuan: input.amountYuan,
    closeDate: input.closeDate,
    companyId: company?.id,
  });

  saveMeta(opp.id, {
    industry: input.industry || '',
    source: input.source || '',
    contact: input.contact || '',
    createdBy: user.name,
    createdAt: new Date().toISOString(),
    ...(input.operationKey ? { operationKey: String(input.operationKey), name } : {}),
  });

  return {
    ok: true,
    opportunity: opp,
    message:
      `✅ 商机已创建\n\n**${opp.name}**\n客户：${company?.name || input.customer}｜阶段：${STAGES_CN[opp.stage] || opp.stage}` +
      (input.industry ? `\n行业：${input.industry}` : '') +
      (input.source ? `｜来源：${input.source}` : '') +
      (input.contact ? `\n联系人：${input.contact}` : '') +
      (input.amountYuan ? `\n预估金额：${(Number(input.amountYuan) / 10000).toFixed(1)} 万` : '') +
      (input.closeDate ? `｜预计落地：${String(input.closeDate).slice(0, 10)}` : ''),
  };
}

/** 记录跟进（§3：业务负责更新商机状态/跟进） */
export function findOpportunityByOperationKey(operationKey) {
  const key = String(operationKey || '');
  const row = ensureCrmSchema().prepare(
    'SELECT opportunity_id, meta_json FROM crm_opportunity_meta WHERE operation_key=?',
  ).get(key);
  if (!row) return { found: false };
  try {
    const meta = JSON.parse(row.meta_json || '{}');
    return { found: true, opportunityId: row.opportunity_id, name: meta.name || null };
  } catch {
    return { found: true, opportunityId: row.opportunity_id, name: null };
  }
}

export function addFollowup(user, opp, text, options = {}) {
  const effectiveUser = objectAdminUserForOpportunity(user, opp);
  if (!canDoAction(effectiveUser, 'opportunity.manage')) {
    return { ok: false, message: '⛔ 只有业务/合伙人/管理员可记录跟进。' };
  }
  if (!opp || !opp.id || !canSeeOpportunity(user, opp)) {
    return { ok: false, code: 'FORBIDDEN', message: '⛔ 无权更新该商机。' };
  }
  const t = String(text || '').trim();
  if (!t) return { ok: false, message: '跟进内容为空。' };
  const db = ensureCrmSchema();
  const opportunityId = String(opp.id);
  const requestId = String(options?.requestId || '').trim() || null;
  if (requestId) {
    const existing = db.prepare(`
      SELECT at, created_by AS "by", text
      FROM crm_followups
      WHERE opportunity_id=? AND request_id=?
    `).get(opportunityId, requestId);
    if (existing && options?.contactEvidence === true) {
      try {
        resolveOccurrencesForActivity({
          entityType: 'opportunity',
          entityId: opportunityId,
          occurredAt: existing.at,
          evidence: {
            followupRequestId: requestId,
            replay: true,
            contactEvidence: true,
          },
          resolvedBy: user?.userid || 'system:crm-followup',
        });
      } catch { /* reminder resolution cannot hide the follow-up result */ }
      return { ok: true, replayed: true, record: existing, message: '该跟进已记录（幂等重放）' };
    }
  }
  const at = new Date().toISOString();
  try {
    db.prepare(`
      INSERT INTO crm_followups(opportunity_id, request_id, at, created_by, text)
      VALUES (?, ?, ?, ?, ?)
    `).run(opportunityId, requestId, at, String(user.name || user.userid || ''), t);
  } catch (error) {
    if (!requestId || !/UNIQUE constraint failed/i.test(String(error?.message || error))) throw error;
    const existing = db.prepare(`
      SELECT at, created_by AS "by", text
      FROM crm_followups
      WHERE opportunity_id=? AND request_id=?
    `).get(opportunityId, requestId);
    if (existing && options?.contactEvidence === true) {
      try {
        resolveOccurrencesForActivity({
          entityType: 'opportunity',
          entityId: opportunityId,
          occurredAt: existing.at,
          evidence: {
            followupRequestId: requestId,
            replay: true,
            contactEvidence: true,
          },
          resolvedBy: user?.userid || 'system:crm-followup',
        });
      } catch { /* reminder resolution cannot hide the follow-up result */ }
    }
    return { ok: true, replayed: true, record: existing, message: '该跟进已记录（幂等重放）' };
  }
  if (options?.contactEvidence === true) {
    try {
      resolveOccurrencesForActivity({
        entityType: 'opportunity',
        entityId: opportunityId,
        occurredAt: at,
        evidence: {
          followupRequestId: requestId,
          followupText: t.slice(0, 400),
          contactEvidence: true,
        },
        resolvedBy: user?.userid || 'system:crm-followup',
      });
    } catch { /* reminder resolution cannot hide the follow-up result */ }
  }
  return { ok: true, requestId, record: { at, by: user.name, text: t }, message: `✅ 已记录跟进：${t}` };
}

/** 只读：某商机的跟进记录（供自动测试/详情页使用） */
export function listFollowups(opportunityId) {
  return ensureCrmSchema().prepare(`
    SELECT at, created_by AS "by", text
    FROM crm_followups
    WHERE opportunity_id=?
    ORDER BY id ASC
  `).all(String(opportunityId || ''));
}

/** 商机阶段变更（业务） */
export async function changeStage(user, keyword, stageCn) {
  const code = STAGE_CODE[stageCn];
  if (!code) return { ok: false, message: `不认识商机阶段「${stageCn}」。可选：${Object.values(STAGES_CN).join('、')}` };
  const list = await findOpportunitiesRaw(keyword);
  if (!list.length) return { ok: false, message: `没找到匹配「${keyword}」的商机。` };
  if (list.length > 1) {
    return { ok: false, message: `匹配到 ${list.length} 个商机，请说得更具体：\n` + list.map((o, i) => `${i + 1}. ${o.name}（${o.company?.name || '-'}）`).join('\n') };
  }
  const o = list[0];
  const effectiveUser = objectAdminUserForOpportunity(user, o);
  if (!canDoAction(effectiveUser, 'opportunity.manage')) {
    return { ok: false, message: '⛔ 只有业务/合伙人/管理员可改商机阶段。' };
  }
  await updateOpportunityStageRecord(o.id, code);
  // 状态变更时提示商务准备（§3.3）
  const hint = ['PROPOSAL', 'NEGOTIATION'].includes(code) ? '\n📢 已提示商务专员商务专员示例准备标书/报价相关工作。' : '';
  return { ok: true, message: `✅ 商机阶段已更新\n**${o.name}**\n→ ${stageCn}${hint}` };
}

/** 渲染商机卡（含跟进、金额按权限） */
export function renderOpportunity(user, opp) {
  const meta = readMeta(opp.id);
  const fus = listFollowups(opp.id);
  const showAmount = canReadField(objectAdminUserForOpportunity(user, opp), 'opportunity.amount');
  const lines = [
    `**${opp.name}**（${STAGES_CN[opp.stage] || opp.stage}）`,
    `客户：${opp.company?.name || '-'}` + (meta.industry ? `｜行业：${meta.industry}` : '') + (meta.source ? `｜来源：${meta.source}` : ''),
  ];
  if (meta.contact) lines.push(`联系人：${meta.contact}`);
  if (showAmount) {
    const y = opp.amount?.amountMicros ? Number(opp.amount.amountMicros) / 1_000_000 : null;
    lines.push(`预估金额：${y != null ? (y / 10000).toFixed(1) + ' 万' : '未填'}` + (opp.closeDate ? `｜预计落地：${String(opp.closeDate).slice(0, 10)}` : ''));
  } else {
    lines.push('预估金额：**按岗位权限已隐藏**');
  }
  if (fus.length) {
    lines.push(`最近跟进（${fus.length}）：`);
    fus.slice(-3).forEach((f) => lines.push(`· ${f.at.slice(0, 10)} ${f.by}：${f.text}`));
  }
  return lines.join('\n');
}
