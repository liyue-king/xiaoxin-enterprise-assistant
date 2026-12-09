import {
  STATIC_USERS,
  canonicalEmail,
  canonicalPersonName,
} from './identity/catalog.js';

export { canonicalEmail, canonicalPersonName };

/**
 * 小新 · 权限核心（A 阶段闭环版）
 *
 * 对应《完整实施方案》§3.2 岗位职责、§7.2 字段访问矩阵、§7.3 实施控制。
 *
 * 设计原则（不可违反）：
 *   ① 身份只认企微 userid，绝不采信对话里自称的身份（§7.3）
 *   ② 字段权限默认拒绝（§7.2「未列出的权限默认拒绝」）
 *   ③ 数据在进 AI / 组织回复之前就裁剪，不是标注「无权」而是「根本不存在」
 *   ④ 岗位表示「能做什么」，项目成员表示「在哪个项目能做」（§3.1）
 *
 * 本文件是「纯函数 + 静态数据」，不引数据库、不发消息，可离线单测。
 */

// ============================================================
// 1. 七类岗位（§3.2 人员及职责）
// ============================================================
export const ROLES = {
  admin:    { name: '企业负责人', level: 100 },
  partner:  { name: '高级合伙人', level: 90 },
  sales:    { name: '业务专员',   level: 50 },
  solution: { name: '方案工程师', level: 40 },
  rd:       { name: '研发工程师', level: 40 },
  commerce: { name: '商务专员',   level: 40 },
  finance:  { name: '财务经理',   level: 40 },
};

/**
 * 字段访问矩阵（§7.2）。默认拒绝：矩阵里没写 read:true 的字段一律不可读。
 * 列 = 岗位；值为 true 表示该岗位可读该字段。
 *
 * 注意：这只是「岗位级」粗粒度。真正能否看某项目的数据，还要叠加
 * 「项目范围」判断（projectScope），二者都通过才放行。
 */
export const FIELD_MATRIX = {
  // 项目基础／业务摘要：全员项目内可见（管理员全局、合伙人授权范围）
  'project.basic':      { admin: true, partner: true, sales: true, solution: true, rd: true, commerce: true, finance: true },
  // 客户联系人电话／邮箱：仅直接负责 CRM 的岗位；其余岗位默认拒绝。
  'crm.contact.phone':  { admin: true, partner: true, sales: true },
  'crm.contact.email':  { admin: true, partner: true, sales: true },
  // 商机预估金额：管理员、合伙人、业务本人；方案/研发禁止；商务/财务默认拒绝（§7.2 *）
  'opportunity.amount': { admin: true, partner: true, sales: true },
  // 技术全文及现场细节：管理员、合伙人授权范围、业务仅摘要、方案项目内、研发技术范围、商务仅审核摘要、财务禁止
  'project.tech_solution': { admin: true, partner: true, solution: true, rd: true },
  'project.site_detail':   { admin: true, partner: true, solution: true, rd: true },
  // 方案估算参考价：待 D01 批准，未批准前仅管理员（§7.1）
  'project.estimate':   { admin: true },
  // 实际采购成本：管理员、合伙人、商务必要审核范围、财务必要财务范围
  'project.cost':       { admin: true, partner: true, commerce: true, finance: true },
  // 对外报价／合同金额：管理员、合伙人、业务已批准版本、商务项目内、财务财务范围
  'project.quotation':  { admin: true, partner: true, sales: true, commerce: true, finance: true },
  // 内部底价及毛利：仅管理员、合伙人授权范围（§7.2 默认禁止，财务也须明确授权）
  'project.floor_price':{ admin: true, partner: true },
  'project.gross_margin':{ admin: true, partner: true },
  // 实施工时及研发细节：管理员、合伙人、方案必要技术范围、研发本人技术范围
  'project.work_hours': { admin: true, partner: true, solution: true, rd: true },
  'project.rd_detail':  { admin: true, partner: true, rd: true },
  // 系统规则发布／授权：仅管理员（§7.2 末行）
  'system.rule_edit':   { admin: true },
};

