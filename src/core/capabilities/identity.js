// 注册/绑定能力（CAP-096~100）。
import * as ID from '../identity/service.js';
import { workbenchUrl } from '../workbenchLinks.js';
function fail(c, m) { const e = new Error(m || c); e.code = c; return e; }
function unwrap(r, f) { if (r && typeof r === 'object' && r.ok === false) throw fail(r.code || f, r.message || r.code || f); return r; }
function need(p, k, c) { const v = p?.[k]; if (v === undefined || v === null || String(v).trim() === '') throw fail(c, '缺少参数：' + k); return v; }

export const capabilities = [
  { id: 'CAP-101', name: 'account.workbenchLink', description: '生成登录后的工作台入口深链（不收集密码）。', intentExamples: ['打开我的控制台'], params: {}, mode: 'SECURE_FLOW', handler: async () => ({ url: workbenchUrl('home') }) },
  { id: 'CAP-096', name: 'identity.register', description: '提交注册/开通申请，不直接建账号。', intentExamples: ['帮我申请开通账号'], params: { email: { type: 'string', required: true }, name: { type: 'string', required: false }, requestedRole: { type: 'string', required: false } }, mode: 'SECURE_FLOW', handler: async (user, p) => unwrap(ID.submitRegistration({ provider: 'email', externalId: need(p, 'email', 'MISSING_EMAIL'), name: p.name || '' }, { requestedRole: p.requestedRole || 'sales' }), 'REGISTER_FAILED') },
  { id: 'CAP-097', name: 'identity.requests', description: '查询待审批注册申请。', intentExamples: ['有哪些账号等我审核'], params: { status: { type: 'string', required: false } }, mode: 'ADMIN_READ', handler: async (user, p) => ({ items: ID.listRequests(p.status || 'PENDING') }) },
  { id: 'CAP-098', name: 'identity.decide', description: '批准/拒绝账号申请。', intentExamples: ['批准这位同事的账号申请'], params: { requestId: { type: 'string', required: true }, approve: { type: 'boolean', required: true }, role: { type: 'string', required: false }, note: { type: 'string', required: false } }, mode: 'ADMIN', handler: async (user, p) => unwrap(ID.decideRequest(need(p, 'requestId', 'MISSING_REQUEST_ID'), { approve: p.approve, role: p.role, actorRole: user.roleCode, actorId: user.userid, note: p.note }), 'REGISTER_DECIDE_FAILED') },
  { id: 'CAP-099', name: 'identity.wecomBinds', description: '查询企微绑定申请。', intentExamples: ['哪些企微绑定等确认'], params: { status: { type: 'string', required: false } }, mode: 'ADMIN_READ', handler: async (user, p) => ({ items: ID.listWecomBindRequests(p.status || 'PENDING') }) },
  { id: 'CAP-100', name: 'identity.wecomDecide', description: '批准/拒绝企微绑定。', intentExamples: ['确认这个绑定申请'], params: { requestId: { type: 'string', required: true }, approve: { type: 'boolean', required: true } }, mode: 'ADMIN', handler: async (user, p) => unwrap(ID.decideWecomBind(need(p, 'requestId', 'MISSING_REQUEST_ID'), { approve: p.approve, actorId: user.userid }), 'WECOM_BIND_DECIDE_FAILED') },
];
