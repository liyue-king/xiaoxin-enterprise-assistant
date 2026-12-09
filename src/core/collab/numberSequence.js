/**
 * 七位编号事务发号服务（任务书 §3，验收 N01-N06）
 *
 * 编号格式 CC+YY+NNN（如 0126001）= 类别码2位 + 年份2位 + 当年该类第NNN号。
 * 规则（不可违反）：
 *   · 字符串保存、保留前导零，绝不转整数。
 *   · 流水按【类别码 + 完整公历年份】独立从 001 递增；年份取亚洲/上海时区业务日期。
 *   · 同一 requestId 重试返回同一个号（幂等），不重复增加流水。
 *   · 同一 SQLite 短事务（BEGIN IMMEDIATE）：查幂等 → 递增序列 → 检查 999 上限 → 插号+本地占位 → 提交。
 *   · 999 越界返回 NUMBER_RANGE_EXHAUSTED，禁止扩位/回绕/自动换类别。
 *   · 禁止 MAX()+1 / 内存计数 / JSON 计数。
 *   · 发号事务内不等 Twenty/LLM 网络请求。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { categoryCodeOfBusinessType, isValidCategoryCode } from './businessTypes.js';

// ------------------------------------------------------------------
// 类别字典（草案，待业务确认；不得暗改）
// ------------------------------------------------------------------
export const CATEGORIES = Object.freeze({
  VISION: '01',      // 工业视觉
  SOP_AI: '02',      // SOP智能化
  DASHBOARD: '03',   // 数据看板
  AGV: '04',         // AGV与物流自动化
  SMART_PARK: '05',  // 智慧园区
  AI_VISION: '06',   // AI视觉专项（待确认是否并入01）
});

// 反查：类别码 → 业务类型键
export const CODE_TO_CATEGORY = Object.freeze(
  Object.fromEntries(Object.entries(CATEGORIES).map(([k, v]) => [v, k])),
);

// 合法类别码集合
const VALID_CODES = new Set(Object.values(CATEGORIES));

// 受控中文别名 → 类别码（业务口径）。
// 只映射明确受控的别名；未命中的中文类别一律返回 null（再询问），绝不默认猜 01。
export const CATEGORY_ALIASES = Object.freeze({
  工业视觉: '01',
  SOP智能化: '02',
  SOP: '02',
  数据看板: '03',
  AGV与物流: '04',
  AGV: '04',
  智慧园区: '05',
  AI视觉: '06',
  AI智慧视觉: '06',
  SOP视觉AI识别: '02',
});

function categoryAliasKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\s\u3000_-]+/g, '')
    .toUpperCase();
}

const CATEGORY_ALIAS_KEYS = Object.freeze(
  Object.fromEntries(Object.entries(CATEGORY_ALIASES).map(([key, value]) => [categoryAliasKey(key), value])),
);

/**
 * 由业务类型映射类别码；未识别 → null（绝不默认 01）。
 * 依次尝试：英文规范键（VISION/SOP_AI/…，大小写不敏感）→ 合法两位类别码 → 受控中文别名。
 * @param {string} businessType
 * @returns {string|null}
 */
export function categoryCodeOf(businessType) {
  if (businessType == null) return null;
  const raw = String(businessType).trim();
  if (!raw) return null;
  const key = raw.toUpperCase();
  if (CATEGORIES[key]) return CATEGORIES[key];
  // 也接受直接传入合法两位类别码
  if (VALID_CODES.has(key)) return key;
  // 受控中文别名（忽略大小写、空格和连接符后比较；仍不做模糊/默认猜测）
  const aliasKey = categoryAliasKey(raw);
  if (CATEGORY_ALIAS_KEYS[aliasKey]) return CATEGORY_ALIAS_KEYS[aliasKey];
  return categoryCodeOfBusinessType(raw);
}

/** 业务类型 → 规范类别键（如 '工业视觉' → 'VISION'）；未识别 → null。 */
export function categoryKeyOf(businessType) {
  const code = categoryCodeOf(businessType);
  return code ? (CODE_TO_CATEGORY[code] || null) : null;
}