// ============================================================
// 2. 人员表（《示例智能-组织架构与岗位说明书》§1 七岗位）
//    wecom userid → 岗位。权限以岗位为基准，人员调整只改这里的姓名/绑定。
//
//    ★ 企微认证：真实 userid 未回填前，使用占位键 `pending:<姓名>`，
//      认证时把占位键替换为真实企微 userid 即可，岗位与权限规则不动。
//      管理员甲已有真实 userid（.env REMINDER_ADMIN_USERIDS）。
// ============================================================
export const USERS = { ...STATIC_USERS };

// ============================================================
// 企微身份绑定（动态认证）：真实 userid → 人员
//   · 唯一权威存储是 identity.db 的 wecom_user_map，API/Bot 共读且不缓存。
//   · 旧 data/user_bindings.json 只做一次兼容迁移，冲突项跳过。
//   · 绑定后，该真实 userid 视同 USERS 中对应姓名的已验证身份。
// ============================================================
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  deleteWecomBinding,
  getWecomBinding,
  isWecomUserid,
  listWecomBindings,
  saveWecomBinding,
} from './identity/service.js';
import { getIdentityMeta, setIdentityMeta } from './identity/store.js';

function bindingsPath() {
  const base = process.env.CONV_DATA_DIR || process.env.DATA_DIR || 'data';
  return join(base, 'user_bindings.json');
}
const _legacyMigrationSignatures = new Map();

function staticLookup(uidRaw) {
  const uid = String(uidRaw || '').trim();
  if (!uid || !USERS[uid]) return null;
  return { realUserid: uid, entry: USERS[uid] };
}

function isVerifiedStaticIdentity(userid, entry) {
  const uid = String(userid || '').trim();
  if (!uid || !entry || entry.verified !== true) return false;
  if (entry.identityKind && entry.identityKind !== 'wecom') return false;
  return !uid.startsWith('pending:') && !uid.includes('@');
}

function isBindableExternalId(userid) {
  const uid = String(userid || '').trim();
  if (!uid || uid.startsWith('pending:') || uid.includes('@')) return false;
  const direct = staticLookup(uid);
  return direct ? isVerifiedStaticIdentity(uid, direct.entry) : isWecomUserid(uid);
}

function staticEmailPerson(email) {
  const normalized = canonicalEmail(email);
  if (!normalized) return null;
  for (const [userid, entry] of Object.entries(USERS)) {
    if (entry.identityKind === 'email' && canonicalEmail(userid) === normalized) {
      return { userid, ...entry };
    }
  }
  return null;
}

function staticPersonByName(name, { verifiedOnly = false } = {}) {
  const target = canonicalPersonName(name);
  if (!target) return null;
  const matches = Object.entries(USERS)
    .filter(([userid, u]) => u.name === target
      && (!verifiedOnly || isVerifiedStaticIdentity(userid, u)))
    .map(([userid, u]) => ({ userid, ...u }));
  if (!matches.length) return null;
  return matches.find((u) => String(u.userid).startsWith('wo-'))
    || matches.find((u) => u.identityKind === 'wecom')
    || matches.find((u) => !String(u.userid).includes('@') && !String(u.userid).startsWith('pending:'))
    || matches.find((u) => !String(u.userid).startsWith('pending:'))
    || matches[0];
}

