/**
 * 商机停滞提醒扫描器。
 *
 * 规则默认关闭，阈值由管理员按阶段配置。扫描只创建待处理实例，不直接
 * 外发。没有可核验互动时跳过，不用同步时间或阶段变更伪造“已联系”。
 */
import { summarizeCrmOpportunity } from '../agent/executiveTools.js';
import { executeCapability } from '../capabilities/index.js';
import { ensureCollab } from '../collab/schema.js';
import {
  createOccurrence,
  findActiveOccurrence,
  listReminderRules,
} from './occurrence.js';

const DAY_MS = 86_400_000;
const TERMINAL_STAGES = new Set([
  'SIGNED',
  'CLOSED',
  'DONE',
  'LOST',
  'CANCELLED',
]);

function integerDays(value) {
  const days = Number(value);
  return Number.isInteger(days) && days >= 1 && days <= 365 ? days : null;
}

function normalizeRule(rule) {
  const config = rule?.config && typeof rule.config === 'object' ? rule.config : {};
  const defaultDays = integerDays(config.defaultDays);
  const stageDays = {};
  if (config.stageDays && typeof config.stageDays === 'object') {
    for (const [stage, value] of Object.entries(config.stageDays)) {
      const days = integerDays(value);
      if (days) stageDays[String(stage).toUpperCase()] = days;
    }
  }
  if (!defaultDays && !Object.keys(stageDays).length) {
    throw Object.assign(new Error('提醒规则必须配置 defaultDays 或 stageDays'), {
      code: 'INVALID_RULE_CONFIG',
    });
  }
  return {
    defaultDays,
    stageDays,
    includeCompanyProxy: config.includeCompanyProxy !== false,
    excludeStages: new Set([
      ...TERMINAL_STAGES,
      ...(Array.isArray(config.excludeStages)
        ? config.excludeStages.map((value) => String(value).toUpperCase())
        : []),
    ]),
    escalationUserId: String(config.escalationUserId || '').trim() || null,
  };
}

function dateValue(value) {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? time : null;
}

function latestEvidence(summary, opportunity, includeCompanyProxy) {
  const direct = summary?.lastEffectiveInteraction || null;
  const proxy = summary?.lastCompanyProxyInteraction || null;
  const directAt = dateValue(direct?.occurredAt);
  const proxyAt = dateValue(proxy?.occurredAt);
  if (directAt != null && (!includeCompanyProxy || proxyAt == null || directAt >= proxyAt)) {
    return { item: direct, at: directAt, evidenceStatus: 'DIRECT' };
  }
  if (includeCompanyProxy && proxyAt != null) {
    return { item: proxy, at: proxyAt, evidenceStatus: 'COMPANY_PROXY' };
  }
  const createdAt = dateValue(opportunity?.createdAt);
  if (createdAt != null) {
    return {
      item: null,
      at: createdAt,
      evidenceStatus: 'NO_CONTACT',
    };
  }
  return null;
}

function normalizedError(error) {
  return {
    code: String(error?.code || 'SCAN_FAILED'),
    message: String(error?.message || error),
  };
}

async function listAllOpportunities({
  actor,
  capabilityExecutor,
  pageSize,
}) {
  const items = [];
  let cursor = null;
  for (let page = 0; page < 100; page += 1) {
    const response = await capabilityExecutor('CAP-030', actor, {
      limit: pageSize,
      ...(cursor ? { cursor } : {}),
    });
    if (!response?.ok) {
      return {
        ok: false,
        code: response?.code || 'OPPORTUNITY_LIST_FAILED',
        message: response?.message || '商机列表读取失败',
        items,
        truncated: false,
      };
    }
    const pageItems = Array.isArray(response.result?.items)
      ? response.result.items
      : [];
    items.push(...pageItems);
    const pageInfo = response.result?.pageInfo || {};
    if (!pageInfo.hasNextPage) {
      return { ok: true, items, truncated: false };
    }
    const next = String(pageInfo.endCursor || '');
    if (!next || next === cursor) {
      return {
        ok: false,
        code: 'OPPORTUNITY_PAGINATION_STALLED',
        message: '商机分页游标异常',
        items,
        truncated: true,
      };
    }
    cursor = next;
  }
  return {
    ok: false,
    code: 'OPPORTUNITY_PAGINATION_LIMIT',
    message: '商机数量超过单次扫描上限',
    items,
    truncated: true,
  };
}

export function isCurrentLostOpportunity(opportunityId) {
  try {
    return Boolean(ensureCollab().prepare(`
      SELECT 1 AS found
      FROM sales_lost_events lost
      WHERE lost.opportunity_id=?
        AND NOT EXISTS (
          SELECT 1 FROM sales_revive_events revived
          WHERE revived.lost_event_id=lost.id
        )
      LIMIT 1
    `).get(String(opportunityId || '')));
  } catch {
    return false;
  }
}

/**
 * @param {object} input
 * @param {object} input.actor 有跨商机只读权限的服务身份（必须来自可信服务端）
 * @param {Function} [input.capabilityExecutor]
 * @param {Date} [input.now]
 * @param {number} [input.limit]
 */
