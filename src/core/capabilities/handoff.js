// 交接能力模块（CAP-060/061/063/064/065）。
// 只编排 stageHandoff 现有服务，权限与状态机由服务层负责；不伪造成功。
import * as SH from '../collab/stageHandoff.js';

function fail(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}
function unwrap(result, fallback) {
  if (result && typeof result === 'object' && result.ok === false) throw fail(result.code || fallback, result.message || result.code || fallback);
  return result;
}
function need(params, key, code) {
  const v = params?.[key];
  if (v === undefined || v === null || String(v).trim() === '') throw fail(code, '缺少参数：' + key);
  return v;
}

export const capabilities = [
  {
    id: 'CAP-060',
    name: 'handoff.responsibility',
    description: '查询项目/商机当前阶段责任人及交接单详情。',
    intentExamples: ['这个阶段谁负责、交给谁了', '这个项目交接给谁了'],
    params: {
      objectType: { type: 'string', required: true, description: '对象类型：project/opportunity' },
      objectId: { type: 'string', required: true, description: '对象ID' },
      handoffId: { type: 'string', required: false, description: '交接单ID；有则查详情' },
    },
    mode: 'READ',
    handler: async (user, params) => {
      if (params.handoffId) return unwrap(SH.getHandoffById(user, params.handoffId), 'HANDOFF_READ_FAILED');
      return unwrap(SH.getResponsibility(user, { objectType: need(params, 'objectType', 'MISSING_OBJECT_TYPE'), objectId: need(params, 'objectId', 'MISSING_OBJECT_ID') }), 'HANDOFF_READ_FAILED');
    },
  },
  {
    id: 'CAP-061',
    name: 'handoff.preview',
    description: '预览交接条件：目标阶段、接收候选、材料缺口。',
    intentExamples: ['这个项目交到下一阶段还缺什么', '预览一下交接条件'],
    params: {
      objectType: { type: 'string', required: true, description: '对象类型' },
      objectId: { type: 'string', required: true, description: '对象ID' },
      toStage: { type: 'string', required: true, description: '目标阶段' },
      candidateUserid: { type: 'string', required: false, description: '候选接收人' },
      categoryCode: { type: 'string', required: false, description: '类别码' },
      region: { type: 'string', required: false, description: '区域' },
      industry: { type: 'string', required: false, description: '行业' },
    },
    mode: 'READ',
    handler: async (user, params) => unwrap(SH.previewHandoff(user, params), 'HANDOFF_PREVIEW_FAILED'),
  },
  {
    id: 'CAP-062',
    name: 'handoff.prepare',
    description: '准备交接：返回接收候选、清单缺口和受影响任务（只准备，不写正式交接）。',
    intentExamples: ['交给外部合伙人，未完任务保留原负责人', '准备一下这个项目的交接'],
    params: {
      objectType: { type: 'string', required: true, description: '对象类型' },
      objectId: { type: 'string', required: true, description: '对象ID' },
      toStage: { type: 'string', required: true, description: '目标阶段' },
      candidateUserid: { type: 'string', required: false, description: '候选接收人' },
    },
    mode: 'READ',
    handler: async (user, params) => {
      const r = unwrap(SH.previewHandoff(user, params), 'HANDOFF_PREPARE_FAILED');
      return { ...r, prepared: true, formalWrite: false };
    },
  },
  {
    id: 'CAP-063',
    name: 'handoff.submit',    description: '按当前阶段责任创建交接单（提交交接，待审批/待接收）。',
    intentExamples: ['按这个内容提交交接', '把这个项目交给外部合伙人'],
    params: {
      objectType: { type: 'string', required: true, description: '对象类型' },
      objectId: { type: 'string', required: true, description: '对象ID' },
      toStage: { type: 'string', required: true, description: '目标阶段' },
      toUserid: { type: 'string', required: true, description: '接收人userid' },
      handoffPayload: { type: 'object', required: false, description: '交接内容/材料/任务去向' },
      sourceRevision: { type: 'number', required: false, description: '来源版本' },
      expectedAssignmentRevision: { type: 'number', required: false, description: '责任人版本' },
      requestId: { type: 'string', required: false, description: '幂等请求ID' },
      categoryCode: { type: 'string', required: false, description: '类别码' },
      region: { type: 'string', required: false, description: '区域' },
      industry: { type: 'string', required: false, description: '行业' },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(SH.createHandoff(user, params), 'HANDOFF_CREATE_FAILED'),
  },
  {
    id: 'CAP-064',
    name: 'handoff.accept',
    description: '接收当前用户被指定的交接单（需明确确认）。',
    intentExamples: ['我接受这次交接', '确认接收这个交接'],
    params: {
      handoffId: { type: 'string', required: true, description: '交接单ID' },
      acceptedTerms: { type: 'boolean', required: false, description: '接受条款' },
      revision: { type: 'number', required: false, description: '版本' },
      requestId: { type: 'string', required: false, description: '幂等请求ID' },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(SH.acceptHandoff(user, need(params, 'handoffId', 'MISSING_HANDOFF_ID'), params), 'HANDOFF_ACCEPT_FAILED'),
  },
  {
    id: 'CAP-065',
    name: 'handoff.reject',
    description: '退回交接单并记录原因（需明确确认）。',
    intentExamples: ['退回交接，需要补现场资料'],
    params: {
      handoffId: { type: 'string', required: true, description: '交接单ID' },
      reason: { type: 'string', required: true, description: '退回原因' },
    },
    mode: 'APPROVE',
    handler: async (user, params) => unwrap(SH.rejectHandoff(user, need(params, 'handoffId', 'MISSING_HANDOFF_ID'), { reason: need(params, 'reason', 'MISSING_REASON') }), 'HANDOFF_REJECT_FAILED'),
  },
];