function migrateLegacyBindings() {
  let p;
  let signature;
  try {
    p = bindingsPath();
    if (!existsSync(p)) return;
    const file = statSync(p);
    const content = readFileSync(p, 'utf8');
    const contentHash = createHash('sha256').update(content).digest('hex');
    signature = `${file.mtimeMs}:${file.size}:${contentHash}`;
    if (_legacyMigrationSignatures.get(p) === signature) return;
    const markerKey = `legacy_user_bindings:${p}`;
    if (getIdentityMeta(markerKey) === contentHash) {
      _legacyMigrationSignatures.set(p, signature);
      return;
    }
    const raw = JSON.parse(content) || {};
    for (const [uid, value] of Object.entries(raw)) {
      if (!value || !value.name) continue;
      if (!isBindableExternalId(uid)) continue;
      value.name = canonicalPersonName(value.name);
      value.email = canonicalEmail(value.email);
      const entryHash = createHash('sha256')
        .update(JSON.stringify([uid, value.name, value.email]))
        .digest('hex');
      const entryMarkerKey = `legacy_user_binding:${p}:${uid}`;
      if (getIdentityMeta(entryMarkerKey) === entryHash) continue;
      const direct = staticLookup(uid);
      if (direct && direct.entry.name !== value.name) continue;
      const verifiedPerson = staticPersonByName(value.name, { verifiedOnly: true });
      const emailPerson = value.email ? staticEmailPerson(value.email) : null;
      if (emailPerson && emailPerson.name !== value.name) continue;
      if (!verifiedPerson && !emailPerson) continue;
      const saved = saveWecomBinding({ userid: uid, name: value.name, email: value.email || '' });
      if (!saved.ok && saved.code === 'PERSIST_FAILED') {
        throw new Error(saved.message || 'identity migration failed');
      }
      if (saved.ok) setIdentityMeta(entryMarkerKey, entryHash);
    }
    setIdentityMeta(markerKey, contentHash);
    _legacyMigrationSignatures.set(p, signature);
  } catch {
    // 旧文件损坏或数据库暂时不可用时不伪造绑定；新绑定仍返回明确失败。
    // 不写成功签名，后续调用会重试迁移。
  }
}

/** 姓名是否存在于 USERS（含 pending 占位） */
export function personExists(name) {
  const target = canonicalPersonName(name);
  if (!target) return false;
  return Object.values(USERS).some((u) => u.name === target);
}

/** 真实 userid 的绑定信息（无则 null） */
export function resolveBinding(realUserid) {
  migrateLegacyBindings();
  const uid = String(realUserid || '').trim();
  if (!uid) return null;
  let row;
  try { row = getWecomBinding(uid); } catch { return null; }
  if (!row) return null;
  return { name: row.name, email: row.email || '', boundAt: row.approved_at };
}

/** 按邮箱取已登记人员；邮箱必须来自名单，不信任数据库里的旧 userid。 */
export function findUserByEmail(email) {
  const em = canonicalEmail(email);
  if (!em) return null;
  const person = staticEmailPerson(em);
  if (!person) return null;
  // 邮箱只是登录别名。派单、项目成员和任务归属必须落到该人员的稳定身份，
  // 已确认的静态企微 userid 固定优先；只有尚未配置静态 wo-* 的人员才使用审批绑定。
  const canonical = staticPersonByName(person.name, { verifiedOnly: true });
  if (canonical) return { ...person, userid: canonical.userid, verified: true, bound: false };
  try {
    const bound = listWecomBindings().find(
      (row) => row.name === person.name
        && String(row.email || '').trim().toLowerCase() === em,
    );
    if (bound?.userid && isBindableExternalId(bound.userid)) {
      return { ...person, userid: bound.userid, verified: true, bound: true };
    }
  } catch {
    // 身份库暂不可用时仍可用静态实名映射返回。
  }
  return null;
}

/**
 * 绑定：把真实企微 userid 绑到 USERS 中的某人（按姓名）。
 * 校验：姓名、邮箱和企微账号必须属于同一个人；持久化失败必须返回失败。
 * @returns {{ok:true,binding}|{ok:false,code,message}}
 */