export async function scanOpportunityReminders({
  actor,
  capabilityExecutor = executeCapability,
  now = new Date(),
  limit = 200,
} = {}) {
  if (!actor?.userid) {
    return {
      ok: false,
      code: 'MISSING_SCAN_ACTOR',
      message: '缺少可信扫描身份',
      scanned: 0,
      created: 0,
      skipped: 0,
      errors: [],
    };
  }
  const rules = listReminderRules({ enabledOnly: true })
    .filter((rule) => rule.entityType === 'opportunity');
  if (!rules.length) {
    return {
      ok: true,
      scanned: 0,
      created: 0,
      skipped: 0,
      rules: 0,
      errors: [],
    };
  }
  if (typeof capabilityExecutor !== 'function') {
    return {
      ok: false,
      code: 'MISSING_CAPABILITY_EXECUTOR',
      message: '缺少能力执行器',
      scanned: 0,
      created: 0,
      skipped: 0,
      errors: [],
    };
  }
  const pageSize = Math.min(200, Math.max(1, Number(limit) || 200));
  const listing = await listAllOpportunities({
    actor,
    capabilityExecutor,
    pageSize,
  });
  if (!listing.ok) {
    return {
      ok: false,
      code: listing.code,
      message: listing.message,
      scanned: listing.items.length,
      created: 0,
      skipped: 0,
      truncated: listing.truncated,
      errors: [{
        code: listing.code,
        message: listing.message,
      }],
    };
  }
  const opportunities = listing.items;
  const at = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(at.getTime())) {
    return {
      ok: false,
      code: 'INVALID_SCAN_TIME',
      message: '扫描时间无效',
      scanned: opportunities.length,
      created: 0,
      skipped: 0,
      errors: [],
    };
  }

  const result = {
    ok: true,
    scanned: opportunities.length,
    created: 0,
    skipped: 0,
    rules: rules.length,
    truncated: false,
    errors: [],
  };
  for (const rule of rules) {
    let config;
    try {
      config = normalizeRule(rule);
    } catch (error) {
      result.errors.push({
        ruleId: rule.id,
        ruleKey: rule.ruleKey,
        ...normalizedError(error),
      });
      continue;
    }
    for (const opportunity of opportunities) {
      if (isCurrentLostOpportunity(opportunity.id)) {
        result.skipped += 1;
        continue;
      }
      const stage = opportunity?.stageProjectionUncertain === true
        ? 'CUSTOMER_UNKNOWN'
        : String(opportunity?.stage || '').toUpperCase();
      const thresholdDays = stage === 'CUSTOMER_UNKNOWN'
        ? config.stageDays[stage] || null
        : config.stageDays[stage] || config.defaultDays;
      if (!thresholdDays || config.excludeStages.has(stage)) {
        result.skipped += 1;
        continue;
      }
      if (!opportunity?.id || !opportunity?.ownerUserid) {
        result.skipped += 1;
        continue;
      }
      try {
        const summaryResult = await summarizeCrmOpportunity({
          actor,
          arguments: { id: opportunity.id },
          capabilityExecutor,
        });
        if (!summaryResult?.ok || !summaryResult.item) {
          result.skipped += 1;
          continue;
        }
        const evidence = latestEvidence(
          summaryResult.item,
          opportunity,
          config.includeCompanyProxy,
        );
        if (!evidence) {
          result.skipped += 1;
          continue;
        }
        const dueAt = new Date(evidence.at + thresholdDays * DAY_MS);
        if (dueAt.getTime() > at.getTime()) {
          result.skipped += 1;
          continue;
        }
        const active = findActiveOccurrence({
          ruleId: rule.id,
          entityType: 'opportunity',
          entityId: opportunity.id,
        });
        if (active) {
          result.skipped += 1;
          continue;
        }
        const created = createOccurrence({
          ruleId: rule.id,
          entityType: 'opportunity',
          entityId: opportunity.id,
          ownerUserId: opportunity.ownerUserid,
          escalationUserId: config.escalationUserId,
          roundDueAt: dueAt.toISOString(),
          reason: {
            title: '商机超过规则期限没有新的有效跟进',
            opportunityName: summaryResult.item.name || opportunity.name || null,
            customer: summaryResult.item.customer || opportunity.company || null,
            stage,
            stageName: summaryResult.item.stageName || opportunity.stageName || null,
            stageProjectionUncertain: opportunity.stageProjectionUncertain === true,
            thresholdDays,
            lastEvidenceAt: new Date(evidence.at).toISOString(),
            lastEvidenceType: evidence.item?.type || null,
            lastEvidenceSummary: evidence.item?.summary || null,
            evidenceStatus: evidence.evidenceStatus,
            coverage: summaryResult.item.followup?.coverage || 'PARTIAL',
          },
        });
        if (created.created) result.created += 1;
        else result.skipped += 1;
      } catch (error) {
        result.errors.push({
          ruleId: rule.id,
          opportunityId: opportunity.id,
          ...normalizedError(error),
        });
      }
    }
  }
  return result;
}
