/**
 * 无权限人员的新增申请（项目/客户/联系人）。
 *
 * 复用 change_drafts 的审核协议：先落草稿，再把草稿提交给有对应业务权限的
 * 审核人；审核通过后由 changeExecutor 调用真实创建服务。草稿同时保留
 * 发起人、审核人、申请内容和确认记录，满足审计留痕要求。
 */
import { uid } from './schema.js';
import { createDraft, submitForConfirm } from './changeDraft.js';
import { canDoAction, identityEntry, listVerifiedUsers } from '../authz.js';

const KINDS = Object.freeze({
  project: { targetType: 'project_intake', action: 'project.create', op: 'project.intake_create', label: '新增项目' },
  customer: { targetType: 'customer_intake', action: 'crm.write', op: 'customer.create', label: '新增客户' },
  contact: { targetType: 'contact_intake', action: 'crm.write', op: 'contact.create', label: '新增联系人' },
});

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

function resolveApprover(user, action, explicit = '') {
  const raw = String(explicit || '').trim();
  let entry = raw ? identityEntry(raw) : null;
  if (!entry && raw) {
    entry = listVerifiedUsers().find((item) => String(item.name || '') === raw) || null;
  }
  if (raw && !entry) return fail('APPROVER_NOT_FOUND', `找不到审核人：${raw}`);
  if (!entry) {
    entry = listVerifiedUsers().find((item) => (
      item.role === 'admin' && String(item.userid || '') !== String(user?.userid || '')
    )) || null;
  }
  if (!entry) return fail('NO_APPROVER', '没有可用的审核人，请联系管理员');
  const probe = {
    userid: entry.userid,
    name: entry.name,
    roleCode: entry.role,
    level: entry.level ?? (entry.role === 'admin' ? 100 : 0),
  };
  if (!canDoAction(probe, action)) {
    return fail('APPROVER_FORBIDDEN', `「${entry.name || entry.userid}」没有该业务审核权限`);
  }
  return ok({ userid: entry.userid, name: entry.name || entry.userid });
}

/**
 * 创建并立即提交一条新增申请。无权限用户调用方只负责提交申请，不直接写业务表。
 */
export function createApprovalRequest(user, {
  kind,
  payload = {},
  approverUserid = '',
  channelType = 'web',
  channelId = null,
  requestId = null,
} = {}) {
  const spec = KINDS[String(kind || '').toLowerCase()];
  if (!spec) return fail('INVALID_KIND', '不支持的新增申请类型');
  const approver = resolveApprover(user, spec.action, approverUserid);
  if (!approver.ok) return approver;
  if (String(approver.userid) === String(user?.userid || '')) {
    return fail('APPROVER_IS_SELF', '审核人不能是发起人自己');
  }
  const targetId = `approval:${kind}:${requestId || uid('req')}`;
  const created = createDraft(user, {
    channelType,
    channelId,
    targetType: spec.targetType,
    targetId,
    requestId,
    approverUserid: approver.userid,
    approverName: approver.name,
    items: [{
      field: 'payload',
      oldValue: null,
      newValue: { ...payload, requestedBy: user?.userid || null, requestedByName: user?.name || null },
      op: spec.op,
    }],
  });
  if (!created.ok) return created;
  const submitted = submitForConfirm(user, created.id, {
    confirmers: [{ userid: approver.userid, op: spec.action, scope: null }],
  });
  if (!submitted.ok) return submitted;
  return ok({
    draftId: created.id,
    status: 'PENDING_CONFIRM',
    requiresApproval: true,
    kind,
    label: spec.label,
    approverUserid: approver.userid,
    approverName: approver.name,
    submittedTo: approver.userid,
    submittedToName: approver.name,
    message: `已提交给${approver.name}审核`,
  });
}

export function approvalKindOfTarget(targetType) {
  const value = String(targetType || '');
  if (value === 'project_intake') return 'project';
  if (value === 'customer_intake') return 'customer';
  if (value === 'contact_intake') return 'contact';
  return null;
}