export function bindUserid(realUserid, name, { email = '' } = {}) {
  const uid = String(realUserid || '').trim();
  const nm = canonicalPersonName(name);
  const em = canonicalEmail(email);
  if (!isBindableExternalId(uid)) return { ok: false, code: 'BAD_UID', message: '当前会话缺少真实企业微信身份标识，无法绑定。' };
  if (!nm) return { ok: false, code: 'BAD_NAME', message: '缺少姓名。' };
  if (!personExists(nm)) return { ok: false, code: 'NO_PERSON', message: `系统中没有「${nm}」这位人员，请联系管理员先在组织架构登记。` };
  const existing = resolveBinding(uid);
  if (existing && existing.name && existing.name !== nm) {
    return { ok: false, code: 'UID_TAKEN', message: `当前企业微信账号已绑定为「${existing.name}」，不能改绑为「${nm}」。` };
  }
  const verifiedSameName = listVerifiedUsers().find((u) => u.name === nm);
  if (verifiedSameName && verifiedSameName.userid !== uid) {
    return {
      ok: false,
      code: 'IDENTITY_ALREADY_BOUND',
      message: `「${nm}」已有经过确认的企业微信身份，不能再用另一个账号重复绑定。`,
    };
  }
  const direct = staticLookup(uid);
  if (direct && direct.entry.name !== nm) {
    return { ok: false, code: 'UID_TAKEN', message: `当前企业微信账号属于「${direct.entry.name}」，不能改绑为「${nm}」。` };
  }
  if (em) {
    const emailPerson = staticEmailPerson(em);
    if (!emailPerson) return { ok: false, code: 'EMAIL_NOT_REGISTERED', message: `邮箱「${em}」未在系统登记。` };
    if (emailPerson.name !== nm) {
      return { ok: false, code: 'EMAIL_MISMATCH', message: `邮箱「${em}」属于「${emailPerson.name}」，与「${nm}」不一致。` };
    }
  } else if (!direct && !existing) {
    return { ok: false, code: 'EMAIL_REQUIRED', message: '首次认证请发送：我是<姓名> <企业邮箱>。' };
  }
  const saved = saveWecomBinding({ userid: uid, name: nm, email: em });
  if (!saved.ok) return saved;
  return { ok: true, binding: { name: nm, email: em, boundAt: saved.binding.approved_at } };
}

/** 解绑（管理员运维用） */
export function unbindUserid(realUserid) {
  const uid = String(realUserid || '');
  return deleteWecomBinding(uid);
}

/** 测试用：允许重新执行旧 JSON 迁移。数据库由 identity/store.setDb 注入。 */
export function __resetBindingsForTest() {
  _legacyMigrationSignatures.clear();
}

/** 按姓名查身份（用于"按岗位定向询问"找不到企微 userid 时定位岗位负责人） */
export function findUsersByRole(roleCode) {
  return listVerifiedUsers().filter((u) => u.role === roleCode);
}

/** 按姓名精确查；仅返回已验证人员或 SQLite 中已审批的真实企微绑定。 */
export function findUserByName(name) {
  const target = canonicalPersonName(name);
  if (!target) return null;
  return listVerifiedUsers().find((u) => u.name === target) || null;
}

/** 企微 userid → 姓名（不存在返回 null）；支持动态绑定 */
export function nameOfUserid(userid) {
  return lookupUser(userid)?.entry?.name ?? null;
}

/**
 * 内部：把一个 userid（直接 key 或已绑定）解析为 USERS 项 + 真实 userid。
 * @returns {{realUserid:string, entry:object}|null}
 */
function lookupUser(uidRaw) {
  const uid = String(uidRaw || '').trim();
  if (!uid) return null;
  const direct = staticLookup(uid);
  if (direct) {
    if (!isVerifiedStaticIdentity(uid, direct.entry)) return null;
    // 姓名、邮箱、账号别名只用于识别。授权与业务归属统一落到该人员的稳定
    // 企微 userid，避免同一人从不同入口进入时产生多个 actor。
    const canonical = staticPersonByName(direct.entry.name, { verifiedOnly: true });
    return {
      realUserid: canonical?.userid || direct.realUserid,
      entry: direct.entry,
      bound: false,
    };
  }
  if (!isBindableExternalId(uid)) return null;
  const b = resolveBinding(uid);
  if (b && b.name) {
    const emailPerson = b.email ? findUserByEmail(b.email) : null;
    if (b.email && (!emailPerson || emailPerson.name !== b.name)) return null;
    const registered = staticPersonByName(b.name, { verifiedOnly: true }) || emailPerson;
    if (registered) {
      return {
        realUserid: uid,
        entry: { name: registered.name, role: registered.role, dept: registered.dept, verified: true },
        bound: true,
      };
    }
  }
  return null;
}

