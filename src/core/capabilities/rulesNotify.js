// 规则与通知能力（CAP-090~095、113、114）。
import * as R from '../rules.js';
import * as OB from '../crm/outbox.js';
import * as NW from '../collab/notifyWorker.js';
function fail(c, m) { const e = new Error(m || c); e.code = c; return e; }
function unwrap(r, f) { if (r && typeof r === 'object' && r.ok === false) throw fail(r.code || f, r.message || r.code || f); return r; }
function need(p, k, c) { const v = p?.[k]; if (v === undefined || v === null || String(v).trim() === '') throw fail(c, '缺少参数：' + k); return v; }

export const capabilities = [
  { id: 'CAP-090', name: 'rule.draft', description: '创建规则草稿（不立即生效）。', intentExamples: ['起草新的提醒规则'], params: { text: { type: 'string', required: true }, reason: { type: 'string', required: false }, scope: { type: 'string', required: false } }, mode: 'ADMIN', handler: async (user, p) => unwrap(R.createRuleDraft(user, p), 'RULE_DRAFT_FAILED') },
  { id: 'CAP-091', name: 'rule.test', description: '隔离试验规则草稿。', intentExamples: ['测试这版规则'], params: { id: { type: 'string', required: true }, testUser: { type: 'string', required: false } }, mode: 'ADMIN', handler: async (user, p) => unwrap(R.testRuleDraft(user, need(p, 'id', 'MISSING_RULE_ID'), { testUser: p.testUser }), 'RULE_TEST_FAILED') },
  { id: 'CAP-092', name: 'rule.publish', description: '正式发布规则版本。', intentExamples: ['发布这版已通过试验的规则'], params: { id: { type: 'string', required: true } }, mode: 'ADMIN', handler: async (user, p) => unwrap(R.publishRuleRelease(user, need(p, 'id', 'MISSING_RULE_ID')), 'RULE_PUBLISH_FAILED') },
  { id: 'CAP-093', name: 'rule.rollback', description: '回滚规则版本。', intentExamples: ['回滚到上一版规则'], params: { releaseIdOfVersion: { type: 'string', required: true } }, mode: 'ADMIN', handler: async (user, p) => unwrap(R.rollbackRuleRelease(user, need(p, 'releaseIdOfVersion', 'MISSING_RELEASE_ID')), 'RULE_ROLLBACK_FAILED') },
  { id: 'CAP-094', name: 'rule.stageRules', description: '查询阶段分配规则（只读）。', intentExamples: ['技术阶段怎么分配负责人'], params: {}, mode: 'ADMIN_READ', handler: async () => ({ releases: R.listRuleReleases() }) },
  { id: 'CAP-095', name: 'notify.requeue', description: '重试失败通知（已成功不重复）。', intentExamples: ['重试这条发送失败的通知'], params: {}, mode: 'ADMIN', handler: async () => unwrap(NW.requeueFailedOutbox(), 'NOTIFY_REQUEUE_FAILED') },
  { id: 'CAP-113', name: 'notify.outbox', description: '通知失败队列与状态。', intentExamples: ['哪些通知没有发出去'], params: { limit: { type: 'number', required: false } }, mode: 'ADMIN_READ', handler: async (user, p) => ({ items: OB.listOutbox(p.limit || 50) }) },
  { id: 'CAP-114', name: 'rule.releases', description: '规则版本与发布历史。', intentExamples: ['当前生效的是哪版规则'], params: {}, mode: 'ADMIN_READ', handler: async () => ({ releases: R.listRuleReleases() }) },
];
