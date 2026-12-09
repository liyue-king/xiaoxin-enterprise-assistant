/**
 * 商机阶段历史 + 商业漏斗统计（V2 说明 §6）——数据层 + 业务服务层。
 *
 * 模型：
 *   · 商机主档在 Twenty（repo.listOpportunitiesRaw 返回 {id,name,stage,amount,closeDate,company}）。
 *   · 本系统补充两张表（见 schema.js）：
 *       crm_stage_history —— 阶段流转权威轨迹（from_stage→to_stage）。
 *       crm_opp_meta      —— 补充字段（归属客户 customer_id / 缺金额 amount_fen /
 *                            创建业务日期 created_business_date，用于批次转化分母）。
 *
 * 【金额单位换算依据】
 *   Twelve/Twenty opportunity.amount.amountMicros 是「元 × 1_000_000」（百万分之一元）。
 *   证据：本仓库 repo.createOpportunityRecord 写入时 `amountMicros = Math.round(amountYuan * 1_000_000)`；
 *   crm.renderOpportunity 读取时 `元 = Number(amountMicros) / 1_000_000`。两处互相印证。
 *   而业务约定金额统一用「分」整数（financeLedger: 元 = 分/100）。
 *   故换算： fen = amountMicros / 10_000   （1 元 = 1_000_000 micros = 100 分 → 1 分 = 10_000 micros）。
 *   下面 `microsToFen()` 即按此换算，取整避免浮点。
 *   注意：`amountFen` 字段都是「分」整数；缺金额（amountMicros 为空/0）时 amountFen 计入 amountMissing 统计。
 *
 * 约定：
 *   · 统一返回 {ok:true,...} 或 {ok:false,code,message}（与本目录 customers.js/financeLedger.js 一致）。
 *   · 金额可见性：user 无 opportunity.amount 读权限（canReadField(user,'opportunity.amount') 为否）时，
 *     所有 amountFen 置 null 并标 amountHidden:true，但 count 仍照常返回。
 *   · 授权过滤：非 admin/合伙人 仅统计自己 owner 的商机。
 *     本系统商机 owner 缺失（Twenty 未接入 workspaceMember 映射），退化为：
 *     经 crm_opp_meta.customer_id → cust_customers.owner_userid 判断归属；
 *     若该商机无 meta/customer 归属信息，则保守地不额外过滤但在返回里注明 ownerFilter:'degraded'。
 *   · 汇总（totals）与明细（stages）用同一过滤后的集合，保证一致。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { canReadField } from '../authz.js';
import { listOpportunitiesRaw } from '../repo.js';
import { STAGES_CN } from '../crm.js';
import { canSeeOpportunity } from './visibility.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message) => ({ ok: false, code, message });

const STAGE_CODES = Object.keys(STAGES_CN);
const STAGE_SET = new Set(STAGE_CODES);
// 在谈阶段：排除已成交/已关闭/已丢失
const OPEN_STAGES = STAGE_CODES.filter((s) => !['SIGNED', 'CLOSED', 'LOST'].includes(s));

function ensure() {
  return ensureCollab();
}

/** Twenty amountMicros → 分（1 分 = 10_000 micros）。返回整数或 null。 */
function microsToFen(micros) {
  if (micros == null) return null;
  const n = Number(micros);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n / 10_000);
}

function isGlobalRole(user) {
  return !!user && (user.level >= 100 || user.roleCode === 'admin' || user.roleCode === 'partner');
}

// ------------------------------------------------------------------
// 阶段历史
// ------------------------------------------------------------------
/**
 * 记录一条阶段变更。
 * @returns {ok:true,id} | {ok:false,code:'BAD_STAGE'}
 */
