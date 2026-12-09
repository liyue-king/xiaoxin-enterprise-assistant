// 统一能力工具目录：CAP → 模型可读 schema → 受控执行。
import { listCapabilities, executeCapability } from '../capabilities/index.js';

const JSON_TYPES = { string: 'string', number: 'number', boolean: 'boolean', array: 'array', object: 'object' };
const RESERVED = new Set(['user', 'userid', 'role', 'roles', 'confirmed', 'confirmationToken', 'operationKey', 'tenantId']);

export function toolNameOf(cap) {
  return String(cap.name || cap.id).replace(/[^A-Za-z0-9_.-]/g, '_');
}

function paramSchema(def) {
  const p = { type: JSON_TYPES[def.type] || 'string', description: def.description || def.label || '' };
  if (def.enum) p.enum = def.enum;
  if (def.items) p.items = { type: JSON_TYPES[def.items.type] || 'string' };
  if (def.nullable) p.nullable = true;
  return p;
}

export function listToolSchemas({ user } = {}) {
  return listCapabilities().filter((cap) => {
    // 有显式角色白名单时先过滤；没有时保留，执行层仍会做授权。
    if (Array.isArray(cap.roles) && user?.roleCode && !cap.roles.includes(user.roleCode)) return false;
    return true;
  }).map((cap) => {
    const properties = {}; const required = [];
    for (const [key, def] of Object.entries(cap.params || {})) {
      if (RESERVED.has(key)) continue;
      properties[key] = paramSchema(def);
      if (def.required) required.push(key);
    }
    return {
      name: toolNameOf(cap), capabilityId: cap.id, description: cap.description || cap.name,
      mode: cap.mode,
      input_schema: { type: 'object', properties, required, additionalProperties: false },
      requiredPermissions: cap.requiredPermissions || (cap.mode === 'READ' ? [] : ['write']),
      confirmationPolicy: cap.mode === 'WRITE' ? 'server_confirmation' : (cap.mode === 'APPROVE' ? 'approval' : 'none'),
      idempotencyStrategy: cap.mode === 'READ' ? 'none' : 'operation_key',
    };
  });
}

export function searchTools(query, { user, limit = 10, domain } = {}) {
  const q = String(query || '').trim();
  const all = listToolSchemas({ user }).filter((t) => !domain || String(t.name).startsWith(domain + '.') || String(t.description).includes(domain));
  const search = { name: 'search_tools', capabilityId: 'agent.search_tools', description: '发现可用业务工具', mode: 'READ', input_schema: { type: 'object', properties: { query: { type: 'string' }, domain: { type: 'string' } }, required: ['query'], additionalProperties: false }, requiredPermissions: [], confirmationPolicy: 'none', idempotencyStrategy: 'none' };
  if (!q) return [search, ...all.slice(0, limit)];
  const words = new Set(q.split(/[\s,，。；;]+/).filter(Boolean));
  for (const w of [...words]) if (/[\u4e00-\u9fa5]/.test(w) && w.length > 2) for (let i = 0; i < w.length - 1; i++) words.add(w.slice(i, i + 2));
  const scored = all.map((t) => { const text = `${t.name} ${t.description} ${t.capabilityId}`.toLowerCase(); let s = 0; for (const w of words) if (text.includes(w.toLowerCase())) s++; return { t, s }; }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  return [search, ...scored.slice(0, limit).map((x) => x.t)];
}
export const findTools = searchTools;

export async function executeTool(nameOrId, user, args = {}, opts = {}) {
  if (nameOrId === 'search_tools' || nameOrId === 'agent.search_tools') {
    return { ok: true, tools: searchTools(args.query || '', { user, limit: args.limit || 10, domain: args.domain }).filter((t) => t.name !== 'search_tools') };
  }
  const schemas = listToolSchemas({ user });
  const schema = schemas.find((s) => s.name === nameOrId || s.capabilityId === nameOrId);
  if (!schema) return { ok: false, code: 'TOOL_NOT_ALLOWED', name: nameOrId };
  const cap = listCapabilities().find((c) => c.id === schema.capabilityId);
  if (!cap) return { ok: false, code: 'UNKNOWN_CAPABILITY', capabilityId: schema.capabilityId };
  for (const k of Object.keys(args || {})) if (RESERVED.has(k)) return { ok: false, code: 'RESERVED_FIELD', field: k };
  if (opts.confirmationToken) args = { ...args, confirmationToken: opts.confirmationToken, confirmed: true };
  if (cap.mode !== 'READ' && !opts.confirmationToken && !args.confirmationToken) return { ok: false, code: 'CONFIRMATION_REQUIRED', capabilityId: cap.id, tool: schema.name };
  return executeCapability(cap.id, user, args);
}
