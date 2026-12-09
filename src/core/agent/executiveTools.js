import { executeCapability } from '../capabilities/index.js';
import { search as searchCuratedKnowledge } from '../kb.js';
import { ensureCollab } from '../collab/schema.js';
import { findMeetingDecisionCandidates } from '../collab/meetingDecision.js';
import { isSystemAction } from '../collab/salesAnalytics.js';

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

function audienceType(audience) {
  return String(audience?.type || '').trim().toLowerCase();
}

export function privateContextRequired(objectType) {
  return {
    status: 'forbidden',
    ok: false,
    code: 'PRIVATE_CONTEXT_REQUIRED',
    objectType,
    message: '该结果含按个人权限展示的数据，请在小新私聊中查看。',
    items: [],
    total: 0,
    privateEntry: {
      type: 'private_chat',
      label: '私聊查看',
      reason: 'PERSONAL_ACL_SCOPE',
    },
  };
}

export function audienceAllowsAclData(audience) {
  if (audience == null) return true;
  return audienceType(audience) === 'private';
}

function knowledgeFirstPassLimit() {
  const configured = Number(process.env.KNOWLEDGE_FIRST_PASS_LIMIT);
  if (!Number.isInteger(configured) || configured < 1) return 3;
  return Math.min(5, configured);
}

function clampLimit(value, fallback = DEFAULT_LIMIT) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(MAX_LIMIT, Math.max(1, parsed));
}

function text(value, maxLength = 500) {
  return String(value ?? '').trim().slice(0, maxLength);
}

function failed(code, message, fields = {}) {
  return {
    status: 'failed',
    ok: false,
    code,
    message,
    ...fields,
  };
}

function forbidden() {
  return {
    status: 'forbidden',
    ok: false,
    code: 'TOOL_FORBIDDEN',
    message: '当前员工无权使用该工具。',
  };
}

function noMatch(objectType, message) {
  return {
    status: 'no_match',
    ok: false,
    code: 'TOOL_NO_MATCH',
    objectType,
    message,
    items: [],
    total: 0,
  };
}

function unknownResult() {
  return {
    status: 'unknown',
    ok: false,
    code: 'TOOL_RESULT_UNKNOWN',
    message: '工具结果未知，请先核对再重试。',
  };
}

function cancelled() {
  return {
    status: 'cancelled',
    ok: false,
    code: 'TOOL_CANCELLED',
    message: '任务已取消。',
  };
}

function capabilityFailure(result) {
  const code = String(result?.code || 'CAPABILITY_FAILED').toUpperCase();
  if (/FORBIDDEN|UNAUTHORIZED|NOT_ALLOWED/.test(code)) return forbidden();
  if (/NOT_FOUND|NO_MATCH/.test(code)) return noMatch('business_object', '没有找到符合条件的数据。');
  if (code === 'FEATURE_DISABLED') {
    return failed('TOOL_NOT_RELEASED', '该能力尚未在当前版本开放。');
  }
  return failed('TOOL_EXECUTION_FAILED', '业务数据读取失败，请稍后重试。');
}

