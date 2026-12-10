/**
 * 首期发布范围闸门。
 *
 * 生产默认开放 CRM、线索、商机、合同、项目管理、项目编号与 Bot。身份、会话、权限、HITL、
 * 文件与健康检查
 * 作为平台基础设施保留。完整版本可通过 RELEASE_PROFILE=full 显式恢复。
 *
 * 本模块只做纯判定，不读写数据库，便于 API、Bot、前端元数据和测试共用同一口径。
 */

export const RELEASE_PROFILE = Object.freeze({
  FULL: 'full',
  CRM_OPPORTUNITY_BOT: 'crm_opportunity_bot',
});

export const FEATURE_DISABLED_MESSAGE = '当前版本开放线索、客户、联系人、商机、合同页面、项目管理、项目编号与机器人';

const CRM_CAPABILITY_RANGES = Object.freeze([
  [22, 41],
  [71, 80],
  [105, 108],
  [117, 118],
]);

const PROJECT_CAPABILITY_IDS = Object.freeze([
  'CAP-003',
  'CAP-004',
  'CAP-006',
  'CAP-007',
  'CAP-008',
  'CAP-009',
  'CAP-010',
  'CAP-011',
  'CAP-012',
  'CAP-013',
  'CAP-014',
]);

const PLATFORM_CAPABILITY_IDS = Object.freeze([
  'CAP-002',
  'CAP-081',
  'CAP-054',
  'CAP-055',
  'CAP-056',
  'CAP-057',
  'CAP-058',
  'CAP-059',
  'CAP-096',
  'CAP-097',
  'CAP-098',
  'CAP-099',
  'CAP-100',
  'CAP-101',
  'CAP-111',
  'CAP-119',
  'CAP-120',
  'CAP-121',
  'CAP-122',
  'CAP-123',
  'CAP-124',
]);

export const CRM_NAVIGATION = Object.freeze([
  '工作总览',
  '确认中心',
  '线索管理',
  '客户档案',
  '商机跟进',
  '合同管理',
  '项目全景',
  '我的任务',
  '项目编号',
]);

const BOT_ALLOWED_INTENTS = new Set([
  'greet',
  'ping',
  'help',
  'list_opportunities',
  'list_stalled',
  'mark_followed',
  'change_stage',
  'opp_create',
  'opp_follow',
  'opp_update',
  'org_info',
  'list_projects',
  'list_tasks',
  'list_overdue',
  'project_progress',
  'project.list',
  'project.detail',
  'task.list',
  'daily_report',
  'task_acceptance',
]);

const CHANGE_DRAFT_TARGETS = new Set([
  'customer',
  'customer_intake',
  'contact_intake',
  'opportunity',
  'opportunity_intake',
  'project',
  'project_intake',
  'contract',
]);

const AUTHENTICATED_PLATFORM_APIS = Object.freeze([
  /^\/api\/me(?:\/[^/]+(?:\/[^/]+)?)?$/,
  /^\/api\/files(?:\/.*)?$/,
  /^\/api\/assistant\/turn$/,
  /^\/api\/agent\/runs\/[^/]+(?:\/cancel)?$/,
  /^\/api\/bot\/(?:simulate|release-smoke-cleanup|trace\/[^/]+)$/,
  /^\/api\/onboarding\/register$/,
  /^\/api\/identity(?:\/.*)?$/,
  /^\/api\/admin\/(?:registration-requests\/[^/]+\/decision|wecom-binds\/[^/]+\/decision|users\/[^/]+\/disable|migrate-static-users)$/,
  /^\/api\/capabilities\/[^/]+\/execute$/,
  /^\/api\/outbox\/requeue$/,
]);

