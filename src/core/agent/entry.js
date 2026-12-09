import { isFullRelease } from '../releaseProfile.js';

/** D1: 固定入口模式选择。首版只允许 Agent，完整版本才允许 legacy 回退。 */
export function selectMode({ actor, channel = 'simulation', mode = null } = {}) {
  if (!actor?.userid) return 'legacy';
  if (!isFullRelease()) return 'agent';
  const modeEnv = String(process.env.BOT_AGENT_MODE || 'agent').toLowerCase();
  // 模拟容器可显式覆盖 agent/legacy；生产请求仍由服务端模式决定。
  const simulatedMode = ['agent', 'legacy'].includes(String(mode || '').toLowerCase());
  const effective = (simulatedMode && process.env.BOT_SIMULATION === '1') ? String(mode).toLowerCase() : modeEnv;
  if (effective !== 'agent') return 'legacy';
  const allow = String(process.env.BOT_AGENT_ALLOW_USERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const identityValues = new Set([
    String(actor?.userid || '').trim(),
    String(actor?.name || '').trim(),
  ].filter(Boolean));
  if (allow.length && !allow.some((value) => identityValues.has(value))) return 'legacy';
  return 'agent';
}
export function agentEnabled() {
  return !isFullRelease() || String(process.env.BOT_AGENT_MODE || 'agent').toLowerCase() === 'agent';
}