/** 读取任一已登记身份（静态 aliases 或 SQLite 动态绑定）。 */
export function identityEntry(identity) {
  const hit = lookupUser(identity);
  if (!hit) return null;
  return { ...hit.entry, userid: hit.realUserid, bound: hit.bound === true };
}

function identityPriority(entry) {
  const uid = String(entry.userid || '');
  if (entry.bound) return 30;
  if (uid.startsWith('wo-')) return 40;
  if (uid && !uid.includes('@') && !uid.startsWith('pending:')) return 30;
  if (uid.includes('@')) return 20;
  return 0;
}

/** 每个真实人员返回一个可用于派单的身份，优先企微原始 userid。 */
export function listVerifiedUsers() {
  migrateLegacyBindings();
  const byName = new Map();
  const add = (entry) => {
    if (!entry
      || entry.verified !== true
      || !isBindableExternalId(entry.userid)
      || String(entry.userid || '').startsWith('pending:')) return;
    const previous = byName.get(entry.name);
    if (!previous || identityPriority(entry) > identityPriority(previous)) byName.set(entry.name, entry);
  };
  for (const [userid, u] of Object.entries(USERS)) {
    if (isVerifiedStaticIdentity(userid, u)) add({ userid, ...u });
  }
  try {
    for (const row of listWecomBindings()) {
      if (!row.name) continue;
      if (!isBindableExternalId(row.userid)) continue;
      const emailPerson = row.email ? staticEmailPerson(row.email) : null;
      if (row.email && (!emailPerson || emailPerson.name !== row.name)) continue;
      const person = staticPersonByName(row.name, { verifiedOnly: true }) || emailPerson;
      if (!person) continue;
      add({ userid: row.userid, name: person.name, role: person.role, dept: person.dept, verified: true, bound: true });
    }
  } catch {
    // 静态已认证名单仍可用；动态绑定失败由具体写操作明确报错。
  }
  return [...byName.values()];
}

const ORGANIZATION_ROLE_SCOPE = {
  admin: '全权限',
  partner: '全项目含成本报价毛利',
  sales: '商机与客户',
  solution: '技术·禁成本报价',
  rd: '技术·禁商务金额',
  commerce: '报价合同·禁研发细节',
  finance: '财务·禁技术全文',
};

const ORGANIZATION_ROLE_DUTIES = {
  admin: '负责经营决策、系统规则、资料审核、任务下发与全局项目管理。',
  partner: '负责商机开拓、商机管理、CRM 业务操作及授权范围内项目管理。',
  sales: '负责商机挖掘、客户对接、需求初步收集与交付时间确认。',
  solution: '负责技术方案、材料清单编制、技术资料审核归档。',
  rd: '负责技术需求、研发任务与技术文档。',
  commerce: '负责询价、报价、合同、标书与成本资料录入查阅。',
  finance: '负责合同、开票、财务、人事与固定资产资料。',
};

/**
 * 组织目录唯一来源。人员与岗位取自 VERIFIED_USERS，避免 /api/org 硬编码后
 * 与权限矩阵不一致。管理员乙当前按 USERS 中 admin 运行，最终岗位仍需业务确认；
 * 确认后只修改 USERS 中的岗位，目录和权限会同步变化。
 */
export function organizationDirectory() {
  const people = listVerifiedUsers();
  return Object.entries(ROLES)
    .map(([roleCode, role]) => {
      const members = people.filter((u) => u.role === roleCode);
      const depts = [...new Set(members.map((u) => u.dept).filter(Boolean))];
      return {
        roleCode,
        role: roleCode === 'admin' ? '企业负责人/管理员' : role.name,
        dept: depts.join('、'),
        people: members.map((u) => u.name).join('、'),
        scope: ORGANIZATION_ROLE_SCOPE[roleCode] || '',
        duties: ORGANIZATION_ROLE_DUTIES[roleCode] || '',
      };
    })
    .filter((row) => row.people);
}

