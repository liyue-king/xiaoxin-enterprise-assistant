// 早会能力模块（CAP-066/067/068）。
import * as M from '../collab/meeting.js';

function fail(code, message) { const e = new Error(message || code); e.code = code; return e; }
function unwrap(r, fallback) { if (r && typeof r === 'object' && r.ok === false) throw fail(r.code || fallback, r.message || r.code || fallback); return r; }
function need(p, k, code) { const v = p?.[k]; if (v === undefined || v === null || String(v).trim() === '') throw fail(code, '缺少参数：' + k); return v; }

export const capabilities = [
  {
    id: 'CAP-066',
    name: 'meeting.read',
    description: '查询早会列表、单场详情和行动项。',
    intentExamples: ['昨天早会安排了什么', '看看早会行动项'],
    params: {
      meetingId: { type: 'string', required: false, description: '早会ID；有则查详情/事项' },
      limit: { type: 'number', required: false, description: '列表条数' },
      offset: { type: 'number', required: false, description: '分页偏移' },
    },
    mode: 'READ',
    handler: async (user, params) => {
      if (params.meetingId) {
        const g = unwrap(M.getMeeting(params.meetingId), 'MEETING_READ_FAILED');
        const items = unwrap(M.listMeetingItems(user, { meetingId: params.meetingId }), 'MEETING_ITEMS_FAILED');
        return { meeting: g.meeting || g, items: items.items || [] };
      }
      return unwrap(M.listMeetings(user, { limit: params.limit || 20, offset: params.offset || 0 }), 'MEETING_LIST_FAILED');
    },
  },
  {
    id: 'CAP-067',
    name: 'meeting.parse',
    description: '解析并创建早会纪要及行动项（正式创建，需确认）。',
    intentExamples: ['把这份早会纪要录进去', '新建今天的早会纪要'],
    params: {
      bizDate: { type: 'string', required: true, description: '业务日期 YYYY-MM-DD' },
      rawText: { type: 'string', required: true, description: '纪要原文' },
      organizerUserid: { type: 'string', required: false, description: '组织人' },
      items: { type: 'array', required: false, description: '结构化事项；无则由服务解析' },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(M.parseMeeting(user, { ...params, confirm: true }), 'MEETING_PARSE_FAILED'),
  },
  {
    id: 'CAP-068',
    name: 'meeting.assign',
    description: '确认派发早会行动项（负责人/日期/项目）。',
    intentExamples: ['这几项按纪要分给对应负责人', '把这条派给方案工程师示例'],
    params: {
      itemId: { type: 'string', required: true, description: '行动项ID' },
      ownerUserid: { type: 'string', required: false, description: '负责人ID' },
      ownerName: { type: 'string', required: false, description: '负责人姓名' },
      dueDate: { type: 'string', required: false, description: '截止日期' },
      projectId: { type: 'string', required: false, description: '关联项目' },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(M.assignActionItem(user, need(params, 'itemId', 'MISSING_ITEM_ID'), { ...params, confirm: true }), 'MEETING_ASSIGN_FAILED'),
  },
  { id: 'CAP-111', name: 'meeting.myActions', description: '本人会议待办清单。', intentExamples: ['早会给我安排的事项有哪些'], params: {}, mode: 'READ', handler: async (user) => ({ items: M.listMyActions(user) }) },
  { id: 'CAP-069', name: 'meeting.recordOnly', description: '只回填行动项负责人/日期，不派发任务（assign=false）。', intentExamples: ['这条先记下来，不派任务'], params: { itemId: { type: 'string', required: true }, ownerUserid: { type: 'string', required: false }, ownerName: { type: 'string', required: false }, dueDate: { type: 'string', required: false }, projectId: { type: 'string', required: false } }, mode: 'WRITE', handler: async (user, p) => unwrap(M.assignActionItem(user, need(p, 'itemId', 'MISSING_ITEM_ID'), { ...p, confirm: false }), 'MEETING_RECORD_ONLY_FAILED') },
  { id: 'CAP-070', name: 'meeting.retryAssign', description: '重试派发未建单的早会行动项。', intentExamples: ['重试刚才失败的两项'], params: { itemId: { type: 'string', required: true }, ownerUserid: { type: 'string', required: false }, ownerName: { type: 'string', required: false }, dueDate: { type: 'string', required: false }, projectId: { type: 'string', required: false } }, mode: 'APPROVE', handler: async (user, p) => unwrap(M.assignActionItem(user, need(p, 'itemId', 'MISSING_ITEM_ID'), { ...p, confirm: true }), 'MEETING_RETRY_ASSIGN_FAILED') },
];
