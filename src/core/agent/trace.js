/** 运行轨迹：traceId 贯穿入口/编排/工具；trace 查询仅测试接口受控暴露。 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
const als = new AsyncLocalStorage();
const STORE = new Map();
export function newTraceId() { return 'trace-' + crypto.randomUUID(); }
export function runWithTrace(meta, fn) {
  const traceId = meta.traceId || newTraceId();
  const rec = { traceId, source: meta.source || 'unknown', route: meta.route || 'unknown', codeHash: meta.codeHash || 'dev', startedAt: new Date().toISOString(), toolCalls: [], events: [] };
  STORE.set(traceId, rec);
  return als.run({ rec }, async () => { try { return await fn(traceId); } finally { rec.endedAt = new Date().toISOString(); } });
}
export function setTraceRoute(route) { const c = als.getStore(); if (c?.rec) c.rec.route = String(route); }
export function setTraceCodeHash(h) { const c = als.getStore(); if (c?.rec) c.rec.codeHash = String(h); }
export function recordTool({ name, capabilityId, ok, ms, resultRef, status, errorCode } = {}) {
  const c = als.getStore(); if (!c?.rec) return;
  c.rec.toolCalls.push({ name: name || '', capabilityId: capabilityId || '', ok: ok !== false, status: status || (ok === false ? 'error' : 'ok'), ms: Number(ms || 0), resultRef: resultRef == null ? null : String(resultRef), errorCode: errorCode || null, at: new Date().toISOString() });
}
export function recordEvent(event = {}) {
  const c = als.getStore(); if (!c?.rec) return;
  c.rec.events.push({ ...event, at: new Date().toISOString() });
}
export function getTrace(traceId) { return STORE.get(String(traceId)) || null; }
export function publicTrace(traceId) {
  const r = getTrace(traceId); if (!r) return null;
  return { traceId: r.traceId, source: r.source, route: r.route, codeHash: r.codeHash, startedAt: r.startedAt, endedAt: r.endedAt, toolCalls: r.toolCalls.map((x) => ({ ...x })), events: r.events.slice(-50) };
}
