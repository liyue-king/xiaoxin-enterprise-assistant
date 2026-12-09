// 资产能力（CAP-086~089、112）。
import * as H from '../collab/hrAssets.js';
function fail(c, m) { const e = new Error(m || c); e.code = c; return e; }
function unwrap(r, f) { if (r && typeof r === 'object' && r.ok === false) throw fail(r.code || f, r.message || r.code || f); return r; }
function need(p, k, c) { const v = p?.[k]; if (v === undefined || v === null || String(v).trim() === '') throw fail(c, '缺少参数：' + k); return v; }

export const capabilities = [
  { id: 'CAP-086', name: 'asset.create', description: '新增资产（编号/类别/金额/保管人）。', intentExamples: ['登记一台相机资产'], params: { assetNo: { type: 'string', required: true }, name: { type: 'string', required: true }, category: { type: 'string', required: false }, amountYuan: { type: 'number', required: false }, ownerUserid: { type: 'string', required: false }, serialNo: { type: 'string', required: false } }, mode: 'WRITE', handler: async (user, p) => unwrap(H.createAsset(user, p), 'ASSET_CREATE_FAILED') },
  { id: 'CAP-087', name: 'asset.checkout', description: '资产领用。', intentExamples: ['这台相机给方案工程师示例领用'], params: { assetId: { type: 'string', required: true }, toUser: { type: 'string', required: true }, note: { type: 'string', required: false } }, mode: 'APPROVE', handler: async (user, p) => unwrap(H.assetAction(user, need(p, 'assetId', 'MISSING_ASSET_ID'), { action: 'checkout', toUser: need(p, 'toUser', 'MISSING_TO_USER'), note: p.note, confirm: true }), 'ASSET_CHECKOUT_FAILED') },
  { id: 'CAP-088', name: 'asset.return', description: '资产归还。', intentExamples: ['这台相机归还了'], params: { assetId: { type: 'string', required: true }, note: { type: 'string', required: false } }, mode: 'APPROVE', handler: async (user, p) => unwrap(H.assetAction(user, need(p, 'assetId', 'MISSING_ASSET_ID'), { action: 'return', note: p.note, confirm: true }), 'ASSET_RETURN_FAILED') },
  { id: 'CAP-089', name: 'asset.repair', description: '资产送修。', intentExamples: ['这台相机送修'], params: { assetId: { type: 'string', required: true }, note: { type: 'string', required: false } }, mode: 'APPROVE', handler: async (user, p) => unwrap(H.assetAction(user, need(p, 'assetId', 'MISSING_ASSET_ID'), { action: 'repair', note: p.note, confirm: true }), 'ASSET_REPAIR_FAILED') },
  { id: 'CAP-112', name: 'asset.list', description: '资产与人事档案列表。', intentExamples: ['有哪些资产在外借', '看我的人员档案'], params: {}, mode: 'READ', handler: async (user) => ({ assets: H.listAssets(), profiles: H.listProfiles(user) }) },
];
