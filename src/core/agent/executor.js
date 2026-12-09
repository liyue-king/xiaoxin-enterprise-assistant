/** D4：私有执行 grant。只有 confirmExecution 可签发，JSON/模型不能构造。 */
const GRANTS = new WeakSet();
const PRIVATE = Symbol('agentExecutionGrant');
export function issueExecutionGrant({ confirmationId, operationKey, actorUserId, scopeKey }) {
  const grant = Object.freeze({ [PRIVATE]: true, confirmationId, operationKey, actorUserId, scopeKey });
  GRANTS.add(grant);
  return grant;
}
export function hasExecutionGrant(grant) { return Boolean(grant && GRANTS.has(grant)); }
export async function executeAgentCapability(capabilityId, actor, params, grant) {
  if (!hasExecutionGrant(grant)) return { ok: false, code: 'EXECUTION_GRANT_REQUIRED' };
  if (!actor?.userid || String(actor.userid) !== String(grant.actorUserId)) return { ok: false, code: 'GRANT_ACTOR_MISMATCH' };
  const { executeCapability } = await import('../capabilities/index.js');
  const result = await executeCapability(capabilityId, actor, { ...(params || {}), operationKey: grant.operationKey, confirmed: true });
  if (result && result.ok === false && /timeout|timed out|network|unknown|socket|lost/i.test(String(result.message || ''))) {
    return { ok: false, code: 'EXECUTE_UNKNOWN', message: result.message, result };
  }
  return result;
}