export function recordStageChange(user, { opportunityId, fromStage, toStage, actionId, note } = {}) {
  // 旧建档路径曾写入 NEW。LEAD 是当前唯一合法起始阶段，
  // 历史记录和恢复任务都把 NEW 归一到 LEAD，避免远端已变更后误报 UNKNOWN。
  const normalizedFromStage = String(fromStage || '').toUpperCase() === 'NEW' ? 'LEAD' : fromStage;
  // fromStage 可为空（首次进入漏斗）；但若提供必须合法
  if (normalizedFromStage != null && normalizedFromStage !== '' && !STAGE_SET.has(normalizedFromStage)) {
    return fail('BAD_STAGE', `非法来源阶段：${fromStage}`);
  }
  if (!toStage || !STAGE_SET.has(toStage)) {
    return fail('BAD_STAGE', `非法目标阶段：${toStage}`);
  }
  const db = ensure();
  const id = uid('sh');
  db.prepare(`INSERT INTO crm_stage_history
    (id,opportunity_id,from_stage,to_stage,changed_at,actor_userid,actor_name,action_id,note)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    id,
    String(opportunityId || ''),
    normalizedFromStage == null || normalizedFromStage === '' ? null : String(normalizedFromStage),
    String(toStage),
    nowSql(),
    user?.userid || null,
    user?.name || null,
    actionId == null || actionId === '' ? null : String(actionId),
    note == null ? null : String(note),
  );
  return ok({ id });
}

/** 按 changed_at 升序取某商机的阶段历史。 */
export function getOpportunityHistory(opportunityId) {
  const db = ensure();
  const rows = db.prepare(
    'SELECT * FROM crm_stage_history WHERE opportunity_id=? ORDER BY changed_at ASC, rowid ASC',
  ).all(String(opportunityId || ''));
  return rows.map((r) => ({
    fromStage: r.from_stage,
    toStage: r.to_stage,
    changedAt: r.changed_at,
    actorName: r.actor_name,
    note: r.note,
  }));
}

// ------------------------------------------------------------------
// 商机补充字段（sidecar）
// ------------------------------------------------------------------
/** 插入或更新 crm_opp_meta。只覆盖传入的字段，未传保留原值。 */
export function upsertOppMeta(user, { opportunityId, customerId, amountFen, currency, createdBusinessDate } = {}) {
  const db = ensure();
  const oid = String(opportunityId || '');
  if (!oid) return fail('NO_OPPORTUNITY', '缺少商机ID');

  const existing = db.prepare('SELECT * FROM crm_opp_meta WHERE opportunity_id=?').get(oid);
  if (existing) {
    const next = {
      customer_id: customerId === undefined ? existing.customer_id : (customerId == null ? null : String(customerId)),
      amount_fen: amountFen === undefined ? existing.amount_fen : (amountFen == null ? null : Math.round(Number(amountFen))),
      currency: currency === undefined ? existing.currency : (currency == null ? 'CNY' : String(currency)),
      created_business_date: createdBusinessDate === undefined
        ? existing.created_business_date
        : (createdBusinessDate == null || createdBusinessDate === '' ? null : String(createdBusinessDate)),
    };
    db.prepare(`UPDATE crm_opp_meta SET customer_id=?, amount_fen=?, currency=?, created_business_date=? WHERE opportunity_id=?`)
      .run(next.customer_id, next.amount_fen, next.currency, next.created_business_date, oid);
  } else {
    db.prepare(`INSERT INTO crm_opp_meta
      (opportunity_id, customer_id, amount_fen, currency, created_business_date)
      VALUES (?,?,?,?,?)`).run(
      oid,
      customerId == null || customerId === '' ? null : String(customerId),
      amountFen == null ? null : Math.round(Number(amountFen)),
      currency == null || currency === '' ? 'CNY' : String(currency),
      createdBusinessDate == null || createdBusinessDate === '' ? null : String(createdBusinessDate),
    );
  }
  return ok({});
}

function metaOf(opportunityId) {
  const db = ensure();
  return db.prepare('SELECT * FROM crm_opp_meta WHERE opportunity_id=?').get(String(opportunityId || '')) || null;
}
// 导出给 API 层做商机详情可见性校验与金额口径统一
export { metaOf };

// ------------------------------------------------------------------
// 授权过滤（owner）——商机 owner 缺失时退化为经客户 owner 判断
// ------------------------------------------------------------------
/**
 * 判断某商机对 user 是否可见。
 * admin/合伙人：全可见。其他：owner 判断。
 * owner 来源（按优先级）：crm_opp_meta.customer_id → cust_customers.owner_userid。
 * 若商机无归属信息（无 meta 或无 customer/owner），非全局角色也可见但由调用方标记 degraded。
 * @returns {{visible:boolean, hasOwnerInfo:boolean}}
 */
function visibilityOf(user, opp, meta) {
  if (isGlobalRole(user)) return { visible: true, hasOwnerInfo: true };
  // F04：统一可见范围口径——若该商机有本地档案/成员归属，则严格按成员判定（不可见即拒绝）。
  try {
    const db0 = ensure();
    const prof = db0.prepare('SELECT local_id FROM opportunity_profiles WHERE twenty_id=?').get(String(opp.id))
      || db0.prepare('SELECT local_id FROM opportunity_profiles WHERE local_id=?').get(String(opp.id))
      || db0.prepare('SELECT local_id FROM opportunity_profiles WHERE number=?').get(String(opp.id));
    if (prof) {
      const pm = db0.prepare('SELECT maintenance_owner_userid, decision_owner_userid FROM opportunity_profiles WHERE local_id=?').get(String(prof.local_id));
      const hasMember = db0.prepare("SELECT 1 FROM opportunity_members WHERE opportunity_id=? LIMIT 1").get(String(prof.local_id));
      if (hasMember || pm?.maintenance_owner_userid || pm?.decision_owner_userid) {
        return { visible: canSeeOpportunity(user, opp), hasOwnerInfo: true };
      }
    }
  } catch { /* 退化到下方客户 owner 逻辑 */ }

  const db = ensure();
  let owner = null;
  let hasOwnerInfo = false;
  if (meta && meta.customer_id) {
    const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(meta.customer_id);
    if (cust) {
      hasOwnerInfo = true;
      owner = cust.owner_userid || null;
    }
  }
  if (!hasOwnerInfo) {
    // 完全无归属信息：无法按 owner 过滤，保守放行并标记降级（由 caller 汇总 degraded）
    return { visible: true, hasOwnerInfo: false };
  }
  if (!owner) return { visible: false, hasOwnerInfo: true };
  return { visible: owner === user.userid || owner === user.name, hasOwnerInfo: true };
}

// ------------------------------------------------------------------
// 漏斗快照
// ------------------------------------------------------------------
/**
 * @param user  { userid,name,roleCode,level }
 * @param opts  { mode:'snapshot'|'cohort', createdFrom?, createdTo?, observeDate?, ownerUserid?, currency? }
 */
export async function funnelSnapshot(user, opts = {}) {
  const mode = opts.mode === 'cohort' ? 'cohort' : 'snapshot';
  const amountVisible = canReadField(user, 'opportunity.amount');

  // 全量商机（同一数据源，供 snapshot / cohort 复用）
  let opps = [];
  try {
    opps = await listOpportunitiesRaw({ limit: 500 });
  } catch {
    opps = [];
  }
  // 过滤 currency（可选）
  if (opts.currency) {
    opps = opps.filter((o) => {
      const c = o.amount?.currencyCode || metaOf(o.id)?.currency || 'CNY';
      return c === opts.currency;
    });
  }
  // ownerUserid 显式过滤（可选，优先于内部授权过滤逻辑）
  const filterNote = { mode, ownerUserid: opts.ownerUserid || null, currency: opts.currency || null };

  if (mode === 'snapshot') {
    return snapshot(user, opps, { amountVisible, filter: filterNote, ownerUserid: opts.ownerUserid });
  }
  return cohort(user, opps, {
    amountVisible,
    createdFrom: opts.createdFrom,
    createdTo: opts.createdTo,
    observeDate: opts.observeDate,
    ownerUserid: opts.ownerUserid,
  });
}

/** 计算单商机金额（分）：优先 meta.amount_fen，否则 Twenty amountMicros 换算。 */
function amountFenOf(opp, meta) {
  if (meta && meta.amount_fen != null) return Number(meta.amount_fen);
  return microsToFen(opp.amount?.amountMicros);
}
// 导出给 API 层统一金额口径与可见性判定
export { visibilityOf, amountFenOf };

// 仅供销售分析（salesAnalytics.js）复用：在谈阶段集合。不改动上方任何现有行为。
export { OPEN_STAGES };

function snapshot(user, opps, { amountVisible, filter, ownerUserid }) {
  const db = ensure();
  let degradedOwner = false;

  // 统一过滤（汇总与明细同一集合）
  const visible = [];
  for (const opp of opps) {
    const meta = metaOf(opp.id);
    // 显式 ownerUserid 过滤：经客户 owner 判断
    if (ownerUserid) {
      let owner = null;
      if (meta && meta.customer_id) {
        const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(meta.customer_id);
        owner = cust?.owner_userid || null;
      }
      if (!(owner === ownerUserid)) continue;
    }
    const vis = visibilityOf(user, opp, meta);
    if (!vis.visible) continue;
    if (!vis.hasOwnerInfo) degradedOwner = true;
    visible.push({ opp, meta });
  }

  const stages = OPEN_STAGES.map((stage) => ({
    stage,
    stageName: STAGES_CN[stage],
    count: 0,
    amountFen: 0,
    amountMissing: 0,
  }));
  const byStage = new Map(stages.map((s) => [s.stage, s]));
  let wonCount = 0;
  let wonAmount = 0;
  let lostCount = 0;
  let lostAmount = 0;
  let totalCount = 0;

  for (const { opp, meta } of visible) {
    const stage = opp.stage;
    const fen = amountFenOf(opp, meta);
    const hasAmount = fen != null && fen > 0;
    if (OPEN_STAGES.includes(stage)) {
      const s = byStage.get(stage);
      s.count += 1;
      if (hasAmount) s.amountFen += fen;
      else s.amountMissing += 1;
      totalCount += 1;
    } else if (stage === 'SIGNED') {
      wonCount += 1;
      if (hasAmount) wonAmount += fen;
    } else if (stage === 'LOST') {
      lostCount += 1;
      if (hasAmount) lostAmount += fen;
    }
    // CLOSED（项目关闭）不出现在管道/成交/丢单明细里
  }

  let totalAmountFen = 0;
  let totalMissing = 0;
  for (const s of stages) {
    totalAmountFen += s.amountFen;
    totalMissing += s.amountMissing;
  }

  // 金额可见性：无权限 → 所有 amountFen 置 null
  if (!amountVisible) {
    for (const s of stages) s.amountFen = null;
  }

  const out = {
    mode: 'snapshot',
    dataTime: nowSql(),
    stages,
    totals: {
      count: totalCount,
      amountFen: amountVisible ? totalAmountFen : null,
      missingCount: totalMissing,
    },
    won: { count: wonCount, amountFen: amountVisible ? wonAmount : null },
    lost: { count: lostCount, amountFen: amountVisible ? lostAmount : null },
    filter,
  };
  if (!amountVisible) out.amountHidden = true;
  if (degradedOwner) out.ownerFilter = 'degraded';
  return out;
}

function cohort(user, opps, { amountVisible, createdFrom, createdTo, observeDate, ownerUserid }) {
  const db = ensure();
  const fromTs = createdFrom ? Date.parse(String(createdFrom)) : null;
  const toTs = createdTo ? Date.parse(String(createdTo)) : null;
  const observeTs = observeDate ? Date.parse(String(observeDate)) : Date.now();

  let degradedOwner = false;

  // 候选：按 created 窗口（meta.created_business_date 或退化 opp.updatedAt/closeDate 均不可靠，
  // 这里只用 meta.created_business_date，缺失则视为无法归入批次）
  const inCohort = [];
  let anyCreatedDate = false;
  for (const opp of opps) {
    const meta = metaOf(opp.id);
    // owner 过滤（与 snapshot 同一逻辑）
    if (ownerUserid) {
      let owner = null;
      if (meta && meta.customer_id) {
        const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(meta.customer_id);
        owner = cust?.owner_userid || null;
      }
      if (!(owner === ownerUserid)) continue;
    }
    const vis = visibilityOf(user, opp, meta);
    if (!vis.visible) continue;
    if (!vis.hasOwnerInfo) degradedOwner = true;

    const cbd = meta?.created_business_date ? Date.parse(meta.created_business_date) : null;
    if (cbd != null && Number.isFinite(cbd)) {
      anyCreatedDate = true;
      const afterFrom = fromTs == null || cbd >= fromTs;
      const beforeTo = toTs == null || cbd <= toTs;
      if (afterFrom && beforeTo) inCohort.push({ opp, meta });
    } else {
      // 无创建日期：仍纳入候选但无法计入分母（分母只用有日期的）
      inCohort.push({ opp, meta, _noDate: true });
    }
  }

  const denominator = inCohort.filter((x) => !x._noDate).length;

  // 历史不足判定：整库都无创建日期 → 直接 insufficient
  if (!anyCreatedDate) {
    return {
      mode: 'cohort',
      insufficient: true,
      denominator: 0,
      stages: [],
      observeDate: observeDate || null,
      coverageNote: '历史不足：缺少商机创建业务日期（crm_opp_meta.created_business_date），无法构建批次分母。',
      filter: { mode: 'cohort', ownerUserid: ownerUserid || null },
    };
  }

  // 对每个阶段统计「截至 observeDate 曾到达」的去重商机数（依据 history.to_stage 去重）
  // 分母内的商机集合
  const denomIds = new Set(inCohort.filter((x) => !x._noDate).map((x) => x.opp.id));

  const stages = STAGE_CODES.map((stage) => ({ stage, stageName: STAGES_CN[stage], reached: 0, rate: null }));

  for (const s of stages) {
    const reachedIds = new Set();
    // 依据历史 to_stage（去重）
    for (const oid of denomIds) {
      const hist = db.prepare(
        'SELECT * FROM crm_stage_history WHERE opportunity_id=? ORDER BY changed_at ASC',
      ).all(oid);
      let everReached = false;
      for (const h of hist) {
        const t = Date.parse(h.changed_at);
        if (observeTs != null && Number.isFinite(t) && t > observeTs) continue; // 观察日之后的不算
        if (h.to_stage === s.stage) { everReached = true; break; }
      }
      if (everReached) { reachedIds.add(oid); continue; }
      // 无该阶段历史的，退化：若当前快照该商机正处于该阶段也算到达
      const opp = opps.find((o) => o.id === oid);
      if (opp && opp.stage === s.stage) reachedIds.add(oid);
    }
    s.reached = reachedIds.size;
    s.rate = denominator > 0 ? reachedIds.size / denominator : null;
    if (denominator === 0) s.noSample = true;
  }

  const out = {
    mode: 'cohort',
    denominator,
    stages,
    observeDate: observeDate || null,
    coverageNote: degradedOwner
      ? '部分商机缺少归属客户/owner 信息，owner 过滤已降级。到达率依据 crm_stage_history 的 to_stage 去重；无历史的退化按当前快照计入。'
      : '到达率依据 crm_stage_history 的 to_stage 去重；无历史的退化按当前快照计入。',
    filter: { mode: 'cohort', ownerUserid: ownerUserid || null },
  };
  if (denominator === 0) out.noSample = true;
  if (!amountVisible) out.amountHidden = true;
  return out;
}

// ------------------------------------------------------------------
// 客户 → 商机列表（经 crm_opp_meta.customer_id 关联）
// ------------------------------------------------------------------
export async function customerOpportunities(user, customerId) {
  const db = ensure();
  const cid = String(customerId || '');
  const metaRows = db.prepare('SELECT * FROM crm_opp_meta WHERE customer_id=?').all(cid);
  const metaById = new Map(metaRows.map((m) => [m.opportunity_id, m]));

  let opps = [];
  try {
    opps = await listOpportunitiesRaw({ limit: 500 });
  } catch {
    opps = [];
  }
  const amountVisible = canReadField(user, 'opportunity.amount');

  const items = [];
  for (const opp of opps) {
    const meta = metaById.get(opp.id);
    if (!meta) continue; // 非该客户商机
    const vis = visibilityOf(user, opp, meta);
    if (!vis.visible) continue;
    const fen = amountFenOf(opp, meta);
    items.push({
      id: opp.id,
      name: opp.name,
      stage: opp.stage,
      stageName: STAGES_CN[opp.stage] || opp.stage,
      amountFen: amountVisible ? fen : null,
    });
  }
  const out = { ok: true, items };
  if (!amountVisible) out.amountHidden = true;
  return out;
}

// ------------------------------------------------------------------
// 测试用：清空漏斗相关表
// ------------------------------------------------------------------
export function __resetFunnelForTest() {
  const db = ensure();
  db.exec('DELETE FROM crm_stage_history; DELETE FROM crm_opp_meta;');
  return db;
}