/**
 * 生成七位编号 CC+YY+NNN。categoryCode 2位、YY 两位年份、NNN 三位补零。
 * @returns {string}
 */
export function formatNumber(categoryCode, fullYear, seq) {
  const cc = String(categoryCode);
  if (!/^\d{2}$/.test(cc)) throw new Error(`categoryCode 必须是两位数字：${categoryCode}`);
  const yy = String(Number(fullYear)).slice(-2).padStart(2, '0');
  const nnn = String(Number(seq)).padStart(3, '0');
  return `${cc}${yy}${nnn}`;
}

/**
 * 从业务日期解析上海时区完整公历年份。
 * 支持 'YYYY-MM-DD' 直接取年；否则按 Asia/Shanghai 时区解析。
 * 缺省用当前时间。
 */
function shanghaiFullYear(businessDate) {
  if (businessDate == null || businessDate === '') {
    businessDate = new Date();
  }
  if (typeof businessDate === 'string') {
    const m = businessDate.match(/^(\d{4})-\d{2}-\d{2}/);
    if (m) return Number(m[1]);
  }
  const d = businessDate instanceof Date ? businessDate : new Date(businessDate);
  if (Number.isNaN(d.getTime())) return new Date().getUTCFullYear();
  // 用上海时区的日期分量确定年份
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year');
  return y ? Number(y.value) : d.getUTCFullYear();
}

// ------------------------------------------------------------------
// 查询辅助
// ------------------------------------------------------------------
function ensure() {
  return ensureCollab();
}

/** 按 requestId 查既有发号记录（幂等回放）。 */
export function getNumberByRequest(requestId) {
  const db = ensure();
  return db.prepare('SELECT * FROM business_numbers WHERE request_id=?').get(String(requestId)) || null;
}

/** 按本地商机 id 查档案。 */
export function getProfileByLocalId(localOpportunityId) {
  const db = ensure();
  return db.prepare('SELECT * FROM opportunity_profiles WHERE local_id=?').get(String(localOpportunityId)) || null;
}

/** 按编号查档案。 */
export function getProfileByNumber(number) {
  const db = ensure();
  return db.prepare('SELECT * FROM opportunity_profiles WHERE number=?').get(String(number)) || null;
}

function isBusyError(e) {
  if (!e) return false;
  if (e.errcode === 5 || e.errcode === 6) return true; // SQLITE_BUSY | SQLITE_LOCKED
  const m = String(e.message || e);
  return /database is locked|busy|SQLITE_BUSY/i.test(m);
}

// ------------------------------------------------------------------
// 发号
// ------------------------------------------------------------------
const MAX_RETRIES = 3;

/**
 * 分配七位编号（事务 + 幂等 + 999 上限 + BUSY 有限重试）。
 * @param {{categoryCode:string, businessDate?:string|Date, requestId:string, localOpportunityId?:string}} p
 * @returns {{ok:true,number,categoryCode,fullYear,seq,businessNumberId,replayed?} |
 *           {ok:false,code,message,retryable?}}
 */