const CRM_APIS = Object.freeze([
  /^\/api\/assistant\/today$/,
  /^\/api\/workbench(?:\/(?:overview|quick-create))?$/,
  /^\/api\/customers(?:\/.*)?$/,
  /^\/api\/customer-contacts(?:\/.*)?$/,
  /^\/api\/customer-operations(?:\/.*)?$/,
  /^\/api\/entities(?:\/.*)?$/,
  /^\/api\/visits(?:\/.*)?$/,
  /^\/api\/crm(?:\/.*)?$/,
  /^\/api\/opportunity-intakes(?:\/.*)?$/,
  /^\/api\/opportunities(?:\/.*)?$/,
  /^\/api\/leads(?:\/.*)?$/,
  /^\/api\/opportunity-fields$/,
  /^\/api\/project-numbers$/,
  /^\/api\/project-number-requests(?:\/.*)?$/,
  /^\/api\/change-drafts(?:\/.*)?$/,
  /^\/api\/workspace(?:\/.*)?$/,
  /^\/api\/quotations(?:\/.*)?$/,
  /^\/api\/follow-plans(?:\/.*)?$/,
  /^\/api\/notifications(?:\/.*)?$/,
  /^\/api\/collaboration\/inbox$/,
  /^\/api\/stage-actions\/recover$/,
  /^\/api\/admin\/reminders\/enqueue-due$/,
  /^\/api\/admin\/reminders\/scan-opportunities$/,
  /^\/api\/admin\/reminder-rules$/,
]);

// 项目/任务日常办理与合同/财务办理分别使用精确的 METHOD+PATH 白名单。
const CRM_PROJECT_READ_APIS = Object.freeze([
  /^\/api\/projects$/,
  /^\/api\/projects\/[^/]+$/,
  /^\/api\/projects\/[^/]+\/progress$/,
  /^\/api\/projects\/[^/]+\/members$/,
  /^\/api\/project-board$/,
  /^\/api\/project-board\/projects\/[^/]+\/audit$/,
  /^\/api\/taskwork$/,
  /^\/api\/taskwork\/[^/]+$/,
  /^\/api\/my-tasks$/,
  /^\/api\/extensions$/,
]);

const CRM_PROJECT_WRITE_APIS = Object.freeze([
  /^\/api\/taskwork$/, // 任务分配入口（POST 创建 TODO 任务）
  /^\/api\/projects\/[^/]+\/daily$/,
  /^\/api\/project-board\/projects$/,
  /^\/api\/project-board\/projects\/[^/]+\/delete$/,
  /^\/api\/tasks\/[^/]+\/(?:accept|progress|submit|review|extension)$/,
  /^\/api\/extensions\/[^/]+\/decision$/,
]);

const CRM_PROJECT_PATCH_APIS = Object.freeze([
  /^\/api\/projects\/[^/]+\/members$/,
  /^\/api\/project-board\/projects\/[^/]+$/,
]);

// 合同与财务首版办理：查看、草稿、附件版本、核验、应收、到账和核销。
// 只精确放行实际路由实现，不允许 /api/finance/* 通配写入。
const CRM_FINANCE_READ_APIS = Object.freeze([
  '/api/finance/contracts',
  '/api/contract-parties',
  '/api/finance/data-quality',
  '/api/finance/summary',
  '/api/finance/receivables',
  '/api/finance/invoices',
  '/api/finance/receipts',
  '/api/finance/allocations',
]);

const CRM_CONTRACT_READ_APIS = Object.freeze([
  /^\/api\/projects\/[^/]+\/contracts$/,
  /^\/api\/contracts\/[^/]+$/,
  /^\/api\/contracts\/[^/]+\/attachments$/,
  /^\/api\/contracts\/[^/]+\/history$/,
  /^\/api\/projects\/[^/]+\/implementation-gate$/,
]);

const CRM_CONTRACT_WRITE_APIS = Object.freeze([
  { method: 'POST', pattern: /^\/api\/finance\/contracts$/ },
  { method: 'POST', pattern: /^\/api\/projects\/[^/]+\/contracts$/ },
  { method: 'PATCH', pattern: /^\/api\/contracts\/[^/]+$/ },
  { method: 'POST', pattern: /^\/api\/contracts\/[^/]+\/attachments$/ },
  { method: 'POST', pattern: /^\/api\/contracts\/[^/]+\/verification-drafts$/ },
  { method: 'POST', pattern: /^\/api\/contracts\/[^/]+\/verify$/ },
  { method: 'POST', pattern: /^\/api\/contracts\/[^/]+\/reject$/ },
  { method: 'POST', pattern: /^\/api\/contracts\/[^/]+\/void$/ },
  { method: 'POST', pattern: /^\/api\/contracts\/[^/]+\/expire$/ },
  { method: 'POST', pattern: /^\/api\/finance\/receipts\/preview$/ },
  { method: 'POST', pattern: /^\/api\/finance\/allocations\/preview$/ },
  { method: 'POST', pattern: /^\/api\/finance\/receivables$/ },
  { method: 'POST', pattern: /^\/api\/finance\/invoices$/ },
  { method: 'POST', pattern: /^\/api\/finance\/receipts$/ },
  { method: 'POST', pattern: /^\/api\/finance\/allocations$/ },
  { method: 'POST', pattern: /^\/api\/projects\/[^/]+\/start-drafts$/ },
  { method: 'POST', pattern: /^\/api\/projects\/[^/]+\/start-implementation$/ },
]);

