/**
 * 早会纪要 → 行动项 → 个人待办（V2 说明 §5）——数据层 + 业务服务层。
 *
 * 模型：
 *   mtg_meetings        一封纪要（含正文指纹，用于重复转发识别）
 *   mtg_action_items    从纪要中抽出的行动项（可待澄清 / 已分派 / 已建任务）
 *
 * 约定：
 *   · 统一返回 {ok:true,...} 或 {ok:false,code,message}（与 customers / funnel / actions 一致）。
 *   · 派单需要目标 owner 明确；无法定位（重名/项目组）→ 保持 PENDING_ASSIGN，不猜。
 *   · 重复转发不重复建：meetings 用 fingerprint 去重，action items 用 meeting_id + 原文规范化去重。
 *   · 模型/启发式抽不出的项不丢，标记待澄清（PENDING_ASSIGN + reason）。
 *   · 任务接收人只见本人事项（listMyActions 按 owner_userid / owner_name 过滤）。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import {
  canDoAction,
  findUserByName,
  nameOfUserid,
  resolveUser,
} from '../authz.js';
import { createTaskRecord } from '../repo.js';
import { paginate } from './paginate.js';
import { createDraft as cdCreateDraft, submitForConfirm as cdSubmitForConfirm } from './changeDraft.js';
import { check as gateCheck, IMPLEMENT_ACTIONS } from './implementationGate.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message) => ({ ok: false, code, message });

function ensure() {
  return ensureCollab();
}

// 派单权限：仅管理层/方案岗可把会议事项派单给他人（V2 §5「只能派给自己或有权限的人」）。
// admin/partner 全权；solution 可派技术类；其余（rd/commerce/finance/sales）不可向他人派单。
const ASSIGN_ROLES = new Set(['admin', 'partner', 'solution']);
export function canAssign(user) {
  if (!user) return false;
  if (user.level >= 100) return true;
  return ASSIGN_ROLES.has(user.roleCode);
}

// ------------------------------------------------------------------
// 规范化与指纹
// ------------------------------------------------------------------
/** 正文规范化：去空白、去常见标点、统一换行，返回稳定字符串。 */
export function normalizeText(s) {
  return String(s == null ? '' : s)
    .replace(/\r\n?/g, '\n')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。、；：！？,.;:!?"'“”‘’（）()【】\[\]《》<>—\-·…]/g, '')
    .trim();
}

/** 简单确定性哈希（FNV-1a 32 位），用于生成正文指纹。 */
export function fingerprintOf(rawText) {
  const norm = normalizeText(rawText);
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'fp-' + h.toString(16).padStart(8, '0');
}

/** 行动项去重键：原文规范化。 */
function itemKey(text) {
  return normalizeText(text) || String(text || '');
}

// ------------------------------------------------------------------
// 启发式抽取
// ------------------------------------------------------------------
const DUE_PATTERN = /(今天|明天|后天|本周[一二三四五六日天]?|下周[一二三四五六日天]?|周一|周二|周三|周四|周五|周六|周日|\d{1,2}月\d{1,2}[日号]|\d{1,2}[:：]\d{2}|\d{1,2}点(?:半|\d{1,2}分)?|\d{1,2}号|\d{4}-\d{1,2}-\d{1,2})/;

/** 从一段话里找"人名"候选：查用户表已知姓名，或"张三/李四"式 2-3 字以称谓结尾。 */
function detectOwner(segment) {
  // 1) 已知用户姓名优先
  const cfg = [
    '管理员甲', '外部合伙人', '方案工程师示例', '研发工程师示例', '管理员乙', '商务专员示例', '财务专员示例',
  ];
  for (const name of cfg) {
    if (segment.startsWith(name) || segment.includes(name)) return { ownerName: name };
  }
  // 2) 形如"张三""李小明"开头 + 常见动作/称谓，抓 2-3 个汉字的开头
  const m = segment.match(/^([\u4e00-\u9fa5]{2,3})(?=[\s，,。：:]|$|负责|补充|联系|跟进|整理|准备|确认|提交|完成|对接|安排|今天|明天|本周|下周)/);
  if (m) {
    // 排除明显非人名（如"明天""本周""需要"）
    const stop = new Set(['明天', '今天', '后天', '本周', '下周', '需要', '负责', '项目', '整体', '大家']);
    if (!stop.has(m[1])) return { ownerName: m[1] };
  }
  return { ownerName: null };
}

