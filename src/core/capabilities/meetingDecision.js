import { findMeetingDecisionCandidates } from '../collab/meetingDecision.js';
import {
  confirmDecision,
  createDecisionCandidate,
  linkDecisionActionItems,
  voidDecision,
} from '../collab/formalDecisions.js';
import { setMeetingConfirmers } from '../collab/meeting.js';

function unwrap(result, fallback) {
  if (result && result.ok === false) {
    const error = new Error(result.message || result.code || fallback);
    error.code = result.code || fallback;
    throw error;
  }
  return result;
}

export const capabilities = [
  {
    id: 'CAP-119',
    name: 'meeting.decisionCandidates',
    description: '查询当前员工有权查看的正式决定、纪要线索和本人行动项。',
    intentExamples: [
      '上次会议定了什么',
      '早会还有哪些行动项没完成',
    ],
    params: {
      query: { type: 'string', required: false },
      projectId: { type: 'string', required: false },
      companyId: { type: 'string', required: false },
      dateFrom: { type: 'string', required: false },
      dateTo: { type: 'string', required: false },
      limit: { type: 'number', required: false },
    },
    mode: 'READ',
    handler: async (user, params, context) => findMeetingDecisionCandidates({
      user,
      params,
      signal: context?.signal,
    }),
  },
  {
    id: 'CAP-120',
    name: 'meeting.decisionCandidateCreate',
    description: '从有权限的纪要原话创建待确认决定候选。',
    intentExamples: ['把会议里确定的补测安排登记为决定候选'],
    params: {
      meetingId: { type: 'string', required: true },
      statement: { type: 'string', required: true },
      sourceQuote: { type: 'string', required: true },
      sourceLocator: { type: 'object', required: false },
      projectId: { type: 'string', required: false },
      companyId: { type: 'string', required: false },
      supersedesDecisionId: { type: 'string', required: false },
      effectiveAt: { type: 'string', required: false },
    },
    mode: 'WRITE',
    handler: async (user, params) => unwrap(
      createDecisionCandidate(user, params),
      'DECISION_CANDIDATE_FAILED',
    ),
  },
  {
    id: 'CAP-121',
    name: 'meeting.decisionConfirm',
    description: '会议组织人或管理员确认决定；替代关系原子生效。',
    intentExamples: ['确认这条会议决定'],
    params: {
      decisionId: { type: 'string', required: true },
      expectedRevision: { type: 'number', required: true },
      effectiveAt: { type: 'string', required: false },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(
      confirmDecision(user, params),
      'DECISION_CONFIRM_FAILED',
    ),
  },
  {
    id: 'CAP-122',
    name: 'meeting.decisionVoid',
    description: '会议组织人或管理员作废已确认决定并保留原因。',
    intentExamples: ['作废这条会议决定'],
    params: {
      decisionId: { type: 'string', required: true },
      expectedRevision: { type: 'number', required: true },
      reason: { type: 'string', required: true },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(
      voidDecision(user, params),
      'DECISION_VOID_FAILED',
    ),
  },
  {
    id: 'CAP-123',
    name: 'meeting.decisionLinkActions',
    description: '把同一会议且项目一致的行动项关联到正式决定。',
    intentExamples: ['把这两项行动加到刚才的决定下面'],
    params: {
      decisionId: { type: 'string', required: true },
      actionItemIds: { type: 'array', required: true },
      expectedRevision: { type: 'number', required: true },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(
      linkDecisionActionItems(user, params),
      'DECISION_ACTION_LINK_FAILED',
    ),
  },
  {
    id: 'CAP-124',
    name: 'meeting.confirmers.set',
    description: '会议主持人或管理员设置记录人与指定确认人，后续正式决定由这些已认证人员确认。',
    intentExamples: ['把研发工程师示例设为这次会议记录人', '指定商务专员示例确认这次会议决定'],
    params: {
      meetingId: { type: 'string', required: true },
      recorderUserid: { type: 'string', required: false },
      confirmerUserids: { type: 'array', required: false },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(
      setMeetingConfirmers(user, params.meetingId, {
        recorderUserid: params.recorderUserid,
        confirmerUserids: params.confirmerUserids,
      }),
      'MEETING_CONFIRMERS_FAILED',
    ),
  },
];
