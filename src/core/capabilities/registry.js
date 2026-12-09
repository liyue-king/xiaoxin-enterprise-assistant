// 统一业务能力目录（CAP-xxx）：Bot 只能调用这里注册的动作，禁止任意 API/PATCH。
const CAPS = new Map();

import { consumeConfirmation } from '../agent/confirmation.js';
import { featureDisabled, isCapabilityEnabled } from '../releaseProfile.js';

export function registerCapabilities(list) {
  let n = 0;
  for (const c of list || []) {
    if (!c || !c.id || typeof c.handler !== 'function') throw new Error('invalid capability: ' + (c && c.id));
    if (CAPS.has(c.id)) throw new Error('duplicate capability: ' + c.id);
    CAPS.set(c.id, Object.freeze(c));
    n += 1;
  }
  return n;
}

export function listCapabilities() {
  return [...CAPS.values()]
    .filter((capability) => isCapabilityEnabled(capability.id))
    .map(({ handler, ...meta }) => ({ ...meta, registered: true }));
}

export function getCapability(id) { return CAPS.get(id) || null; }

function validateParams(defs, params = {}) {
  for (const [key, d] of Object.entries(defs || {})) {
    const v = params[key];
    const missingValue = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
    if (d.required && missingValue) return { code: 'MISSING_PARAM', message: `缺少参数：${d.label || key}` };
    if (!missingValue && d.type === 'number' && typeof v !== 'number') return { code: 'BAD_PARAM', message: `${d.label || key} 必须是数字` };
    if (!missingValue && d.type === 'string' && typeof v !== 'string') return { code: 'BAD_PARAM', message: `${d.label || key} 必须是字符串` };
    if (!missingValue && d.type === 'array' && !Array.isArray(v)) return { code: 'BAD_PARAM', message: `${d.label || key} 必须是数组` };
  }
  return null;
}

export async function executeCapability(id, user, params = {}, context = {}) {
  const c = CAPS.get(id);
  if (!c) return { ok: false, code: 'CAPABILITY_NOT_FOUND', capabilityId: id };
  if (!isCapabilityEnabled(id)) return { ...featureDisabled('capability', id), capabilityId: id };
  if (!user || !String(user.userid || '').trim()) return { ok: false, code: 'MISSING_USER', capabilityId: id };
  const bad = validateParams(c.params, params || {});
  if (bad) return { ok: false, code: bad.code, message: bad.message, capabilityId: id };
  if (c.mode === 'WRITE' || c.mode === 'APPROVE') {
    if (params.confirmationToken) {
      const business = { ...params };
      delete business.confirmationToken;
      delete business.confirmed;
      const cfm = consumeConfirmation(params.confirmationToken, user, id, business);
      if (!cfm.ok) return { ok: false, code: cfm.code, capabilityId: id };
    } else if (c.mode === 'APPROVE' && params.confirmed !== true) {
      return { ok: false, code: 'CONFIRMATION_REQUIRED', capabilityId: id };
    }
  }
  try {
    const started = Date.now();
    const result = await c.handler(user, params || {}, context || {});
    const { recordTool } = await import('../agent/trace.js');
    recordTool({ name: c.name, capabilityId: id, ok: result?.ok !== false, ms: Date.now() - started, resultRef: result?.id || result?.opportunity?.id || result?.result?.id || null, errorCode: result?.code || null });
    // handler 可能以 {ok:false,code} 返回业务失败（不是抛错）；不得包成成功
    if (result && typeof result === 'object' && result.ok === false) {
      return { ok: false, capabilityId: id, code: result.code || 'CAPABILITY_FAILED', message: result.message || result.code || '能力执行失败', result };
    }
    // 部分成功（如参与人写入失败）不得当作全成功
    if (result && typeof result === 'object' && result.partial === true) {
      return { ok: false, capabilityId: id, code: 'PARTIAL_SUCCESS', partial: true, message: '部分成功，请查看明细', result };
    }
    return { ok: true, capabilityId: id, result };
  } catch (e) {
    return { ok: false, capabilityId: id, code: e.code || 'CAPABILITY_FAILED', message: e.message };
  }
}