// 商机阶段责任/交接首版办理。只开放实际 GET/POST 路由，不开放 DELETE。
const CRM_STAGE_HANDOFF_READ_APIS = Object.freeze([
  /^\/api\/stage-responsibility$/,
  /^\/api\/stage-responsibility-history$/,
  /^\/api\/stage-handoffs\/(?!preview$|escalate-overdue$)[^/]+$/,
]);

const CRM_STAGE_HANDOFF_WRITE_APIS = Object.freeze([
  { method: 'POST', pattern: /^\/api\/stage-handoffs$/ },
  { method: 'POST', pattern: /^\/api\/stage-handoffs\/preview$/ },
  { method: 'POST', pattern: /^\/api\/stage-handoffs\/escalate-overdue$/ },
  { method: 'POST', pattern: /^\/api\/stage-handoffs\/[^/]+\/approve$/ },
  { method: 'POST', pattern: /^\/api\/stage-handoffs\/[^/]+\/accept$/ },
  { method: 'POST', pattern: /^\/api\/stage-handoffs\/[^/]+\/reject$/ },
  { method: 'POST', pattern: /^\/api\/stage-handoffs\/[^/]+\/cancel$/ },
  { method: 'POST', pattern: /^\/api\/stage-handoffs\/[^/]+\/commit$/ },
]);

const PLATFORM_READ_APIS = Object.freeze([
  /^\/api\/org$/,
  /^\/api\/people(?:\/.*)?$/,
  /^\/api\/capabilities$/,
  /^\/api\/search$/,
  /^\/api\/business-types$/,
  /^\/api\/admin\/users(?:\/.*)?$/,
  /^\/api\/admin\/registration-requests$/,
  /^\/api\/admin\/wecom-binds$/,
]);

const PLATFORM_WRITE_APIS = Object.freeze([
  { method: 'POST', pattern: /^\/api\/admin\/business-types$/ },
  { method: 'PATCH', pattern: /^\/api\/admin\/users\/[^/]+\/role$/ },
]);

function normalizeProfile(value) {
  const profile = String(value || '').trim().toLowerCase();
  if (profile === RELEASE_PROFILE.FULL || profile === RELEASE_PROFILE.CRM_OPPORTUNITY_BOT) return profile;
  return '';
}

/** 当前发布配置。生产未显式配置时安全默认为首期范围。 */
export function getReleaseProfile() {
  const explicit = normalizeProfile(process.env.RELEASE_PROFILE);
  if (explicit) return explicit;
  const appEnv = String(process.env.APP_ENV || '').trim().toLowerCase();
  const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
  const production = [appEnv, nodeEnv].some((value) => value === 'production' || value === 'prod');
  return production
    ? RELEASE_PROFILE.CRM_OPPORTUNITY_BOT
    : RELEASE_PROFILE.FULL;
}

export function isFullRelease(profile = getReleaseProfile()) {
  return profile === RELEASE_PROFILE.FULL;
}

export function getReleaseInfo(profile = getReleaseProfile()) {
  const full = isFullRelease(profile);
  return {
    profile,
    full,
    allowedNavigation: full ? null : [...CRM_NAVIGATION],
    message: full ? null : FEATURE_DISABLED_MESSAGE,
  };
}

function capabilityNumber(id) {
  const match = /^CAP-(\d{3})$/.exec(String(id || '').trim().toUpperCase());
  return match ? Number(match[1]) : null;
}