function searchTokens(raw) {
  const stop = new Set([
    '一个', '一下', '上次', '这个', '那个', '这些', '那些', '项目', '案例',
    '方案', '类似', '相关', '看看', '帮我', '查询', '查找', '搜索', '有没有',
    '什么', '哪个', '哪些', '客户', '公司', '车间',
  ]);
  const values = String(raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .split(/[\s,，。；;：:、/\\|()[\]{}"'“”]+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2 && !stop.has(item));
  const result = new Set();
  for (const value of values) {
    result.add(value);
    if (/[\u4e00-\u9fa5]/.test(value) && value.length >= 4) {
      for (let index = 0; index <= value.length - 2; index += 1) {
        const pair = value.slice(index, index + 2);
        if (!stop.has(pair)) result.add(pair);
      }
    }
  }
  return [...result].slice(0, 40);
}

function matchProject(project, terms) {
  const fields = [
    ['name', project.name, 5],
    ['businessType', project.businessType, 4],
    ['workshop', project.workshop, 4],
    ['requirement', project.requirement, 2],
    ['company', project.company, 3],
    ['projectNumber', project.projectNumber, 4],
  ];
  let score = 0;
  const reasons = [];
  for (const [field, rawValue, weight] of fields) {
    const value = String(rawValue || '').toLowerCase();
    if (!value) continue;
    for (const term of terms) {
      if (!value.includes(term)) continue;
      score += weight + Math.min(3, Math.max(0, term.length - 1));
      reasons.push(field === 'company' ? `客户匹配：${rawValue}` : `内容匹配：${term}`);
      break;
    }
  }
  return {
    score,
    reasons: [...new Set(reasons)].slice(0, 4),
  };
}

export async function findSimilarProjects({
  actor,
  arguments: args = {},
  capabilityExecutor = executeCapability,
  audience = null,
  signal,
} = {}) {
  if (!actor?.userid) return forbidden();
  if (signal?.aborted) return cancelled();
  if (!audienceAllowsAclData(audience)) return privateContextRequired('project');
  const query = text(args.query, 300);
  const industry = text(args.industry, 120);
  const equipment = text(args.equipment, 120);
  const customer = text(args.customer, 200);
  if (!query && !industry && !equipment && !customer) {
    return failed(
      'TOOL_ARGUMENT_INVALID',
      '至少提供 query、industry、equipment 或 customer 之一。',
    );
  }
  const limit = clampLimit(args.limit);
  const result = await capabilityExecutor('CAP-003', actor, {
    includeClosed: true,
    limit: 500,
  }, { signal });
  if (signal?.aborted) return cancelled();
  if (!result?.ok) return capabilityFailure(result);
  const items = Array.isArray(result.result?.items) ? result.result.items : [];
  if (!items.length) {
    return noMatch('project', '当前账号可见项目中没有找到符合条件的历史项目。');
  }

  const combined = [query, industry, equipment, customer].filter(Boolean).join(' ');
  const terms = searchTokens(combined);
  const ranked = [];
  for (const project of items) {
    const matched = matchProject(project, terms);
    if (terms.length && matched.score === 0) continue;
    ranked.push({
      project,
      score: matched.score,
      reasons: matched.reasons.length ? matched.reasons : ['最近可见项目'],
    });
  }
  if (!ranked.length) {
    return noMatch('project', '没有找到与本轮场景足够相似的项目。');
  }
  ranked.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return String(right.project.updatedAt || '').localeCompare(
      String(left.project.updatedAt || ''),
    );
  });
  const matches = ranked.slice(0, limit).map(({ project, reasons }) => ({
    id: text(project.id, 200),
    projectNumber: text(project.projectNumber, 100) || null,
    name: text(project.name, 300),
    stage: text(project.stage, 80) || null,
    stageLabel: text(project.stageLabel, 100) || null,
    customer: text(project.company, 300) || null,
    businessType: text(project.businessType, 160) || null,
    workshop: text(project.workshop, 200) || null,
    requirement: text(project.requirement, 1000) || null,
    updatedAt: text(project.updatedAt, 100) || null,
    matchReasons: reasons,
  }));
  return {
    status: 'ok',
    ok: true,
    objectType: 'project',
    source: 'project_catalog',
    total: matches.length,
    items: matches,
    limitations: [
      '当前仅基于项目主档字段检索，未读取 NAS 原件与历史文档版本。',
      '相似度用于缩小候选范围，正式复用前仍需人工核对项目资料。',
    ],
  };
}

function curatedKnowledgeItem(item) {
  return {
    sourceType: 'curated_knowledge',
    id: text(item.id, 200),
    title: text(item.title, 300),
    category: text(item.category, 120) || null,
    version: null,
    page: null,
    snippet: text(item.text, 1200),
    source: `知识库：${text(item.title, 300)}`,
    updatedAt: null,
  };
}

function publishedKnowledgeItem(item) {
  return {
    sourceType: 'published_document',
    id: text(item.docId, 200),
    title: text(item.title, 300),
    category: text(item.category, 120) || null,
    version: text(item.version, 100) || null,
    page: text(item.page, 100) || null,
    snippet: text(item.snippet, 1200),
    source: text(item.source, 500),
    updatedAt: text(item.updatedAt, 100) || null,
  };
}

export async function searchKnowledge({
  actor,
  arguments: args = {},
  capabilityExecutor = executeCapability,
  audience = null,
  signal,
} = {}) {
  if (!actor?.userid) return forbidden();
  if (signal?.aborted) return cancelled();
  const query = text(args.query, 500);
  if (!query) {
    return failed('TOOL_ARGUMENT_INVALID', 'query 不能为空。');
  }
  const limit = clampLimit(args.limit, knowledgeFirstPassLimit());
  const category = text(args.category, 120) || null;
  const result = await capabilityExecutor('CAP-081', actor, {
    query,
    limit,
    category,
    audience,
  }, { signal });
  if (signal?.aborted) return cancelled();
  let published = [];
  if (result?.ok) {
    published = Array.isArray(result.result?.items) ? result.result.items : [];
  } else {
    const code = String(result?.code || '').toUpperCase();
    if (/FORBIDDEN|UNAUTHORIZED/.test(code)) return forbidden();
    if (!/FEATURE_DISABLED/.test(code)) return capabilityFailure(result);
  }

  const curatedCandidates = searchCuratedKnowledge(query, actor, {
    category,
    limit: MAX_LIMIT,
    audience,
  });
  // Historical cases are generated from project records and do not yet carry
  // a project ACL. Never merge them into general-knowledge results until the
  // project permission layer can authorize each source record.
  const curated = curatedCandidates.filter((item) => (
    String(item?.category || '').trim().toLowerCase() !== 'cases'
  ));
  const withheldCaseCount = curatedCandidates.length - curated.length;
  const deduped = new Map();
  for (const item of published.map(publishedKnowledgeItem)) {
    if (!item.id) continue;
    deduped.set(`${item.sourceType}:${item.id}`, item);
  }
  for (const item of curated.map(curatedKnowledgeItem)) {
    if (!item.id) continue;
    const key = `${item.sourceType}:${item.id}`;
    if (!deduped.has(key)) deduped.set(key, item);
  }
  const items = [...deduped.values()].slice(0, limit);
  if (!items.length) {
    return noMatch('knowledge', '没有找到当前员工有权查看的知识资料。');
  }
  return {
    status: 'ok',
    ok: true,
    objectType: 'knowledge',
    items,
    total: items.length,
    limitations: [
      '当前返回已发布文档和结构化知识条目。',
      ...(
        audience
        && String(audience.type || '').trim().toLowerCase() !== 'private'
          ? ['群聊仅返回公共或公司可见资料，岗位、人员及项目受限正文不会进入群回复。']
          : []
      ),
      ...(withheldCaseCount > 0
        ? ['历史案例尚未绑定项目 ACL，本次已从通用知识结果中排除。']
        : []),
      'NAS 原文件、OCR 解析和跨项目复用授权尚未接入。',
    ],
  };
}

export function findMeetingDecisionEvidence({
  actor,
  arguments: args = {},
  audience = null,
  collab = ensureCollab(),
  signal,
} = {}) {
  if (!audienceAllowsAclData(audience)) {
    return privateContextRequired('meeting_decision');
  }
  return findMeetingDecisionCandidates({
    user: actor,
    params: args,
    collab,
    signal,
  });
}

function latestInteraction(interactions) {
  const valid = interactions
    .filter((item) => {
      const occurredAt = Date.parse(String(item?.occurredAt || ''));
      return Number.isFinite(occurredAt) && text(item?.summary, 1);
    })
    .sort((left, right) => (
      Date.parse(String(right.occurredAt || '')) - Date.parse(String(left.occurredAt || ''))
    ));
  return valid[0] || null;
}

function inactivityDays(lastInteraction, now = new Date()) {
  const occurredAt = Date.parse(String(lastInteraction?.occurredAt || ''));
  if (!Number.isFinite(occurredAt)) return null;
  return Math.max(0, Math.floor((now.getTime() - occurredAt) / 86_400_000));
}

function redactCommercialText(value, maxLength = 1200) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const containsCommercialAmount = /(?:[￥¥]\s*\d|\b(?:RMB|CNY)\s*\d|\d[\d,，]*(?:\.\d+)?\s*(?:元|万元|亿元|万|千元|千|块|k|w)|[零〇一二两三四五六七八九十百千万亿]+\s*(?:元|万元|亿元|万|千元|千|块)|(?:报价|总价|合同额|成交额|预算|单价|金额|回款|付款)\s*[:：]?\s*(?:人民币)?\s*[￥¥]?\s*(?:\d|[零〇一二两三四五六七八九十百千万亿]))/i
    .test(raw);
  return containsCommercialAmount
    ? '[商业金额已隐藏]'
    : raw.slice(0, maxLength);
}