/**
 * 文件接收前置鉴权（§6.1）：下载/解析文件**之前**先判断账号是否有效。
 * 返回 { ok:true, name } 或 { ok:false, code, message }。
 *  · 未登记 → NOT_REGISTERED
 *  · pending 占位 / 未验证 → UNVERIFIED
 * 注意：不抛异常，供 bot.js 直接回话术，不触发下载。
 */
export function checkAccountUsable(userid) {
  const uid = String(userid || '').trim();
  if (!uid) return { ok: false, code: 'NOT_REGISTERED', message: '账号未登记/未授权，请先绑定企业微信身份。' };
  if (uid.startsWith('pending:')) return { ok: false, code: 'UNVERIFIED', message: '账号未登记/未授权，请先绑定企业微信身份。' };
  const hit = lookupUser(uid);
  if (hit?.entry?.verified === true) return { ok: true, name: hit.entry.name };
  return { ok: false, code: 'NOT_REGISTERED', message: '账号未登记/未授权，请先绑定企业微信身份（发送：我是<你的姓名>）。' };
}

// ============================================================
// 权限版本（V3 §13.3/M12）：撤权/规则变更后递增，使旧摘要/记忆/缓存失效
// ============================================================
let __policyVersion = 1;
export function getPolicyVersion() {
  return __policyVersion;
}
export function bumpPolicyVersion() {
  __policyVersion += 1;
  return __policyVersion;
}
export function __setPolicyVersionForTest(v) {
  __policyVersion = v;
}

export class Unauthorized extends Error {
  constructor(message) {
    super(message);
    this.name = 'Unauthorized';
  }
}

export class Forbidden extends Error {
  constructor(message) {
    super(message);
    this.name = 'Forbidden';
  }
}

// ============================================================
// 3. 身份识别
// ============================================================
export function resolveUser(wecomUserId) {
  if (!wecomUserId) throw new Unauthorized('缺少企业微信身份标识');
  const hit = lookupUser(wecomUserId);
  if (!hit) throw new Unauthorized('你还没在系统里登记，请联系管理员，或先发送「我是<你的姓名>」完成认证绑定。');
  const u = hit.entry;
  const role = ROLES[u.role];
  if (!role) throw new Unauthorized(`角色配置异常：${u.role}`);
  return {
    userid: hit.realUserid,
    name: u.name,
    roleCode: u.role,
    roleName: role.name,
    level: role.level,
    bound: hit.bound === true,
  };
}

/** 邮箱 → 名单中的唯一人员。邮箱是登录凭据身份，不允许回退到旧 DB userid。 */
export function resolveUserByEmail(email) {
  const person = findUserByEmail(email);
  if (!person) throw new Unauthorized('企业邮箱未在系统登记');
  return resolveUser(person.userid);
}

/** 是否为不受项目范围限制的全局角色（管理员/合伙人） */
export function isGlobalRole(user) {
  return isFullAccessRole(user);
}

/** 全权限岗位：管理员与商务（商务专员示例）不受岗位动作/字段矩阵限制。 */
export function isFullAccessRole(user) {
  const role = String(user?.roleCode || user?.role || '');
  return role === 'admin' || role === 'commerce';
}
/** 合伙人看「授权范围」，非全局；需要单独授予（§5.3） */
export function isPartner(user) {
  return user.roleCode === 'partner';
}

// ============================================================
// 4. 字段读权限（岗位级，默认拒绝）
// ============================================================
export function canReadField(user, fieldKey) {
  if (!fieldKey) return true;
  if (user?.objectAdmin === true) return true;
  if (isFullAccessRole(user)) return true;
  if (user.level >= 100) return true; // 管理员全局
  const row = FIELD_MATRIX[fieldKey];
  if (!row) return false; // 默认拒绝
  return row[user.roleCode] === true;
}

/**
 * 敏感字段映射（Twenty 字段名 → 权限键）。
 * 只列需要保护的；未列的字段视为非敏感。
 */