export function getAllowedCapabilityIds() {
  if (isFullRelease()) return null;
  const ids = new Set(PLATFORM_CAPABILITY_IDS);
  for (const [start, end] of CRM_CAPABILITY_RANGES) {
    for (let n = start; n <= end; n += 1) ids.add(`CAP-${String(n).padStart(3, '0')}`);
  }
  for (const id of PROJECT_CAPABILITY_IDS) ids.add(id);
  return [...ids].sort();
}

export function isCapabilityEnabled(id) {
  if (isFullRelease()) return true;
  const normalized = String(id || '').trim().toUpperCase();
  if (PLATFORM_CAPABILITY_IDS.includes(normalized)) return true;
  if (PROJECT_CAPABILITY_IDS.includes(normalized)) return true;
  const n = capabilityNumber(normalized);
  return n != null && CRM_CAPABILITY_RANGES.some(([start, end]) => n >= start && n <= end);
}

function isCrmApiPath(pathname) {
  if (/^\/api\/opportunities\/[^/]+\/(?:convert|conversion)(?:\/|$)/.test(pathname)) return false;
  return CRM_APIS.some((pattern) => pattern.test(pathname));
}

export function isApiAllowed(method, pathname) {
  if (isFullRelease()) return true;
  const path = String(pathname || '').split('?')[0];
  const normalizedMethod = String(method || '').toUpperCase();
  if (!path.startsWith('/api/')) return false;
  if (AUTHENTICATED_PLATFORM_APIS.some((pattern) => pattern.test(path))) return true;
  if (normalizedMethod === 'GET'
    && (PLATFORM_READ_APIS.some((pattern) => pattern.test(path))
      || CRM_PROJECT_READ_APIS.some((pattern) => pattern.test(path))
      || CRM_CONTRACT_READ_APIS.some((pattern) => pattern.test(path))
      || CRM_STAGE_HANDOFF_READ_APIS.some((pattern) => pattern.test(path))
      || CRM_FINANCE_READ_APIS.includes(path))) {
    return true;
  }
  if (normalizedMethod === 'POST' && CRM_PROJECT_WRITE_APIS.some((pattern) => pattern.test(path))) {
    return true;
  }
  if (normalizedMethod === 'PATCH' && CRM_PROJECT_PATCH_APIS.some((pattern) => pattern.test(path))) {
    return true;
  }
  if (PLATFORM_WRITE_APIS.some(
    (entry) => normalizedMethod === entry.method && entry.pattern.test(path),
  )) {
    return true;
  }
  if (CRM_CONTRACT_WRITE_APIS.some(
    (entry) => normalizedMethod === entry.method && entry.pattern.test(path),
  )) {
    return true;
  }
  if (CRM_STAGE_HANDOFF_WRITE_APIS.some(
    (entry) => normalizedMethod === entry.method && entry.pattern.test(path),
  )) {
    return true;
  }
  return isCrmApiPath(path);
}

export function isChangeDraftTargetTypeAllowed(targetType) {
  return isFullRelease() || CHANGE_DRAFT_TARGETS.has(String(targetType || '').trim().toLowerCase());
}

export function isBotIntentAllowed(intent) {
  if (isFullRelease()) return true;
  return BOT_ALLOWED_INTENTS.has(String(intent || '').trim());
}

export function isNavigationAllowed(name) {
  if (isFullRelease()) return true;
  return CRM_NAVIGATION.includes(String(name || '').trim());
}

function payloadOf(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value || '{}')); } catch { return {}; }
}

export function isNotificationTypeAllowed(event, payload) {
  if (isFullRelease()) return true;
  const name = String(event || '').trim().toLowerCase();
  if (/^(?:reminder|opportunity|opp|customer|contact|visit|crm|project|task|extension|contract|finance)\./.test(name)) return true;
  if (name === 'change.requested' || name === 'change.finished') {
    return isChangeDraftTargetTypeAllowed(payloadOf(payload).targetType);
  }
  return false;
}

export function featureDisabled(surface, key) {
  const detail = key == null || key === '' ? {} : { surface: String(surface || 'feature'), key: String(key) };
  return {
    ok: false,
    code: 'FEATURE_DISABLED',
    message: FEATURE_DISABLED_MESSAGE,
    ...detail,
  };
}