function opportunityProfile(collab, opportunityId) {
  try {
    const row = collab.prepare(`
      SELECT
        number,
        next_followup_at,
        maintenance_owner_userid,
        decision_owner_userid,
        customer_id,
        entity_id
      FROM opportunity_profiles
      WHERE local_id=? OR twenty_id=?
      LIMIT 1
    `).get(String(opportunityId || ''), String(opportunityId || '')) || null;
    return { ok: true, row };
  } catch {
    return { ok: false, row: null };
  }
}

function opportunityCandidateView(item) {
  const amountHidden = item?.amountHidden === true;
  return {
    id: text(item?.id, 200),
    name: amountHidden
      ? redactCommercialText(item?.name, 300)
      : text(item?.name, 300),
    customer: amountHidden
      ? redactCommercialText(item?.company, 300) || null
      : text(item?.company, 300) || null,
    stageName: text(item?.stageName, 100) || null,
    ownerName: text(item?.ownerName, 200) || null,
  };
}

function opportunityListView(item, collab) {
  const amountHidden = item?.amountHidden === true;
  let profile = null;
  try {
    profile = collab?.prepare(`
      SELECT next_followup_at
      FROM opportunity_profiles
      WHERE local_id=? OR twenty_id=?
      LIMIT 1
    `).get(String(item?.id || ''), String(item?.id || '')) || null;
  } catch {
    profile = null;
  }
  return {
    id: text(item?.id, 200),
    name: amountHidden
      ? redactCommercialText(item?.name, 300)
      : text(item?.name, 300),
    customer: amountHidden
      ? redactCommercialText(item?.company, 300) || null
      : text(item?.company, 300) || null,
    companyId: text(item?.companyId, 200) || null,
    stage: text(item?.stage, 100) || null,
    stageName: text(item?.stageName, 100) || null,
    amountYuan: amountHidden ? null : (
      Number.isFinite(Number(item?.amountYuan)) ? Number(item.amountYuan) : null
    ),
    amountHidden,
    closeDate: text(item?.closeDate, 40) || null,
    ownerName: text(item?.ownerName, 200) || null,
    maintenanceOwnerName: text(item?.maintenanceOwnerName, 200) || null,
    decisionOwnerName: text(item?.decisionOwnerName, 200) || null,
    nextFollowupAt: text(profile?.next_followup_at, 100) || null,
    updatedAt: text(item?.updatedAt, 80) || null,
  };
}

