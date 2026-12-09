import { decideWecomBind } from '../src/core/identity/service.js';

/**
 * 管理 API 的企微绑定审批处理器。身份、邮箱、姓名和唯一性校验统一由
 * decideWecomBind 的事务完成，路由层只负责管理员鉴权和 HTTP 状态映射。
 */
export function handleAdminWecomBindDecision({ user, requestId, approve = true } = {}) {
  if (!user || user.roleCode !== 'admin') {
    return { status: 403, body: { ok: false, code: 'FORBIDDEN' } };
  }
  const id = String(requestId || '').trim();
  if (!id) {
    return { status: 400, body: { ok: false, code: 'MISSING_REQUEST_ID' } };
  }
  const body = decideWecomBind(id, {
    approve: approve !== false,
    actorId: user.userid,
  });
  const status = body.ok
    ? 200
    : body.code === 'NOT_FOUND'
      ? 404
      : body.code === 'FORBIDDEN'
        ? 403
        : 400;
  return { status, body };
}