/**
 * 从 rawText 启发式抽取行动项。
 * 切分：按换行/分号（；/;）分段；每段识别 owner（开头人名）、due（含时间词），剩余为 text。
 */
export function heuristicExtract(rawText) {
  const raw = String(rawText || '');
  const segments = raw
    .split(/[\n；;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const seg of segments) {
    let rest = seg;
    const { ownerName } = detectOwner(seg);
    if (ownerName && rest.startsWith(ownerName)) rest = rest.slice(ownerName.length).trim();
    // 日期
    let dueDate = null;
    const dm = rest.match(DUE_PATTERN);
    if (dm) dueDate = dm[1];
    // 事项正文：去掉开头的连接词/标点
    let text = rest.replace(/^[，,、:：\s]+/, '').replace(/[，,、。；;\s]+$/, '').trim();
    if (!text) text = seg;
    out.push({
      text,
      ownerName: ownerName || null,
      dueDate,
      evidence: seg,
    });
  }
  return out;
}

// ------------------------------------------------------------------
// 解析纪要
// ------------------------------------------------------------------
/** 姓名是否可唯一定位到真实成员（排除项目组/团队/大家/未知等非具体人）。 */
const NON_PERSON_NAME = /^(项目组|团队|大家|全员|各位|相关(人员|同事)?|负责人|待定|未知)$/;
function canUniquelyResolveOwner(name) {
  const nm = String(name == null ? '' : name).trim();
  if (!nm) return false;
  if (NON_PERSON_NAME.test(nm)) return false;
  return Boolean(findUserByName(nm));
}

function verifiedUser(userid, field) {
  const id = String(userid || '').trim();
  if (!id) return null;
  try {
    return resolveUser(id);
  } catch {
    throw Object.assign(new Error(`${field} 不是已认证员工`), { code: 'INVALID_USER' });
  }
}

function normalizeConfirmerUserids(userids, organizerUserid) {
  const values = Array.isArray(userids) ? userids : [];
  const out = [];
  for (const value of values) {
    const user = verifiedUser(value, '指定确认人');
    if (!user || String(user.userid) === String(organizerUserid || '')) continue;
    if (!out.includes(String(user.userid))) out.push(String(user.userid));
  }
  return out;
}

function isGlobalMeetingAdmin(user) {
  return Number(user?.level || 0) >= 100
    || ['admin', 'partner'].includes(String(user?.roleCode || ''));
}

/**
 * @param user {userid,name,roleCode,level}
 * @param p    {bizDate, rawText, organizerUserid?, recorderUserid?, confirmerUserids?, items?}
 *             items: [{text, ownerName?, dueDate?, projectId?, evidence?}] 结构化输入优先
 */
export async function parseMeeting(user, {
  bizDate,
  rawText,
  organizerUserid,
  recorderUserid,
  confirmerUserids = [],
  items,
  channelId = null,
  channelType = 'web',
} = {}) {
  if (!user) return fail('FORBIDDEN', '无权限');
  const db = ensure();
  if (confirmerUserids != null && !Array.isArray(confirmerUserids)) {
    return fail('INVALID_CONFIRMERS', '指定确认人必须是 userid 数组');
  }
  const requestedOrganizerUserid = String(organizerUserid || user.userid || '');
  const requestedRecorderUserid = String(recorderUserid || '');
  const requestedConfirmerUserids = (Array.isArray(confirmerUserids) ? confirmerUserids : [])
    .map(String);
  const assignsOtherIdentity = !isGlobalMeetingAdmin(user) && (
    (requestedOrganizerUserid && requestedOrganizerUserid !== String(user.userid || ''))
    || (requestedRecorderUserid && requestedRecorderUserid !== String(user.userid || ''))
    || requestedConfirmerUserids.some((userid) => userid !== String(user.userid || ''))
  );
  if (assignsOtherIdentity) {
    return fail('FORBIDDEN', '只有管理员可代填主持人、记录人或指定确认人');
  }

  const text = String(rawText || '');
  const fp = fingerprintOf(text);

  // 重复转发识别：同指纹已存在 → 直接返回，不重复解析
  const exist = db.prepare('SELECT * FROM mtg_meetings WHERE fingerprint=?').get(fp);
  if (exist) {
    return ok({ duplicate: true, meetingId: exist.id });
  }

  // 抽取行动项：结构化 items 优先，否则启发式
  let extracted;
  if (Array.isArray(items)) {
    extracted = items.map((it) => ({
      text: String(it?.text || '').trim(),
      ownerName: it?.ownerName ? String(it.ownerName).trim() : null,
      dueDate: it?.dueDate ? String(it.dueDate).trim() : null,
      projectId: it?.projectId ? String(it.projectId).trim() : null,
      evidence: it?.evidence ? String(it.evidence) : null,
      taskCategory: it?.taskCategory === 'implementation' ? 'implementation' : 'presales',
    }));
  } else {
    extracted = heuristicExtract(text);
  }

  const meetingId = uid('mtg');
  const ts = nowSql();
  // 组织人：优先用显式 organizerUserid 对应的姓名；否则记当前用户
  let organizer = user;
  if (organizerUserid) {
    try {
      organizer = verifiedUser(organizerUserid, '会议主持人');
    } catch (error) {
      return fail(error.code || 'INVALID_USER', error.message);
    }
  }
  const finalOrganizerUserid = organizer?.userid ? String(organizer.userid) : null;
  const organizerName = organizer?.name || null;
  let recorder = null;
  if (recorderUserid) {
    try {
      recorder = verifiedUser(recorderUserid, '会议记录人');
    } catch (error) {
      return fail(error.code || 'INVALID_USER', error.message);
    }
  }
  let confirmers;
  try {
    confirmers = normalizeConfirmerUserids(confirmerUserids, finalOrganizerUserid);
  } catch (error) {
    return fail(error.code || 'INVALID_USER', error.message);
  }

  db.exec('BEGIN');
  const inserted = [];
  try {
    db.prepare(`INSERT INTO mtg_meetings
      (id,biz_date,organizer_userid,organizer_name,recorder_userid,confirm_userids_json,
       source,raw_text,fingerprint,status,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      meetingId,
      bizDate ? String(bizDate) : null,
      finalOrganizerUserid,
      organizerName,
      recorder?.userid ? String(recorder.userid) : '',
      JSON.stringify(confirmers),
      'wecom_forward',
      text,
      fp,
      'PARSED',
      ts,
    );

    const seen = new Set();
    const insItem = db.prepare(`INSERT OR IGNORE INTO mtg_action_items
      (id,meeting_id,text,owner_userid,owner_name,due_date,project_id,evidence,task_category,status,task_id,reason,norm_key,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

    for (const it of extracted) {
      if (!it.text) continue;
      // 去重键含负责人：同一件事派给不同的人不应被合并丢弃（P1-2）
      const key = itemKey((it.ownerName ? String(it.ownerName) + '|' : '') + it.text);
      if (seen.has(key)) continue;
      seen.add(key);

      // owner 定位：姓名精确到用户表 → 回填 userid
      let ownerUserid = null;
      let ownerName = it.ownerName || null;
      if (ownerName) {
        const u = findUserByName(ownerName);
        if (u) ownerUserid = u.userid;
      }
      const dueDate = it.dueDate || null;

      // 初始状态：先落 PENDING_ASSIGN（等待确认/自动派单）；缺负责人/日期 → 带 reason
      const hasOwner = Boolean(ownerName);
      const hasDue = Boolean(dueDate && !Number.isNaN(Date.parse(dueDate)));
      let reason = null;
      if (!hasOwner && !hasDue) reason = '缺负责人或日期';
      else if (!hasOwner) reason = '缺负责人';
      else if (!hasDue) reason = '缺日期';

      const id = uid('ai');
      // 受控任务类型：显式传入优先，否则默认 presales（旧行为不变）
      const taskCategory = it.taskCategory === 'implementation' ? 'implementation' : 'presales';
      const r = insItem.run(
        id, meetingId, it.text, ownerUserid, ownerName, dueDate, it.projectId || null,
        it.evidence || null, taskCategory, 'PENDING_ASSIGN', null, reason, key, ts, ts,
      );
      if (r.changes > 0) {
        inserted.push({ id, text: it.text, ownerName, dueDate, taskCategory, status: 'PENDING_ASSIGN', reason });
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    // 并发兜底：指纹唯一约束冲突 → 返回已存在
    const again = db.prepare('SELECT * FROM mtg_meetings WHERE fingerprint=?').get(fp);
    if (again) return ok({ duplicate: true, meetingId: again.id });
    return fail('MEETING_WRITE_FAILED', `纪要写入失败：${e?.message || e}`);
  }

  // 关闭纪要入口的"提前自动写任务"路径（细则 §2/§4/§5）：
  // 明确项（组织者授权 + 负责人唯一 + 日期可解析 + text 非空）不再直接建单，
  // 改为生成【变更草稿(changeDraft)】并提交待确认（PENDING_CONFIRM），
  // 等话事人在确认中心确认后，由确认执行层（executor）再调用 assignActionItem 真正建单。
  // 非明确项（非授权组织者 / 项目组 / 未知负责人 / 缺日期）→ 仍 PENDING_ASSIGN + reason，不生成草稿。
  const draftIds = [];
  const orgCanAssign = canAssign(user);
  for (const it of inserted) {
    if (it.status !== 'PENDING_ASSIGN') continue; // 新插入恒为 PENDING_ASSIGN
    // 明确性判据（与旧自动派单条件一致，仅不再建单）
    let notReady = null;
    if (!orgCanAssign) notReady = '当前用户非授权会议组织者，保持待补';
    else if (!it.text) notReady = '事项为空';
    else if (!canUniquelyResolveOwner(it.ownerName)) notReady = '负责人无法唯一定位（重名/项目组/未知），保持待补';
    else if (!it.dueDate || Number.isNaN(Date.parse(it.dueDate))) notReady = '缺日期或日期不可解析，保持待补';

    if (notReady) {
      it.reason = it.reason || notReady;
      continue; // 非明确项：不生成草稿，留 PENDING_ASSIGN 待补
    }

    // 明确项：生成一条含单一变更项的草稿（targetType=meeting_item，targetId=行动项 id）。
    // 新值携带建单所需全部信息（负责人/日期/文本），供确认后 executor 还原建单。
    let draftId = null;
    try {
      const ownerUserid = findUserByName(it.ownerName)?.userid || null;
      const dr = cdCreateDraft(user, {
        channelType,
        channelId,
        targetType: 'meeting_item',
        targetId: it.id,
        items: [{
          field: 'createTask',
          oldValue: null,
          newValue: JSON.stringify({
            meetingId,
            itemId: it.id,
            text: it.text,
            ownerName: it.ownerName,
            ownerUserid,
            dueDate: it.dueDate,
          }),
          evidence: it.evidence || null,
          op: 'task.report_progress',
        }],
        sourceIds: [meetingId, it.id],
        expiresInMs: 7 * 24 * 60 * 60 * 1000, // 7 天有效（纪要事项可能稍晚确认）
      });
      if (dr && dr.ok) {
        draftId = dr.id;
        // 提交待确认（确认人=orgCanAssign 的当前用户本人的角色），status → PENDING_CONFIRM
        const sub = cdSubmitForConfirm(user, draftId, {
          confirmers: [{ userid: user.userid || null, role: user.roleCode || null }],
          expiresInMs: 7 * 24 * 60 * 60 * 1000,
        });
        if (!(sub && sub.ok)) {
          // 提交失败：草稿已建但不进待确认，标记待补原因（不假装已排期）
          it.reason = `草稿已建但提交确认失败：${sub?.message || sub?.code || '未知'}`;
        } else {
          it.reason = '已生成待确认草稿，待话事人确认后建单';
        }
        draftIds.push(draftId);
      } else {
        it.reason = it.reason || `生成变更草稿失败：${dr?.message || dr?.code || '未知'}`;
      }
    } catch (e) {
      it.reason = it.reason || `生成变更草稿失败：${e?.message || e}`;
    }
  }

  // autoDispatched 恒为 0（不再自动建单）；pending = 未确认/待补项数
  // （明确项此时状态仍 PENDING_ASSIGN，仅附带草稿；确认执行后才转 CREATED）
  const pendingCount = inserted.filter((x) => x.status !== 'CREATED').length;
  return ok({ meetingId, items: inserted, autoDispatched: 0, pending: pendingCount, draftIds });
}

/**
 * 主持人或管理员维护会议记录人与指定确认人。
 * 确认权限每次操作时重新读取，前端字段不构成权限。
 */
export function setMeetingConfirmers(user, meetingId, {
  recorderUserid,
  confirmerUserids,
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '无权限');
  const db = ensure();
  const meeting = db.prepare('SELECT * FROM mtg_meetings WHERE id=?').get(
    String(meetingId || ''),
  );
  if (!meeting) return fail('NOT_FOUND', '纪要不存在');
  const organizer = String(meeting.organizer_userid || '');
  const global = Number(user.level || 0) >= 100
    || ['admin', 'partner'].includes(String(user.roleCode || ''));
  if (!global && organizer !== String(user.userid)) {
    return fail('FORBIDDEN', '只有会议主持人或管理员可维护确认人');
  }
  let nextRecorderUserid = String(meeting.recorder_userid || '');
  if (recorderUserid !== undefined) {
    nextRecorderUserid = '';
  }
  if (recorderUserid) {
    try {
      const recorder = verifiedUser(recorderUserid, '会议记录人');
      nextRecorderUserid = recorder?.userid ? String(recorder.userid) : '';
    } catch (error) {
      return fail(error.code || 'INVALID_USER', error.message);
    }
  }
  let confirmers = [];
  if (confirmerUserids === undefined) {
    try {
      const existing = JSON.parse(meeting.confirm_userids_json || '[]');
      confirmers = Array.isArray(existing) ? existing.map(String) : [];
    } catch {
      confirmers = [];
    }
  } else {
    try {
      confirmers = normalizeConfirmerUserids(confirmerUserids, organizer);
    } catch (error) {
      return fail(error.code || 'INVALID_USER', error.message);
    }
  }
  db.prepare(`
    UPDATE mtg_meetings
    SET recorder_userid=?,confirm_userids_json=?
    WHERE id=?
  `).run(
    nextRecorderUserid,
    JSON.stringify(confirmers),
    meeting.id,
  );
  return ok({
    meetingId: meeting.id,
    recorderUserid: nextRecorderUserid || null,
    confirmerUserids: confirmers,
  });
}

// ------------------------------------------------------------------
// 分派 / 确认 → 建任务
// ------------------------------------------------------------------
/**
 * @param user   {userid,name,roleCode,level}
 * @param itemId 行动项 id
 * @param p      {ownerUserid?, ownerName?, dueDate?, projectId?, confirm?}
 */
export async function assignActionItem(user, itemId, { ownerUserid, ownerName, dueDate, projectId, confirm } = {}) {
  if (!canAssign(user)) return fail('FORBIDDEN', '无权限派单');
  const db = ensure();
  const item = db.prepare('SELECT * FROM mtg_action_items WHERE id=?').get(itemId);
  if (!item) return fail('NO_ITEM', '行动项不存在');

  // 幂等：已有 task_id → 直接返回，不再建
  if (item.task_id) {
    return ok({ taskId: item.task_id, status: item.status, idempotent: true });
  }

  // 目标 owner 必须可定位到真实成员（userid / name 至少一个且能在用户表命中）
  const inputName = (ownerName != null ? String(ownerName).trim() : '') || item.owner_name || '';
  const inputUserid = (ownerUserid != null ? String(ownerUserid).trim() : '') || (ownerName != null ? '' : item.owner_userid || '');
  if (!inputName && !inputUserid) {
    return fail('NO_OWNER', '缺少负责人，无法派单');
  }
  // 解析为真实成员：排除「项目组/大家/全员」等非具体人，避免"猜"派单
  const NON_PERSON = /^(项目组|团队|大家|全员|各位|相关(人员|同事)?|负责人|待定|未知)$/;
  if (inputName && NON_PERSON.test(inputName)) {
    return fail('NO_OWNER', `负责人「${inputName}」非具体成员，保持待澄清`);
  }
  // 若给了 userid：必须在 USERS 中（通过 findUserByName 反查姓名验证存在性）
  let finalName = inputName || null;
  let finalUserid = null;
  if (inputUserid) {
    const nm = nameOfUserid(inputUserid);
    if (!nm) return fail('NO_OWNER', `负责人标识「${inputUserid}」未登记，保持待澄清`);
    finalUserid = inputUserid; finalName = nm || finalName;
  } else {
    // 仅给姓名：必须在用户表能唯一定位，否则不猜
    const u = findUserByName(finalName);
    if (!u) return fail('NO_OWNER', `负责人「${finalName}」无法唯一定位，保持待澄清`);
    finalName = u.name; finalUserid = u.userid || null;
  }
  if (!finalName && !finalUserid) {
    return fail('NO_OWNER', '缺少负责人，无法派单');
  }

  // 日期合法（如提供）
  const finalDue = (dueDate != null ? String(dueDate).trim() : '') || item.due_date || null;
  if (finalDue && Number.isNaN(Date.parse(finalDue))) {
    return fail('BAD_DUE', '日期格式非法');
  }

  const finalProject = (projectId != null ? String(projectId).trim() : '') || item.project_id || null;
  const ts = nowSql();

  // 实施类行动项门禁（任务书 §6/§7 服务端不可绕过）：
  // 被标记为实施类（task_category='implementation'）的行动项，在【确认建单】时必须先过合同实施门禁。
  // 被拦截时不建单、不向员工发「立即执行」，返回 blocked（但草稿已保存于 change_drafts，不影响存草稿）。
  if (confirm === true && item.task_category === 'implementation') {
    if (!finalProject) {
      return { ok: false, code: 'CONTRACT_REQUIRED', message: '实施类行动项未绑定项目，不能建单', blockers: [{ code: 'CONTRACT_REQUIRED', message: '实施类行动项缺少项目' }] };
    }
    const gate = gateCheck(user, finalProject, IMPLEMENT_ACTIONS.TASK_CREATE, {});
    if (!gate.allowed) {
      return {
        ok: false,
        code: gate.blockers[0]?.code || 'IMPLEMENTATION_BLOCKED',
        blocked: true,
        blockers: gate.blockers,
        contractId: gate.contractId,
        message: `未通过合同实施门禁，暂不能建实施任务：${gate.blockers.map((b) => b.message).join('；')}`,
      };
    }
  }

  // 未确认：只回填 owner/due，保持 PENDING_ASSIGN；保留/重算待澄清原因（不清空）
  if (confirm !== true) {
    let reason = null;
    if (!finalName && !finalUserid) reason = '缺负责人';
    else if (!finalDue) reason = '缺日期';
    db.prepare(`UPDATE mtg_action_items SET owner_userid=?,owner_name=?,due_date=?,project_id=?,status='PENDING_ASSIGN',reason=?,updated_at=? WHERE id=?`)
      .run(finalUserid, finalName, finalDue, finalProject, reason, ts, itemId);
    return ok({ taskId: null, status: 'PENDING_ASSIGN', updated: true });
  }

  // 确认：建 Twenty 任务。先抢占状态防并发双建（P2-1）
  const claim = db.prepare(`UPDATE mtg_action_items SET owner_userid=?,owner_name=?,due_date=?,project_id=?,status='CREATING',updated_at=? WHERE id=? AND task_id IS NULL AND status!='CREATING'`)
    .run(finalUserid, finalName, finalDue, finalProject, ts, itemId);
  if (claim.changes === 0) {
    const cur = db.prepare('SELECT task_id,status FROM mtg_action_items WHERE id=?').get(itemId);
    if (cur && cur.task_id) return ok({ taskId: cur.task_id, status: 'CREATED', idempotent: true });
    return fail('IN_PROGRESS', '该事项正在派发中，请稍后刷新');
  }
  const title = `${finalName || finalUserid || ''}${item.text}`;
  try {
    const task = globalThis.__BOT_TEST_TASK_FACTORY__
      ? await globalThis.__BOT_TEST_TASK_FACTORY__({ title, projectId: finalProject || undefined, assigneeName: finalName || undefined, dueAt: finalDue || undefined })
      : await createTaskRecord({
        title,
        projectId: finalProject || undefined,
        assigneeName: finalName || undefined,
        dueAt: finalDue || undefined,
      });
    if (!task || !task.id) throw new Error('createTaskRecord 未返回任务 id');
    db.prepare(`UPDATE mtg_action_items SET owner_userid=?,owner_name=?,due_date=?,project_id=?,status='CREATED',task_id=?,reason=?,updated_at=? WHERE id=?`)
      .run(finalUserid, finalName, finalDue, finalProject, task.id, null, ts, itemId);
    // V2 §5：明确项写入个人待办并通知被派单人（走 outbox，worker 外发；未认证收件人由 worker 如实标 FAILED）
    try {
      db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
        `ob-meet-${task.id}`, 'task.assigned', finalUserid || finalName || null,
        JSON.stringify({ taskId: task.id, title, meetingItem: item.text, assignee: finalName || null, by: user.name }), 'PENDING',
        `meetassign:${task.id}`, nowSql(),
      );
    } catch { /* 通知写失败不影响建任务结果 */ }
    return ok({ taskId: task.id, status: 'CREATED' });
  } catch (e) {
    db.prepare(`UPDATE mtg_action_items SET owner_userid=?,owner_name=?,due_date=?,project_id=?,status='FAILED',reason=?,updated_at=? WHERE id=?`)
      .run(finalUserid, finalName, finalDue, finalProject, `建任务失败：${e?.message || e}`, ts, itemId);
    return fail('TASK_CREATE_FAILED', `建任务失败：${e?.message || e}`);
  }
}

// ------------------------------------------------------------------
// 读取
// ------------------------------------------------------------------
export function listMeetings(user, { limit = 20, offset = 0 } = {}) {
  const db = ensure();
  const rows = db.prepare(`SELECT m.*, (SELECT COUNT(*) FROM mtg_action_items a WHERE a.meeting_id=m.id) AS item_count FROM mtg_meetings m ORDER BY m.created_at DESC`).all();
  for (const r of rows) r.itemCount = r.item_count;
  const page = paginate(rows, { limit, offset });
  return { items: page.items, total: page.total, limit: page.limit, offset: page.offset, hasMore: page.hasMore };
}

export function getMeeting(meetingId) {
  const db = ensure();
  const meeting = db.prepare('SELECT * FROM mtg_meetings WHERE id=?').get(meetingId);
  if (!meeting) return fail('NO_MEETING', '纪要不存在');
  const items = db.prepare('SELECT * FROM mtg_action_items WHERE meeting_id=? ORDER BY created_at,id').all(meetingId);
  return ok({ meeting, items });
}

export function listMeetingItems(user, { meetingId, status } = {}) {
  const db = ensure();
  let sql = 'SELECT * FROM mtg_action_items WHERE 1=1';
  const args = [];
  if (meetingId) { sql += ' AND meeting_id=?'; args.push(meetingId); }
  if (status) { sql += ' AND status=?'; args.push(status); }
  sql += ' ORDER BY created_at,id';
  const rows = db.prepare(sql).all(...args);
  return { items: rows, total: rows.length };
}

/** 任务接收人只见本人事项：owner_userid === userid 或 owner_name === name。 */
export function listMyActions(user) {
  if (!user) return { items: [], total: 0 };
  const db = ensure();
  const rows = db.prepare(
    'SELECT * FROM mtg_action_items WHERE owner_userid=? OR owner_name=? ORDER BY created_at,id',
  ).all(user.userid || '', user.name || '');
  return { items: rows, total: rows.length };
}

// ------------------------------------------------------------------
// 修订（改派 / 改期 / 改文本），保留历史到 reason
// ------------------------------------------------------------------
export function reviseActionItem(user, itemId, { ownerName, dueDate, text } = {}) {
  if (!canAssign(user)) return fail('FORBIDDEN', '无权限修订');
  const db = ensure();
  const item = db.prepare('SELECT * FROM mtg_action_items WHERE id=?').get(itemId);
  if (!item) return fail('NO_ITEM', '行动项不存在');

  const sets = [];
  const args = [];
  const history = [];
  if (ownerName != null) {
    const nm = String(ownerName).trim();
    if (nm !== (item.owner_name || '')) history.push(`负责人 ${item.owner_name || '空'}→${nm}`);
    const u = nm ? findUserByName(nm) : null;
    sets.push('owner_name=?'); args.push(nm || null);
    sets.push('owner_userid=?'); args.push(u ? u.userid : null);
  }
  if (dueDate != null) {
    const dd = String(dueDate).trim();
    if (Number.isNaN(Date.parse(dd))) return fail('BAD_DUE', '日期格式非法');
    if (dd !== (item.due_date || '')) history.push(`截止 ${item.due_date || '空'}→${dd}`);
    sets.push('due_date=?'); args.push(dd || null);
  }
  if (text != null) {
    const tx = String(text).trim();
    if (tx && tx !== item.text) history.push('事项文本已修订');
    if (tx) { sets.push('text=?'); args.push(tx); sets.push('norm_key=?'); args.push(itemKey(tx)); }
  }
  if (!sets.length) return ok({ id: itemId, changed: false });

  const prevReason = item.reason ? `${item.reason};` : '';
  const newReason = history.length ? `${prevReason}修订:${history.join('、')}` : item.reason;
  sets.push('reason=?'); args.push(newReason);
  sets.push('updated_at=?'); args.push(nowSql());
  args.push(itemId);
  db.prepare(`UPDATE mtg_action_items SET ${sets.join(',')} WHERE id=?`).run(...args);
  const updated = db.prepare('SELECT * FROM mtg_action_items WHERE id=?').get(itemId);
  return ok({ id: itemId, changed: true, item: updated });
}

// ------------------------------------------------------------------
// 测试用
// ------------------------------------------------------------------
export function __resetMeetingForTest() {
  const db = ensure();
  db.exec('DELETE FROM mtg_action_items; DELETE FROM mtg_meetings;');
  return db;
}