export async function listCrmOpportunities({
  actor,
  arguments: args = {},
  capabilityExecutor = executeCapability,
  audience = null,
  collab = ensureCollab(),
  signal,
} = {}) {
  if (!actor?.userid) return forbidden();
  if (signal?.aborted) return cancelled();
  if (!audienceAllowsAclData(audience)) {
    return privateContextRequired('opportunity');
  }
  const limit = clampLimit(args.limit, 50);
  const params = {
    limit,
    ...(text(args.query, 300) ? { keyword: text(args.query, 300) } : {}),
    ...(text(args.stage, 100) ? { stage: text(args.stage, 100) } : {}),
    ...(args.mine === true ? { mine: true } : {}),
    ...(text(args.cursor, 500) ? { cursor: text(args.cursor, 500) } : {}),
  };
  const response = await capabilityExecutor('CAP-030', actor, params, { signal });
  if (signal?.aborted) return cancelled();
  if (!response?.ok) return capabilityFailure(response);
  const items = Array.isArray(response.result?.items)
    ? response.result.items
      .map((item) => opportunityListView(item, collab))
      .filter((item) => item.id)
    : [];
  const coverage = response.result?.coverage === 'PARTIAL' ? 'PARTIAL' : 'FULL';
  const pageInfo = response.result?.pageInfo || null;
  if (!items.length && response.result?.hasMore === true) {
    return {
      status: 'ok', ok: true, objectType: 'opportunity', items: [], returned: 0,
      coverage: 'PARTIAL', hasMore: true,
      nextCursor: text(response.result?.nextCursor, 500) || null,
      pageInfo,
      message: '本页没有匹配商机，请携带相同筛选条件和 nextCursor 继续查询。',
    };
  }
  if (!items.length) {
    return {
      ...noMatch('opportunity', '没有找到当前员工有权查看的匹配商机。'),
      coverage,
      returned: 0,
      hasMore: response.result?.hasMore === true,
      nextCursor: text(response.result?.nextCursor, 500) || null,
      scope: response.result?.scope === 'mine' ? 'mine' : 'visible',
      pageInfo,
    };
  }
  return {
    status: 'ok',
    ok: true,
    objectType: 'opportunity',
    source: 'crm',
    total: Number.isFinite(Number(response.result?.count))
      ? Number(response.result.count)
      : items.length,
    returned: items.length,
    scope: response.result?.scope === 'mine' ? 'mine' : 'visible',
    coverage,
    hasMore: response.result?.hasMore === true,
    nextCursor: text(response.result?.nextCursor, 500) || null,
    amountHidden: response.result?.amountHidden === true,
    pageInfo,
    items,
  };
}

