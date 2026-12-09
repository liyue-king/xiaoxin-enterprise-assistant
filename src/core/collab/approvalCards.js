import { ensureCollab } from './schema.js';
import { identityEntry, resolveUser, canDoAction } from '../authz.js';
import { decideExtension } from './actions.js';
import { workbenchUrl } from '../workbenchLinks.js';

const rejectReasons = new Map([
  ['ext_more', '请补充延期依据'],
  ['ext_date', '请重新评估完成日期'],
]);

function consoleLink(row) {
  const url = workbenchUrl('tasks');
  return url ? { card_action: { type: 1, url }, jump_list: [{ type: 1, title: '查看详情 / 在控制台办理', url }] } : {};
}

export function extensionCard(row, chooseReason = false) {
  const data = JSON.parse(row.payload);
  const description = [data.title || data.taskId, data.requester,
    (data.oldDue || '未设置') + ' → ' + data.newDue, data.reason].filter(Boolean).join('\n');
  return {
    card_type: 'button_interaction',
    task_id: row.id,
    ...consoleLink(row),
    main_title: { title: chooseReason ? '选择退回原因' : '任务延期申请', desc: description.slice(0, 120) },
    button_list: chooseReason
      ? [...rejectReasons].map(([key, text]) => ({ key, text, style: 2 })).concat({ key: 'ext_back', text: '返回' })
      : [{ key: 'ext_approve', text: '批准延期', style: 1 }, { key: 'ext_reject', text: '退回并说明', style: 2 }],
  };
}

export async function handleApprovalClick(client, frame) {
  const actor = frame.body?.from?.userid;
  const { task_id: cardId, event_key: key } = frame.body?.event || {};
  if (!cardId || identityEntry(actor)?.verified !== true) return;
  const db = ensureCollab();
  const row = db.prepare("SELECT * FROM outbox WHERE id=? AND event='extension.requested' AND recipient_user_id=?").get(cardId, actor);
  if (!row) return;
  const user = resolveUser(actor);
  if (!canDoAction(user, 'task.extend_approve')) return;
  const extId = row.dedupe_key?.replace(/^extreq:/, '');
  const lookup = db.prepare('SELECT status FROM extensions WHERE id=?');
  const ext = lookup.get(extId);
  if (!ext) return;
  if (ext.status === 'PENDING') {
    if (key === 'ext_reject' || key === 'ext_back') {
      return client.updateTemplateCard(frame, extensionCard(row, key === 'ext_reject'), [actor]);
    }
    if (key !== 'ext_approve' && !rejectReasons.has(key)) return;
    const result = decideExtension(user, extId, { approve: key === 'ext_approve', note: rejectReasons.get(key) || '' });
    if (!result.ok && result.code !== 'BAD_STATE') throw Error(result.message);
  }
  const status = lookup.get(extId).status;
  await client.updateTemplateCard(frame, {
    task_id: cardId, card_type: 'text_notice', ...consoleLink(row),
    main_title: { title: status === 'APPROVED' ? '延期已批准' : '申请已退回', desc: JSON.parse(row.payload).taskId },
  }, [actor]);
}