export const SENSITIVE_FIELDS = {
  amount: 'opportunity.amount',
  estAmount: 'opportunity.amount',
  cost: 'project.cost',
  quotation: 'project.quotation',
  grossMargin: 'project.gross_margin',
  floorPrice: 'project.floor_price',
  workHours: 'project.work_hours',
  techSolution: 'project.tech_solution',
  siteDetail: 'project.site_detail',
  estimate: 'project.estimate',
};

/**
 * 裁剪单条数据：无权字段直接删除。
 * 返回 { data, removed:[字段名] }，便于审计但对外只给 data。
 */
export function sanitize(user, data) {
  if (user.level >= 100) return { data: { ...data }, removed: [] };
  const out = {};
  const removed = [];
  for (const [key, value] of Object.entries(data)) {
    const fieldKey = SENSITIVE_FIELDS[key];
    if (!fieldKey) {
      out[key] = value;
    } else if (canReadField(user, fieldKey)) {
      out[key] = value;
    } else {
      removed.push(key);
    }
  }
  return { data: out, removed };
}

export function sanitizeRows(user, rows) {
  return rows.map((r) => sanitize(user, r).data);
}

// ============================================================
// 5. 项目范围（§3.1：项目成员表示在哪个项目能做）
// ============================================================

/**
 * 判断用户是否可访问某项目。
 *
 * 规则：
 *   · 管理员：全局可见
 *   · 合伙人：仅「明确授权范围」（这里用 explicitlyGranted 传入），默认不可
 *   · 其他岗位：必须是该项目成员（owner / 指定负责人）之一
 *
 * @param user   resolveUser 的结果
 * @param project { ownerUserId?:string, memberUserIds?:string[] }  由数据层填充
 * @param opts   { explicitProjectIds?:Set }  合伙人被单独授予的项目
 * @returns boolean
 */
function identitiesMatch(left, right) {
  const a = String(left || '').trim();
  const b = String(right || '').trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const nameOf = (identity) => {
    const verified = lookupUser(identity);
    if (verified?.entry?.name) return verified.entry.name;
    // 历史项目成员曾写入邮箱/普通别名。它们不能签会话或成为新负责人，
    // 但项目范围比较必须仍能归一到同一实名，避免旧数据突然失权。
    return staticLookup(identity)?.entry?.name
      || resolveBinding(identity)?.name
      || null;
  };
  const leftName = nameOf(a);
  const rightName = nameOf(b);
  return Boolean(leftName && rightName && leftName === rightName);
}

export function canAccessProject(user, project, opts = {}) {
  // 管理员：全局。高级合伙人默认保留既有授权范围；列表等需要严格负责人可见时
  // 由调用方传 strictVisibility，避免影响历史项目协作接口。
  if (isGlobalRole(user)) return true;
  if (!opts.strictVisibility && isPartner(user)) return true;
  // 普通岗位：必须显式是项目成员/负责人
  if (project.ownerUserId && identitiesMatch(project.ownerUserId, user.userid)) return true;
  if (Array.isArray(project.memberUserIds)
    && project.memberUserIds.some((member) => identitiesMatch(member, user.userid))) return true;
  if (!opts.strictVisibility && opts.stageRoles && STAGE_ROLE_ACCESS[project.stage]?.includes(user.roleCode)) return true;
  return false;
}

/** 某执行阶段允许参与的岗位（用于阶段协作访问；§3.2/§4.2） */
export const STAGE_ROLE_ACCESS = {
  COLLECTING: ['sales', 'solution'],
  PROPOSAL: ['solution'],
  REVISION: ['solution'],
  REVIEW: ['commerce'],
  QUOTING: ['commerce', 'sales'],
  NEGOTIATION: ['commerce', 'sales'],
  DELIVERING: ['rd', 'solution'],
  ACCEPTANCE: ['rd', 'solution', 'sales'],
};

/**
 * 断言可访问某项目，否则抛 Forbidden（带审计钩子所需信息）。
 */
export function assertProjectAccess(user, project, opts) {
  if (!canAccessProject(user, project, opts)) {
    throw new Forbidden(`无权访问该项目（${project?.name ?? project?.id ?? '未知'}）`);
  }
  return true;
}