function safeInteraction(item, { redactCommercial = false } = {}) {
  if (!item) return null;
  const safeText = (value, maxLength) => (
    redactCommercial
      ? redactCommercialText(value, maxLength)
      : text(value, maxLength)
  );
  return {
    id: text(item.id, 240),
    type: text(item.interactionType || item.type, 100) || null,
    occurredAt: text(item.occurredAt, 100) || null,
    summary: safeText(item.summary, 1200),
    nextAction: safeText(item.nextAction, 800) || null,
    nextContactAt: text(item.nextContactAt, 100) || null,
    source: text(item.source, 120) || null,
    scope: text(item.scope, 80) || null,
    evidence: safeText(item.evidence, 1200) || null,
  };
}

function normalizeEvent(event) {
  return {
    id: text(event.id, 240),
    type: text(event.type, 100),
    interactionType: text(event.type, 100),
    occurredAt: text(event.occurredAt, 100),
    summary: text(event.summary, 1200),
    nextAction: text(event.nextAction, 800) || null,
    nextContactAt: text(event.nextContactAt, 100) || null,
    source: text(event.source, 120),
    scope: text(event.scope, 80),
    evidence: text(event.evidence || event.summary, 1200),
  };
}

function localFollowupEvidence(collab, opportunityId) {
  try {
    return collab.prepare(`
      SELECT id, at, created_by, text
      FROM crm_followups
      WHERE opportunity_id=?
      ORDER BY at DESC, id DESC
      LIMIT 500
    `).all(String(opportunityId || '')).map((row) => normalizeEvent({
      id: `followup:${row.id}`,
      type: '商机跟进',
      occurredAt: row.at,
      summary: row.text,
      scope: 'opportunity_direct',
      source: `crm_followups:${row.id}`,
      evidence: `${row.created_by || '员工'}登记的跟进：${row.text}`,
    }));
  } catch {
    return null;
  }
}

