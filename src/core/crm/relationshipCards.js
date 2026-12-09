// T06 机器人离线卡片协议：由机器人解析意图后调用，生成“记录沟通/新增联系人/引荐”草稿卡结构。
// 确认动作统一走既有服务端点 /api/crm/interactions（T01 鉴权/T02 幂等），不绕过服务直写 Twenty。
export const REL_INTENTS = ['record_visit', 'add_contact', 'referral'];

export function buildRelationshipDraft(input) {
  const { intent, companyName, personName, summary, needStatus, dueAt, user } = input || {};
  if (!REL_INTENTS.includes(intent)) { const e = new Error('INVALID_INTENT'); e.code = 'INVALID_INTENT'; throw e; }
  const title = intent === 'record_visit' ? '记录沟通' : (intent === 'add_contact' ? '新增联系人' : '记录引荐');
  const fields = [];
  fields.push({ key: 'company', label: '单位', value: companyName || '', required: true });
  if (intent !== 'record_visit') fields.push({ key: 'personName', label: '联系人', value: personName || '', required: true });
  if (intent === 'record_visit') fields.push({ key: 'summary', label: '沟通摘要', value: summary || '', required: true });
  fields.push({ key: 'needStatus', label: '需求状态', value: needStatus || '暂无具体需求' });
  if (dueAt) fields.push({ key: 'dueAt', label: '下次联系', value: dueAt });
  return {
    ok: true,
    type: 'relationship_draft',
    intent,
    title,
    fields,
    actions: [{ id: 'confirm', label: '确认保存', primary: true }, { id: 'cancel', label: '取消' }],
    authorUserid: (user && user.userid) || '',
    confirmEndpoint: '/api/crm/interactions',
  };
}
