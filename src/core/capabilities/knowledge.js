// 知识库能力（CAP-081~085、116）。
import * as K from '../collab/knowledge.js';
import * as KB from '../kb.js';
function fail(c, m) { const e = new Error(m || c); e.code = c; return e; }
function unwrap(r, f) { if (r && typeof r === 'object' && r.ok === false) throw fail(r.code || f, r.message || r.code || f); return r; }
function need(p, k, c) { const v = p?.[k]; if (v === undefined || v === null || String(v).trim() === '') throw fail(c, '缺少参数：' + k); return v; }

export const capabilities = [
  { id: 'CAP-081', name: 'kb.search', description: '检索有权限的知识文档。', intentExamples: ['找AGV选型资料'], params: { query: { type: 'string', required: true, description: '检索词' }, category: { type: 'string', required: false, description: '知识分类' }, limit: { type: 'number', required: false } }, mode: 'READ',
    handler: async (user, p) => ({ items: unwrap(K.searchDocs(user, need(p, 'query', 'MISSING_QUERY'), { limit: p.limit || 3, category: p.category || null, audience: p.audience || null }), 'KB_SEARCH_FAILED') }) },
  { id: 'CAP-082', name: 'kb.upload', description: '新增知识文档草稿。', intentExamples: ['把这份方案存到知识库'], params: { title: { type: 'string', required: true }, text: { type: 'string', required: true }, category: { type: 'string', required: false }, version: { type: 'string', required: false } }, mode: 'WRITE',
    handler: async (user, p) => unwrap(K.addDocument(user, p), 'KB_UPLOAD_FAILED') },
  { id: 'CAP-083', name: 'kb.publish', description: '发布审核通过的知识文档。', intentExamples: ['发布这份审核通过的文档'], params: { docId: { type: 'string', required: true } }, mode: 'APPROVE', handler: async (user, p) => unwrap(K.publishDoc(user, need(p, 'docId', 'MISSING_DOC_ID')), 'KB_PUBLISH_FAILED') },
  { id: 'CAP-084', name: 'kb.reject', description: '驳回知识文档并记录原因。', intentExamples: ['文档退回，需要补来源'], params: { docId: { type: 'string', required: true }, reason: { type: 'string', required: true } }, mode: 'APPROVE', handler: async (user, p) => unwrap(K.rejectDoc(user, need(p, 'docId', 'MISSING_DOC_ID'), need(p, 'reason', 'MISSING_REASON')), 'KB_REJECT_FAILED') },
  { id: 'CAP-085', name: 'kb.retract', description: '撤回已发布文档（保留历史）。', intentExamples: ['撤回这版过期文档'], params: { docId: { type: 'string', required: true } }, mode: 'APPROVE', handler: async (user, p) => unwrap(K.retractDoc(user, need(p, 'docId', 'MISSING_DOC_ID')), 'KB_RETRACT_FAILED') },
  { id: 'CAP-116', name: 'kb.list', description: '知识文档目录与发布状态。', intentExamples: ['有哪些已发布的技术资料'], params: { status: { type: 'string', required: false } }, mode: 'READ', handler: async (user, p) => ({ items: K.listDocs({ status: p.status, user }) }) },
  { id: 'CAP-115', name: 'org.overview', description: '组织和人员职责查询（知识库组织架构）。', intentExamples: ['技术方案应该找谁'], params: { roleKeyword: { type: 'string', required: false } }, mode: 'READ', handler: async (user, p) => p.roleKeyword ? { duty: KB.roleDuty(p.roleKeyword) } : { overview: KB.orgOverview() } },
];