function visitEvidence(collab, profile) {
  if (!profile?.customer_id && !profile?.entity_id) return [];
  try {
    const rows = profile.customer_id
      ? collab.prepare(`
        SELECT v.*
        FROM cust_visits v
        JOIN cust_entities e ON e.id=v.entity_id
        WHERE e.customer_id=?
        ORDER BY v.visited_at DESC, v.id DESC
        LIMIT 500
      `).all(String(profile.customer_id))
      : collab.prepare(`
        SELECT *
        FROM cust_visits
        WHERE entity_id=?
        ORDER BY visited_at DESC, id DESC
        LIMIT 500
      `).all(String(profile.entity_id));
    return rows.map((row) => normalizeEvent({
      id: `visit:${row.id}`,
      type: '客户拜访',
      occurredAt: row.visited_at,
      summary: row.summary || row.next_action || '客户拜访',
      nextAction: row.next_action,
      scope: 'company_proxy',
      source: `cust_visits:${row.id}`,
      evidence: `${row.handler_name || '员工'}记录：${row.summary || '客户拜访'}`,
    }));
  } catch {
    return null;
  }
}

function stageEvidence(collab, opportunityId) {
  try {
    return collab.prepare(`
      SELECT *
      FROM crm_stage_history
      WHERE opportunity_id=?
      ORDER BY changed_at DESC, id DESC
      LIMIT 500
    `).all(String(opportunityId || ''))
      .filter((row) => !isSystemAction(row.actor_name, row.note, row.action_id))
      .map((row) => normalizeEvent({
        id: `stage:${row.id}`,
        type: '商机阶段活动',
        occurredAt: row.changed_at,
        summary: row.note
          || `阶段由 ${row.from_stage || '未设置'} 调整为 ${row.to_stage}`,
        scope: 'opportunity_direct',
        source: `crm_stage_history:${row.id}`,
        evidence: `${row.actor_name || '员工'}：${row.note || '阶段调整'}`,
      }));
  } catch {
    return null;
  }
}