export function allocateNumber({ categoryCode, businessDate, requestId, localOpportunityId } = {}) {
  // 1) 类别必须合法（不默认 01）
  const cc = categoryCode == null ? null : String(categoryCode).trim();
  if (!cc || (!VALID_CODES.has(cc) && !isValidCategoryCode(cc))) {
    return { ok: false, code: 'CATEGORY_REQUIRED', message: '商机类别未识别或未确认，无法发号（不得默认01）' };
  }
  if (!requestId) {
    return { ok: false, code: 'REQUEST_ID_REQUIRED', message: '缺少幂等请求ID requestId' };
  }
  const fullYear = shanghaiFullYear(businessDate);
  const reqId = String(requestId);
  const localId = localOpportunityId ? String(localOpportunityId) : null;

  const db = ensure();

  // 事务外快速幂等命中（减少争用，事务内仍双检）
  const pre = getNumberByRequest(reqId);
  if (pre) {
    return {
      ok: true, replayed: true, number: pre.number, categoryCode: pre.category_code,
      fullYear: pre.full_year, seq: pre.seq, businessNumberId: pre.number,
    };
  }

  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (e) {
      if (isBusyError(e)) {
        lastErr = e;
        backoff(attempt);
        continue;
      }
      throw e;
    }
    try {
      // 双检：请求幂等（另一连接可能已提交同 request）
      const dup = db.prepare('SELECT * FROM business_numbers WHERE request_id=?').get(reqId);
      if (dup) {
        db.exec('COMMIT');
        return {
          ok: true, replayed: true, number: dup.number, categoryCode: dup.category_code,
          fullYear: dup.full_year, seq: dup.seq, businessNumberId: dup.number,
        };
      }

      // 递增序列
      db.prepare(
        'INSERT OR IGNORE INTO number_sequences (category_code, full_year, last_seq) VALUES (?,?,0)',
      ).run(cc, fullYear);
      db.prepare(
        'UPDATE number_sequences SET last_seq = last_seq + 1 WHERE category_code=? AND full_year=?',
      ).run(cc, fullYear);
      const row = db.prepare(
        'SELECT last_seq FROM number_sequences WHERE category_code=? AND full_year=?',
      ).get(cc, fullYear);
      const seq = Number(row.last_seq);

      // 999 上限：拒绝，不扩位
      if (seq > 999) {
        db.exec('ROLLBACK');
        return {
          ok: false, code: 'NUMBER_RANGE_EXHAUSTED',
          message: `类别 ${cc} 于 ${fullYear} 年流水已达 999，禁止扩位或回绕；请联系管理员`,
        };
      }

      const number = formatNumber(cc, fullYear, seq);
      const now = nowSql();

      // 写发号台账
      db.prepare(
        `INSERT INTO business_numbers
           (number, category_code, full_year, seq, request_id, local_opportunity_id, status, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(number, cc, fullYear, seq, reqId, localId, 'CREATING', now);

      // 同时插入/更新本地商机占位档案（编号/类别快照/年份为不可变快照）
      if (localId) {
        const existing = db.prepare('SELECT local_id FROM opportunity_profiles WHERE local_id=?').get(localId);
        if (existing) {
          db.prepare(
            `UPDATE opportunity_profiles SET number=?, category_code=?, number_category_snapshot=?,
               full_year=?, updated_at=? WHERE local_id=?`,
          ).run(number, cc, cc, fullYear, now, localId);
        } else {
          db.prepare(
            `INSERT INTO opportunity_profiles
               (local_id, number, category_code, number_category_snapshot, full_year, status, revision, created_at, updated_at)
             VALUES (?,?,?,?,?,?,0,?,?)`,
          ).run(localId, number, cc, cc, fullYear, 'CREATING', now, now);
        }
      }

      db.exec('COMMIT');
      return {
        ok: true, number, categoryCode: cc, fullYear, seq, businessNumberId: number,
      };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (isBusyError(e)) {
        lastErr = e;
        backoff(attempt);
        continue;
      }
      // 唯一约束冲突（并发同 request 另一连接抢先）→ 回读幂等
      const again = (() => { try { return getNumberByRequest(reqId); } catch { return null; } })();
      if (again) {
        return {
          ok: true, replayed: true, number: again.number, categoryCode: again.category_code,
          fullYear: again.full_year, seq: again.seq, businessNumberId: again.number,
        };
      }
      return {
        ok: false, code: 'NUMBER_ALLOCATE_FAILED', retryable: true,
        message: `发号失败：${e?.message || e}`,
      };
    }
  }
  return {
    ok: false, code: 'NUMBER_ALLOCATE_BUSY', retryable: true,
    message: `发号锁冲突重试耗尽：${lastErr?.message || lastErr}`,
  };
}

function backoff(attempt) {
  // 小退避（同步阻塞，毫秒级）：2ms * 2^attempt + 抖动；防止忙等
  const ms = Math.min(2 * 2 ** attempt, 30) + Math.floor(Math.random() * 3);
  const until = Date.now() + ms;
  while (Date.now() < until) { /* spin */ }
}

/** 测试用：清空编号相关表。 */
export function __resetNumberSequenceForTest() {
  const db = ensure();
  db.exec('DELETE FROM number_sequences; DELETE FROM business_numbers; DELETE FROM opportunity_profiles;');
  return db;
}