// ============================================================
// 6. 动作级授权（岗位动作清单，§3.2 / §7.2 末行）
// ============================================================
/** 每个动作允许哪些岗位执行 */
export const ACTIONS = {
  // 商机/立项/业务跟进：管理员 + 高级合伙人（§1.2 合伙人负责商机开拓与管理；业务专员暂缺，由曹/陈兼任）
  'opportunity.manage':   ['admin', 'partner', 'sales'],
  // 客户档案及拜访（V2 §3）：新增客户/抬头/联系人/拜访。业务与合伙人负责客户关系，管理员全局。
  'crm.write':            ['admin', 'partner', 'sales'],
  'project.create':       ['admin', 'partner', 'sales'],
  'project.advance':      ['admin', 'partner', 'sales', 'solution', 'commerce'],
  'project.cancel':       ['admin'],
  'project.assign_owner': ['admin'],
  'proposal.submit':      ['admin', 'solution'],
  'review.decide':        ['admin', 'commerce'],
  'task.extend_approve':  ['admin'],                     // 仅管理员审批延期（§7.4）
  'task.report_progress': ['admin', 'partner', 'sales', 'solution', 'rd', 'commerce', 'finance'],
  'task.assign':          ['admin', 'partner', 'sales'],  // 任务分配：管理员/合伙人与销售负责人
  'knowledge.submit':     ['admin', 'partner', 'sales', 'solution', 'rd', 'commerce', 'finance'],
  'knowledge.review':     ['admin'],                     // 管理员管理员甲审核（§4.4）
  'rule.suggest':         ['admin', 'partner', 'sales', 'solution', 'rd', 'commerce', 'finance'],
  'rule.edit':            ['admin'],                     // 仅管理员固化规则（§6.2）
  // 财务协作（§5.8）：合同/开票/收款记录，限财务与管理；商务可提交核对所需，研发/方案禁止
  'finance.record':       ['admin', 'finance'],
  'finance.view':         ['admin', 'finance', 'partner'],
  // 研发交付（§5.6）：提交交付/验收证据
  'delivery.submit':      ['admin', 'rd', 'solution'],
  'acceptance.submit':    ['admin', 'rd', 'solution', 'sales'],
};

/**
 * 对象级管理员：商机主维护人 / 线索主维护人只在该业务对象范围内获得管理员动作。
 * 不提升系统规则、知识库审核等全局管理员权限。
 */
export const OBJECT_ADMIN_ACTIONS = new Set([
  'opportunity.manage',
  'crm.write',
  'project.create',
  'project.advance',
  'project.cancel',
  'project.assign_owner',
  'task.assign',
  'task.extend_approve',
  'finance.view',
  'finance.record',
]);

/** 给业务对象加载后的用户副本打上对象管理员标记，绝不修改原用户对象。 */
export function asObjectAdmin(user) {
  if (!user || user.objectAdmin === true) return user;
  return { ...user, objectAdmin: true };
}

export function canDoAction(user, action) {
  if (isFullAccessRole(user)) return true;
  if (user?.objectAdmin === true && OBJECT_ADMIN_ACTIONS.has(action)) return true;
  const allow = ACTIONS[action];
  if (!allow) return false; // 默认拒绝
  return allow.includes(user.roleCode);
}

export function assertAction(user, action) {
  if (!canDoAction(user, action)) {
    throw new Forbidden(`你的岗位无权执行「${action}」`);
  }
  return true;
}

// ============================================================
// 7. 输出兜底校验
// ============================================================
const AMOUNT_PATTERN = /\d[\d,，.]*\s*(?:万|万元|元|块|k|K)(?![0-9])/;
export const DENIED_REPLY = '该信息超出你的岗位权限范围，本次访问已记录。';

export function filterOutput(user, text) {
  if (!user || user.level >= 100) return text;
  // 只对「含金额格式」的文本做兜底；是否真的越权由上游裁剪决定
  if (AMOUNT_PATTERN.test(text) && !canReadField(user, 'project.quotation') && !canReadField(user, 'opportunity.amount')) {
    return DENIED_REPLY;
  }
  return text;
}