async function summarizeOpportunity({
  actor,
  opportunity,
  staleAfterDays,
  capabilityExecutor,
  collab,
  signal,
}) {
  const profileResult = opportunityProfile(collab, opportunity.id);
  const profile = profileResult.row;
  let interactions = [];
  const warnings = [];
  if (!profileResult.ok) {
    warnings.push('商机本地档案读取失败，客户关联和跟进日期可能不完整。');
  } else if (!profile) {
    warnings.push('商机尚未建立本地档案，客户关联和跟进日期可能不完整。');
  }
  if (opportunity.companyId) {
    const response = await capabilityExecutor('CAP-029', actor, {
      companyId: opportunity.companyId,
      limit: 100,
    }, { signal });
    if (signal?.aborted) return null;
    if (response?.ok) {
      interactions = (Array.isArray(response.result?.items) ? response.result.items : [])
        .map((item) => normalizeEvent({
          ...item,
          source: `crm_interactions:${item.id || 'unknown'}`,
          scope: 'company_proxy',
          evidence: item.summary,
        }));
    } else {
      warnings.push('客户级互动记录读取失败，不能据此判断客户是否未联系。');
    }
  } else {
    warnings.push('商机未关联客户 ID，无法读取客户级互动证据。');
  }

  const unverifiedFollowups = localFollowupEvidence(collab, opportunity.id);
  if (unverifiedFollowups == null) warnings.push('商机跟进记录读取失败。');
  if (unverifiedFollowups?.length) {
    warnings.push('商机跟进记录缺少结构化有效互动类型，本次不能据此认定为客户已联系，也不能重置停滞判断。');
  }
  const visits = visitEvidence(collab, profile);
  if (visits == null) warnings.push('客户拜访记录读取失败。');
  if (profile && !profile.customer_id && !profile.entity_id) {
    warnings.push('商机未映射本地客户或抬头，无法读取对应的客户拜访记录。');
  }
  const stageHistory = stageEvidence(collab, opportunity.id);
  if (stageHistory == null) warnings.push('商机阶段活动读取失败。');
  warnings.push('当前版本尚未把正式会议决定和会议跟进纳入最近互动证据。');

  const directEvidence = [];
  const lastUnverifiedDirect = latestInteraction(unverifiedFollowups || []);
  const companyProxyEvidence = [
    ...(visits || []),
    ...interactions,
  ];
  const lastDirect = latestInteraction(directEvidence);
  const lastCompanyProxy = latestInteraction(companyProxyEvidence);
  const days = inactivityDays(lastDirect);
  const companyProxyDays = inactivityDays(lastCompanyProxy);
  const threshold = Number(staleAfterDays);
  const thresholdApplied = Number.isInteger(threshold) && threshold >= 1;
  const coverage = 'PARTIAL';
  const evidenceStatus = lastDirect
    ? 'PRESENT'
    : (lastCompanyProxy
      ? 'COMPANY_PROXY_ONLY'
      : (lastUnverifiedDirect
        ? 'DIRECT_EVIDENCE_UNVERIFIED'
        : (warnings.length ? 'UNKNOWN' : 'NO_DIRECT_EVIDENCE')));
  const amountHidden = opportunity.amountHidden === true;
  return {
    id: text(opportunity.id, 200),
    number: text(profile?.number, 100) || null,
    name: amountHidden
      ? redactCommercialText(opportunity.name, 300)
      : text(opportunity.name, 300),
    customer: amountHidden
      ? redactCommercialText(opportunity.company, 300)
      : text(opportunity.company, 300) || null,
    companyId: text(opportunity.companyId, 200) || null,
    stage: text(opportunity.stage, 80) || null,
    stageName: text(opportunity.stageName, 100) || null,
    closeDate: text(opportunity.closeDate, 80) || null,
    amountYuan: amountHidden ? null : opportunity.amountYuan,
    amountHidden,
    ownerName: text(opportunity.ownerName, 200) || null,
    maintenanceOwnerName: text(opportunity.maintenanceOwnerName, 200) || null,
    decisionOwnerName: text(opportunity.decisionOwnerName, 200) || null,
    updatedAt: text(opportunity.updatedAt, 100) || null,
    nextFollowupAt: text(profile?.next_followup_at, 100) || null,
    lastEffectiveInteraction: safeInteraction(lastDirect, {
      redactCommercial: amountHidden,
    }),
    lastCompanyProxyInteraction: safeInteraction(lastCompanyProxy, {
      redactCommercial: amountHidden,
    }),
    lastUnverifiedDirectEntry: safeInteraction(lastUnverifiedDirect, {
      redactCommercial: amountHidden,
    }),
    inactivityDays: days,
    companyProxyInactivityDays: companyProxyDays,
    stale: thresholdApplied && days != null ? days >= threshold : null,
    staleThresholdDays: thresholdApplied ? threshold : null,
    followupEligible: !['SIGNED', 'CLOSED', 'LOST'].includes(
      String(opportunity.stage || '').toUpperCase(),
    ),
    followup: {
      coverage,
      sources: {
        interactions: interactions.length,
        visits: Array.isArray(visits) ? visits.length : null,
        manualFollowups: Array.isArray(unverifiedFollowups)
          ? unverifiedFollowups.length
          : null,
        verifiedManualFollowups: 0,
        stageActivitiesExcluded: Array.isArray(stageHistory) ? stageHistory.length : null,
      },
    },
    reminderEvidence: {
      evidenceStatus,
      lastDirectEvidence: safeInteraction(lastDirect, {
        redactCommercial: amountHidden,
      }),
      lastCompanyProxyEvidence: safeInteraction(lastCompanyProxy, {
        redactCommercial: amountHidden,
      }),
      lastUnverifiedDirectEntry: safeInteraction(lastUnverifiedDirect, {
        redactCommercial: amountHidden,
      }),
      warning: warnings.join('；'),
      warningCodes: [...new Set(warnings)],
    },
  };
}

