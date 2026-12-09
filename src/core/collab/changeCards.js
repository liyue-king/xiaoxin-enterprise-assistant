import * as CD from './changeDraft.js';
import { executeConfirmedDraft } from './changeExecutor.js';
import { ensureCollab } from './schema.js';
import { identityEntry, resolveUser } from '../authz.js';
import { objectDeepLink } from '../workbenchLinks.js';

const labels = { PENDING_CONFIRM: '待确认', READY: '已修改，请重新提交', EXECUTING: '正在办理', CONFIRMED: '已确认', SUCCEEDED: '已完成', PARTIAL: '部分成功，请核对', UNKNOWN: '结果待核查，勿重复办理', FAILED: '执行失败，请查看原因', REJECTED: '已退回', CANCELLED: '已取消', EXPIRED: '已过期' };
function links(id) {
  const link = objectDeepLink({
    objectType: 'change_draft',
    id: String(id || ''),
  });
  const url = link?.url;
  return url ? { card_action: { type: 1, url }, jump_list: [{ type: 1, title: '查看详情 / 修改 / 办理', url }] } : {};
}
function itemText(it) {
  let value = it.newValue;
  if (it.field === 'payload') {
    try {
      const payload = typeof value === 'string' ? JSON.parse(value) : value;
      const subject = payload?.name || payload?.customer || payload?.title || payload?.companyId || '新增申请';
      return `申请内容：${subject}`;
    } catch {
      return '申请内容：新增申请';
    }
  }
  if (it.field === 'createTask') {
    try { const v = JSON.parse(value); return `任务：${v.text}\n负责人：${v.ownerName || '未定'}\n期限：${v.dueDate || '未定'}`; } catch { return ''; }
  }
  return `${it.field}：${it.oldValue ?? '空'} → ${value ?? '空'}`;
}
export function changeCard(row) {
  const p = JSON.parse(row.payload);
  const user = resolveUser(row.recipient_user_id);
  const view = CD.getDraft(p.draftId, user);
  if (!view.ok || view.draft.view !== 'FULL') return null;
  const d = view.draft;
  const stale = p.revision !== d.revision || p.payloadHash !== d.payloadHash;
  const text = (view.items || []).map(itemText).join('\n');
  // 只有完整显示、当前有权限且版本匹配的整单，才提供直接确认按钮。
  const direct = row.event === 'change.requested' && d.status === 'PENDING_CONFIRM' && !stale && view.hasConfirm && !view.hiddenFields?.length && text.length > 0 && text.length <= 180;
  const audit = [
    d.initiatorName ? `发起人：${d.initiatorName}` : null,
    d.approverName ? `审核人：${d.approverName}` : null,
  ].filter(Boolean).join(' · ');
  const body = [audit, text].filter(Boolean).join('\n');
  const isCreateRequest = ['opportunity_intake', 'project_intake', 'customer_intake', 'contact_intake']
    .includes(String(d.targetType || ''));
  return {
    task_id: row.id, card_type: direct ? 'button_interaction' : 'text_notice',
    main_title: {
      title: stale
        ? '原确认卡已失效'
        : (isCreateRequest ? `${d.targetLabel || '新增申请'}审核` : '变更' + (labels[d.status] || d.status)),
      desc: `版本 ${d.revision} · ${d.itemCount} 项`,
    },
    sub_title_text: body.slice(0, 180) + (body.length > 180 ? '…请打开详情核对完整内容' : ''),
    ...links(p.draftId),
    ...(direct ? { button_list: [{ key: 'change_confirm', text: '确认执行', style: 1 }, { key: 'change_reject', text: '退回修改', style: 2 }] } : {}),
  };
}

export async function handleChangeCardClick(client, frame) {
  const { task_id: id, event_key: key } = frame.body?.event || {};
  if (!String(key || '').startsWith('change_')) return false;
  const actor = frame.body?.from?.userid;
  if (identityEntry(actor)?.verified !== true) return true;
  const row = ensureCollab().prepare("SELECT * FROM outbox WHERE id=? AND event='change.requested' AND recipient_user_id=?").get(id, actor);
  if (!row) return true;
  const p = JSON.parse(row.payload), user = resolveUser(actor);
  const current = changeCard(row);
  if (!current?.button_list) {
    if (current) await client.updateTemplateCard(frame, current, [actor]);
    return true;
  }
  let r;
  if (key === 'change_reject') r = CD.reject(user, p.draftId, { reason: '确认人在企微卡片退回，请修改后重新提交', requestId: row.id + ':reject' });
  else if (key === 'change_confirm') r = CD.confirm(user, p.draftId, { revision: p.revision, expectedPayloadHash: p.payloadHash, requestId: row.id + ':confirm' });
  else return true;
  // 先更新卡片响应点击；远端执行可超过企微更新回调的时间窗口。
  await client.updateTemplateCard(frame, {
    task_id: row.id, card_type: 'text_notice', ...links(p.draftId),
    main_title: { title: !r.ok ? '未执行，请查看详情' : key === 'change_reject' ? '已退回修改' : '已确认，正在办理', desc: !r.ok ? r.message : '最终结果将另行通知；也可打开控制台查看。' },
  }, [actor]).catch(() => {});
  if (r.ok && !r.replayed && r.status === 'CONFIRMED') await executeConfirmedDraft(user, p.draftId, r.executionList);
  return true;
}