export async function summarizeCrmOpportunity({
  actor,
  arguments: args = {},
  capabilityExecutor = executeCapability,
  audience = null,
  collab = ensureCollab(),
  signal,
} = {}) {
  if (!actor?.userid) return forbidden();
  if (signal?.aborted) return cancelled();
  if (!audienceAllowsAclData(audience)) {
    return privateContextRequired('opportunity');
  }
  const id = text(args.id, 240);
  const query = text(args.query, 300);
  if (!id && !query) {
    return failed('TOOL_ARGUMENT_INVALID', '必须提供商机 id 或 query。');
  }
  const staleAfterDays = args.staleAfterDays == null
    ? null
    : Number(args.staleAfterDays);
  if (
    staleAfterDays != null
    && (!Number.isInteger(staleAfterDays) || staleAfterDays < 1 || staleAfterDays > 365)
  ) {
    return failed('TOOL_ARGUMENT_INVALID', 'staleAfterDays 必须是 1–365 的整数。');
  }
  const response = await capabilityExecutor('CAP-030', actor, id
    ? { id }
    : { keyword: query, limit: 20 }, { signal });
  if (signal?.aborted) return cancelled();
  if (!response?.ok) return capabilityFailure(response);
  let candidates = [];
  if (id) {
    candidates = response.result?.opportunity ? [response.result.opportunity] : [];
  } else {
    candidates = Array.isArray(response.result?.items) ? response.result.items : [];
  }
  if (!candidates.length) {
    return noMatch('opportunity', '没有找到当前员工有权查看的商机。');
  }
  if (!id && candidates.length > 1) {
    return {
      status: 'ambiguous',
      ok: true,
      code: 'TOOL_AMBIGUOUS',
      objectType: 'opportunity',
      items: candidates.slice(0, 10).map(opportunityCandidateView),
      total: candidates.length,
      message: '匹配到多个商机，请先选择具体一条。',
    };
  }
  const item = await summarizeOpportunity({
    actor,
    opportunity: candidates[0],
    staleAfterDays,
    capabilityExecutor,
    collab,
    signal,
  });
  if (!item) return cancelled();
  return {
    status: 'ok',
    ok: true,
    objectType: 'opportunity_summary',
    source: 'crm',
    item,
    generatedAt: new Date().toISOString(),
  };
}

export async function executeExecutiveTool({
  name,
  actor,
  arguments: args = {},
  audience = null,
  capabilityExecutor = executeCapability,
  meetingReader = findMeetingDecisionEvidence,
  collab = ensureCollab(),
  signal,
} = {}) {
  if (signal?.aborted) return cancelled();
  try {
    if (name === 'projects.find_similar') {
      return await findSimilarProjects({
        actor,
        arguments: args,
        capabilityExecutor,
        audience,
        signal,
      });
    }
    if (name === 'knowledge.search') {
      return await searchKnowledge({
        actor,
        arguments: args,
        capabilityExecutor,
        audience,
        signal,
      });
    }
    if (name === 'meetings.decisions') {
      if (!audienceAllowsAclData(audience)) {
        return privateContextRequired('meeting_decision');
      }
      return meetingReader({
        actor,
        arguments: args,
        audience,
        collab,
        signal,
      });
    }
    if (name === 'crm.opportunities.list') {
      return await listCrmOpportunities({
        actor,
        arguments: args,
        capabilityExecutor,
        audience,
        signal,
      });
    }
    if (name === 'crm.opportunity_summary') {
      return await summarizeCrmOpportunity({
        actor,
        arguments: args,
        capabilityExecutor,
        audience,
        collab,
        signal,
      });
    }
    return failed('TOOL_NOT_ALLOWED', '不支持的秘书工具。');
  } catch {
    return unknownResult();
  }
}
