/**
 * 项目 / 任务 / 确认中心 能力目录（CAP-003 ~ CAP-014、CAP-054 ~ CAP-059）
 *
 * 约束：
 *   · 每个 handler 只调用真实服务层（repo / daily / tasks / collab.actions /
 *     collab.intakeService / collab.changeDraft / collab.changeExecutor），并传入当前 user；
 *   · 服务返回 ok:false 时原样抛出带 code 的错误，绝不把失败包装成成功；
 *   · 必填参数缺失抛 MISSING_*（统一由 registry.executeCapability 转成失败回执）；
 *   · 不在这里直接访问 Twenty / SQLite / HTTP，也不做「演示数据」或假成功。
 *
 * 说明：CAP-003/004 的读取服务本身不接收 user，因此先调用真实读取服务，
 *       再用 authz.canAccessProject(user, project) 做项目范围过滤；这与网页
 *       server.js 中 listProjectsRaw + canAccessProject 的口径一致。
 */
import {
  listProjectsRaw,
  findProjectsRaw,
  getProjectById,
} from '../repo.js';
import { canAccessProject } from '../authz.js';
import { stageLabel } from '../dashboard.js';
import { getOwners } from '../conv/projectOwners.js';
import { latestProposal } from '../store.js';
import {
  archiveReport,
  extractDaily,
  normalizeDaily,
  reportsForProject,
} from '../daily.js';
import { aggregateMyTasks, shanghaiDateStr } from '../tasks.js';
import { createAndDispatch } from '../collab/intakeService.js';
import {
  acceptTask,
  getTaskWork,
  reportProgress,
  requestExtension,
  reviewTask,
  submitTask,
} from '../collab/actions.js';
import * as ChangeDraft from '../collab/changeDraft.js';
import { executeConfirmedDraft } from '../collab/changeExecutor.js';

// ============================================================
// 公共工具
// ============================================================

function fail(code, message, extra = {}) {
  const err = new Error(message || code);
  err.code = code || 'CAPABILITY_FAILED';
  Object.assign(err, extra);
  throw err;
}

function need(value, code) {
  const empty =
    value === undefined ||
    value === null ||
    (typeof value === 'string' && !value.trim()) ||
    (Array.isArray(value) && value.length === 0);
  if (empty) fail(`MISSING_${code}`, `缺少必填参数：${code}`);
  return value;
}

/** 服务统一返回 {ok:false,code,message}；这里转为异常，避免 registry 把失败当成功。 */
function unwrap(result, fallbackCode = 'SERVICE_FAILED') {
  if (result && result.ok === false) {
    fail(result.code || fallbackCode, result.message || result.error || '服务执行失败', {
      serviceResult: result,
    });
  }
  return result;
}

function isAdmin(user) {
  return Number(user?.level || 0) >= 100;
}

/**
 * 文件资产服务按运行环境动态加载：当前工作区有 src/core/files/store.js，
 * 线上精简包没有该模块时明确返回 NOT_IMPLEMENTED，绝不把附件/证据当成功。
 */
async function fileStore() {
  try {
    return await import('../files/store.js');
  } catch (e) {
    fail('NOT_IMPLEMENTED', '文件资产服务未接入，无法校验或关联附件/证据：' + e.message);
  }
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
}

function dateOnly(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function ownersOf(projectId) {
  try {
    return getOwners(projectId) || {};
  } catch {
    return {};
  }
}

const HEALTH_STAGES = {
  block: ['FIELD_TEST', 'REVIEW'],
  watch: ['COLLECTING', 'PROPOSAL', 'REQUOTING', 'REQ_COLLECTING'],
};

/** 与网页工作台 projectHealth/healthOf 相同的三档派生口径。 */
function healthOf(project, now = new Date()) {
  if (!project) return 'normal';
  const stage = String(project.stage || '');
  if (HEALTH_STAGES.block.includes(stage)) return 'block';
  if (project.deliveryDate) {
    const due = new Date(project.deliveryDate);
    if (!Number.isNaN(due.getTime()) && due.getTime() < now.getTime()) return 'block';
  }
  if (HEALTH_STAGES.watch.includes(stage)) return 'watch';
  if (project.deliveryDate) {
    const due = new Date(project.deliveryDate);
    if (!Number.isNaN(due.getTime())) {
      const days = (due.getTime() - now.getTime()) / 86_400_000;
      if (days >= 0 && days <= 14) return 'watch';
    }
  }
  return 'normal';
}

function projectItem(project) {
  const owners = ownersOf(project.id);
  return {
    id: project.id,
    projectNumber: project.projectNumber || null,
    name: project.name || null,
    stage: project.stage || null,
    stageLabel: stageLabel(project.stage),
    businessType: project.businessType || null,
    workshop: project.workshop || null,
    requirement: project.requirement || null,
    company: project.company?.name || null,
    companyId: project.company?.id || null,
    deliveryDate: dateOnly(project.deliveryDate),
    ownerMemberId: project.ownerMemberId || null,
    ownerUserId: project.ownerUserId || null,
    owners: {
      business: owners.business || null,
      technical: owners.technical || null,
      commerce: owners.commerce || null,
      finance: owners.finance || null,
    },
    health: healthOf(project),
    overdue: Boolean(project.deliveryDate && new Date(project.deliveryDate).getTime() < Date.now()),
    updatedAt: project.updatedAt || null,
  };
}

/** 真实项目服务 + 用户项目范围过滤；keyword 支持编号/名称/客户简称。 */
async function resolveProject(user, params = {}) {
  const rawId = params.projectId || (isUuid(params.id) ? params.id : null);
  if (rawId) {
    const project = await getProjectById(String(rawId));
    if (!project) fail('NOT_FOUND', '项目不存在');
    if (!canAccessProject(user, project, { stageRoles: true })) {
      fail('FORBIDDEN', '无权访问该项目');
    }
    return project;
  }

  const keyword = String(
    params.projectKeyword ||
    (typeof params.project === 'string' ? params.project : '') ||
    params.keyword ||
    '',
  ).trim();
  if (!keyword) need(null, 'PROJECT_ID_OR_KEYWORD');

  let list = await findProjectsRaw(keyword, 20);
  list = (list || []).filter((p) => canAccessProject(user, p, { stageRoles: true }));
  if (!list.length) fail('NOT_FOUND', `没找到匹配「${keyword}」的项目（或无权限查看）`);
  if (list.length > 1) {
    fail('AMBIGUOUS_PROJECT', `匹配到 ${list.length} 个项目，请补充项目编号或更具体的名称`, {
      candidates: list.slice(0, 10).map((p) => ({
        id: p.id,
        projectNumber: p.projectNumber || null,
        name: p.name || null,
        company: p.company?.name || null,
      })),
    });
  }
  return list[0];
}

function taskIdOf(params = {}) {
  return need(params.taskId || params.task_id || params.id, 'TASK_ID');
}

function taskIsMine(user, task) {
  if (!task) return false;
  if (isAdmin(user)) return true;
  if (task.assignee_user_id) return String(task.assignee_user_id) === String(user?.userid || '');
  if (task.assignee_name) return String(task.assignee_name) === String(user?.name || '');
  return false;
}

function normalizeItemArray(value) {
  if (value === undefined || value === null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr
    .map((x) => (typeof x === 'string' ? { what: x.trim() } : x))
    .filter((x) => x && String(x.what ?? x).trim() !== '');
}

function reportFromParams(params = {}) {
  const structured = ['done', 'doing', 'blockers', 'plan', 'needHelp'].some(
    (k) => params[k] !== undefined && params[k] !== null && params[k] !== '',
  );
  if (structured) {
    return normalizeDaily({
      done: normalizeItemArray(params.done),
      doing: normalizeItemArray(params.doing),
      blockers: normalizeItemArray(params.blockers),
      plan: normalizeItemArray(params.plan),
      needHelp: params.needHelp ? String(params.needHelp) : '',
    });
  }
  return null;
}

function fallbackReportFromText(text) {
  const lines = String(text || '')
    .split(/[\n；;，,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const planLines = lines.filter((l) => /明天|明日|明早|计划|待办|下一步|后续/.test(l));
  const doneLines = lines.filter((l) => !planLines.includes(l));
  return normalizeDaily({
    done: doneLines.map((w) => ({ what: w })),
    plan: planLines.map((w) => ({ what: w })),
  });
}

function normalizePatch(params = {}) {
  let patch = params.patch ?? params.changes ?? null;
  if (typeof patch === 'string') {
    try {
      patch = JSON.parse(patch);
    } catch {
      fail('INVALID_PATCH', 'patch 必须是数组或合法 JSON');
    }
  }
  if (!patch && params.field) {
    patch = [{
      field: params.field,
      oldValue: params.oldValue,
      newValue: params.newValue,
      evidence: params.evidence,
      op: params.op,
    }];
  }
  if (patch && !Array.isArray(patch) && typeof patch === 'object') {
    patch = Object.entries(patch).map(([field, newValue]) => ({ field, newValue }));
  }
  if (!Array.isArray(patch) || patch.length === 0) need(null, 'PATCH');
  return patch.map((item) => ({
    field: item?.field,
    oldValue: item?.oldValue,
    newValue: item?.newValue,
    evidence: item?.evidence,
    op: item?.op,
  })).filter((item) => item.field !== undefined && item.field !== null && String(item.field).trim() !== '');
}

function priorConfirmersOf(draftId, user) {
  const view = unwrap(ChangeDraft.getDraft(draftId, user));
  const tasks = Array.isArray(view.confirmTasks) ? view.confirmTasks : [];
  const out = [];
  const seen = new Set();
  for (const t of tasks) {
    if (!t || (!t.required_role && !t.required_userid)) continue;
    const scope = Array.isArray(t.scope) && t.scope.length ? t.scope : undefined;
    const key = `${t.required_userid || ''}|${t.required_role || ''}|${scope ? scope.join(',') : '*'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      role: t.required_role || undefined,
      userid: t.required_userid || undefined,
      scope,
    });
  }
  return out;
}

// ============================================================
// CAP-003 ~ CAP-014：项目与任务
// ============================================================

const capProjectList = {
  id: 'CAP-003',
  domain: '项目',
  name: 'project.list',
  description: '查询本人权限范围内的项目列表，保留状态、负责人、客户与排序筛选，并返回正常/关注/阻塞三档健康度。',
  intentExamples: ['看下逾期的项目', '列一下我负责的项目', '最近有哪些项目要关注', '筛选方案编制阶段的项目'],
  mode: 'READ',
  params: {
    status: { type: 'string', required: false, description: '项目阶段代码或中文名，可逗号分隔' },
    owner: { type: 'string', required: false, description: '负责人姓名或 userid，填 me 表示本人' },
    customer: { type: 'string', required: false, description: '客户名称关键字' },
    health: { type: 'string', required: false, description: 'normal/watch/block 或 正常/关注/阻塞' },
    overdue: { type: 'boolean', required: false, description: '仅看交付日期已逾期项目' },
    sort: { type: 'string', required: false, description: 'updatedAt/deliveryDate/projectNumber/name/stage' },
    sortDir: { type: 'string', required: false, description: 'asc/desc，默认 desc' },
    includeClosed: { type: 'boolean', required: false, description: '是否包含已完成/关闭项目，默认 false' },
    limit: { type: 'number', required: false, description: '最多返回条数，默认 100' },
  },
  async handler(user, params = {}) {
    // 先取足量再按用户范围/筛选裁剪，最后才应用 limit；避免 limit 先截断导致漏项。
    const all = await listProjectsRaw({ limit: 500 });
    let list = (all || []).filter((p) => canAccessProject(user, p, { strictVisibility: true }));
    if (params.includeClosed !== true) {
      list = list.filter((p) => !['DONE', 'CLOSED'].includes(String(p.stage || '')));
    }

    const statuses = String(params.status || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (statuses.length) {
      list = list.filter((p) => {
        const code = String(p.stage || '');
        const label = stageLabel(p.stage);
        return statuses.some((s) => s.toUpperCase() === code.toUpperCase() || label.includes(s));
      });
    }

    const customer = String(params.customer || params.company || '').trim();
    if (customer) {
      list = list.filter((p) => String(p.company?.name || '').includes(customer));
    }

    const owner = String(params.owner || '').trim();
    if (owner) {
      const target = owner === 'me' ? String(user?.name || user?.userid || '') : owner;
      list = list.filter((p) => {
        const o = ownersOf(p.id);
        const hay = [o.business, o.technical, o.commerce, o.finance, p.ownerUserId].filter(Boolean);
        return hay.some((v) => String(v).includes(target));
      });
    }

    const health = String(params.health || '').trim();
    if (health) {
      const healthMap = { 正常: 'normal', 关注: 'watch', 阻塞: 'block' };
      const want = healthMap[health] || health.toLowerCase();
      list = list.filter((p) => healthOf(p) === want);
    }

    if (params.overdue === true) {
      list = list.filter((p) => p.deliveryDate && new Date(p.deliveryDate).getTime() < Date.now());
    }

    const sortKey = ['updatedAt', 'deliveryDate', 'projectNumber', 'name', 'stage'].includes(params.sort)
      ? params.sort
      : 'updatedAt';
    const dir = params.sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      const av = a?.[sortKey] ?? '';
      const bv = b?.[sortKey] ?? '';
      if (sortKey === 'updatedAt' || sortKey === 'deliveryDate') {
        const at = av ? new Date(av).getTime() : 0;
        const bt = bv ? new Date(bv).getTime() : 0;
        return (at - bt) * dir;
      }
      return String(av).localeCompare(String(bv), 'zh-CN') * dir;
    });

    const limit = Math.min(Math.max(Number(params.limit) || 100, 1), 500);
    const items = list.slice(0, limit).map(projectItem);
    const counts = { normal: 0, watch: 0, block: 0 };
    for (const p of list) counts[healthOf(p)] += 1;

    return {
      ok: true,
      total: list.length,
      returned: items.length,
      healthCounts: counts,
      items,
    };
  },
};

const capProjectDetail = {
  id: 'CAP-004',
  domain: '项目',
  name: 'project.detail',
  description: '按真实项目 ID 或项目简称/编号查询项目详情、四负责人、最新方案版本与最近日报进展；简称命中多个项目时返回候选要求消歧。',
  intentExamples: ['三环那个视觉项目进展', '看下 XM-20261118-01 的详情', '这个项目现在什么阶段、负责人是谁'],
  mode: 'READ',
  params: {
    projectId: { type: 'string', required: false, description: '真实项目 UUID（优先）' },
    projectKeyword: { type: 'string', required: false, description: '项目名称/编号/客户简称' },
  },
  async handler(user, params = {}) {
    const project = await resolveProject(user, params);
    const warnings = [];
    let proposal = null;
    let reports = [];
    try {
      proposal = latestProposal(project.id);
    } catch (e) {
      warnings.push('方案版本读取失败：' + e.message);
    }
    try {
      reports = reportsForProject(project.id, 5);
    } catch (e) {
      warnings.push('日报读取失败：' + e.message);
    }
    return {
      ok: true,
      project: projectItem(project),
      // 只暴露版本元数据；技术摘要/商务摘要属于 CAP-018 的字段权限范围，不能从这里绕过。
      proposal: proposal
        ? {
          version: proposal.version,
          status: proposal.status || null,
          submitter: proposal.submitter || null,
          submittedAt: proposal.submittedAt || null,
        }
        : null,
      reports: (reports || []).map((r) => ({
        id: r.id || null,
        date: r.date || null,
        userName: r.userName || null,
        done: (r.done || []).map((i) => i.what ?? i),
        blockers: (r.blockers || []).map((i) => i.what ?? i),
        plan: (r.plan || []).map((i) => i.what ?? i),
      })),
      warnings,
    };
  },
};

const capProjectCreate = {
  id: 'CAP-005',
  domain: '项目',
  name: 'project.intake.create',
  description: '新建立项并派发首个技术任务；校验六项必填与四位负责人，附件必须是真实文件资产，返回服务端项目编号。',
  intentExamples: ['给三环立个项，附件用刚才的方案', '新建一个 AGV 集成项目，技术负责人方案工程师示例', '帮我提交立项并派单'],
  mode: 'WRITE',
  params: {
    customer: { type: 'string', required: true, description: '客户名称' },
    businessType: { type: 'string', required: true, description: '业务类型' },
    workshop: { type: 'string', required: true, description: '应用车间/区域' },
    requirement: { type: 'string', required: true, description: '需求/交付目标' },
    source: { type: 'string', required: true, description: '项目来源' },
    deliveryDate: { type: 'string', required: true, description: '计划交付日期 YYYY-MM-DD' },
    owners: { type: 'object', required: true, description: '{business,technical,commerce,finance} 四位负责人' },
    draftId: { type: 'string', required: false, description: '幂等草稿 ID' },
    companyId: { type: 'string', required: false, description: '客户公司 ID' },
    attachmentId: { type: 'string', required: false, description: '真实文件资产 ID' },
    extras: { type: 'object', required: false, description: '立项扩展字段' },
    task: { type: 'object', required: false, description: '首任务 {title,dueAt,dueDays}' },
    approverUserid: { type: 'string', required: false, description: '无立项权限时选择的审核人 userid/姓名' },
  },
  async handler(user, params = {}) {
    for (const key of ['customer', 'businessType', 'workshop', 'requirement', 'source', 'deliveryDate']) {
      need(params[key], key.replace(/[A-Z]/g, (m) => '_' + m).toUpperCase());
    }
    const owners = need(params.owners, 'OWNERS');
    if (!owners || typeof owners !== 'object') fail('INVALID_OWNERS', 'owners 必须是对象');
    for (const key of ['business', 'technical', 'commerce', 'finance']) {
      need(owners[key], 'OWNER_' + key.toUpperCase());
    }
    const delivery = new Date(params.deliveryDate);
    if (Number.isNaN(delivery.getTime())) fail('INVALID_DELIVERY_DATE', '计划交付日期格式无法识别');

    const attachmentId = params.attachmentId || params.extras?.attachmentId || null;
    let store = null;
    if (attachmentId) {
      store = await fileStore();
      const asset = store.getAsset(String(attachmentId));
      if (!asset) fail('ATTACHMENT_NOT_FOUND', `附件不存在：${attachmentId}`);
    }

    const info = {
      customer: String(params.customer).trim(),
      businessType: params.businessType,
      workshop: params.workshop,
      requirement: params.requirement,
      source: params.source,
      deliveryDate: delivery.toISOString(),
      owners: {
        business: String(owners.business).trim(),
        technical: String(owners.technical).trim(),
        commerce: String(owners.commerce).trim(),
        finance: String(owners.finance).trim(),
      },
    };
    if (params.companyId) info.companyId = String(params.companyId);
    if (params.draftId) info.draftId = String(params.draftId);
    if (attachmentId) info.attachmentId = String(attachmentId);
    if (params.extras && typeof params.extras === 'object') info.extras = params.extras;
    if (params.task && typeof params.task === 'object') info.task = params.task;

    let result;
    try {
      result = unwrap(await createAndDispatch(user, info));
    } catch (error) {
      if (error?.code !== 'FORBIDDEN') throw error;
      const { createApprovalRequest } = await import('../collab/createApproval.js');
      return createApprovalRequest(user, {
        kind: 'project',
        payload: info,
        approverUserid: params.approverUserid || params.approver || '',
        channelType: 'bot',
      });
    }
    let attachmentLink = null;
    if (attachmentId && store && result?.projectId) {
      try {
        const linked = store.linkAsset(String(attachmentId), 'project', String(result.projectId));
        attachmentLink = { fileId: String(attachmentId), ok: linked?.ok !== false, code: linked?.code || null };
      } catch (e) {
        attachmentLink = { fileId: String(attachmentId), ok: false, error: e.message };
      }
    }
    return { ...result, attachmentLink };
  },
};

const capProjectDaily = {
  id: 'CAP-006',
  domain: '项目',
  name: 'project.daily.submit',
  description: '给指定项目归档日报；日报与项目进度变更分开，默认不自动推进阶段（自动推进必须显式开启并过实施门禁）。',
  intentExamples: ['给这个项目记一下今天进展', '提交日报：今天完成现场调研，明天出方案', '三环项目今天完成了联调'],
  mode: 'WRITE',
  params: {
    projectId: { type: 'string', required: false, description: '项目 UUID（优先）' },
    projectKeyword: { type: 'string', required: false, description: '项目名称/编号/客户简称' },
    done: { type: 'array', required: false, description: '已完成事实' },
    doing: { type: 'array', required: false, description: '进行中事项' },
    blockers: { type: 'array', required: false, description: '阻塞/风险' },
    plan: { type: 'array', required: false, description: '明日计划（未完成）' },
    needHelp: { type: 'string', required: false, description: '需要的协助' },
    text: { type: 'string', required: false, description: '自然语言日报，服务端结构化' },
    requestId: { type: 'string', required: false, description: '幂等键' },
    advanceImplementation: { type: 'boolean', required: false, description: '是否推进实施（默认 false，须过实施门禁）' },
    confirmAdvance: { type: 'boolean', required: false, description: '自动推进项目进度的人工确认标记，advanceImplementation=true 时必填 true' },
  },
  async handler(user, params = {}) {
    let report = reportFromParams(params);
    if (!report && params.text) {
      report = await extractDaily(String(params.text));
      if (!report) report = fallbackReportFromText(params.text);
    }
    if (!report) need(null, 'REPORT');
    if (!report.done.length && !report.doing.length && !report.blockers.length && !report.plan.length && !report.needHelp) {
      fail('EMPTY_REPORT', '日报内容为空，未归档');
    }

    const projectParams = {
      projectId: params.projectId,
      projectKeyword: params.projectKeyword || params.project || report.project,
    };
    if (!projectParams.projectId && !projectParams.projectKeyword) need(null, 'PROJECT_ID_OR_KEYWORD');
    const project = await resolveProject(user, projectParams);

    const advanceImplementation = params.advanceImplementation === true;
    if (advanceImplementation && params.confirmAdvance !== true) {
      fail('HITL_CONFIRM_REQUIRED', '日报归档与项目进度变更分开；自动推进进度需人工确认（confirmAdvance=true）');
    }

    const rec = archiveReport({
      user,
      report,
      project,
      requestId: params.requestId != null ? String(params.requestId) : undefined,
      advanceImplementation,
    });
    if (rec && rec.ok === false) {
      fail(rec.code || 'DAILY_FAILED', rec.message || '日报归档失败', { serviceResult: rec });
    }
    return {
      ok: true,
      reportId: rec.id,
      date: rec.date,
      projectId: project.id,
      projectNumber: project.projectNumber || null,
      replayed: rec.replayed === true,
      report,
    };
  },
};

const capTaskList = {
  id: 'CAP-007',
  domain: '任务',
  name: 'task.list',
  description: '按当前用户查询我的任务、逾期/今日到期分组与任务详情；任务详情来自协作库 task_work 或 Twenty 任务源。',
  intentExamples: ['我还有哪些没完成', '查一下我的逾期任务', '这个任务的详情和进度记录'],
  mode: 'READ',
  params: {
    taskId: { type: 'string', required: false, description: '任务 ID；提供时返回任务详情' },
    status: { type: 'string', required: false, description: '状态筛选，可逗号分隔' },
    date: { type: 'string', required: false, description: '按到期日筛选 YYYY-MM-DD' },
    limit: { type: 'number', required: false, description: '最多返回条数' },
  },
  async handler(user, params = {}) {
    const taskId = params.taskId || params.task_id;
    if (taskId) {
      const local = getTaskWork(String(taskId));
      if (local) {
        if (!taskIsMine(user, local)) fail('FORBIDDEN', '无权查看该任务');
        return { ok: true, source: 'task_work', task: local };
      }
      const { listMyTasks } = await import('../repo.js');
      const r = await listMyTasks(user, { limit: 200 });
      const arr = Array.isArray(r) ? r : (r?.tasks || []);
      const node = arr.map((x) => (x?.node ? x.node : x)).find((x) => String(x.id) === String(taskId));
      if (!node) fail('NOT_FOUND', '任务不存在或不属于当前用户');
      return { ok: true, source: 'twenty', task: node };
    }

    const now = params.date ? new Date(`${params.date}T23:59:59+08:00`) : undefined;
    if (params.date && Number.isNaN(now.getTime())) fail('INVALID_DATE', '日期格式无法识别');
    const agg = await aggregateMyTasks(user, now ? { now } : {});
    if (!agg || agg.ok === false) {
      fail('TASK_AGGREGATE_FAILED', (agg && agg.error) || '任务数据暂不可用');
    }

    let items = agg.open || [];
    const statuses = String(params.status || '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (statuses.length) items = items.filter((t) => statuses.includes(String(t.status || '').toUpperCase()));
    if (params.date) {
      items = items.filter((t) => {
        if (!t.dueAt) return false;
        const d = new Date(t.dueAt);
        return !Number.isNaN(d.getTime()) && shanghaiDateStr(d) === String(params.date);
      });
    }
    const limit = Math.min(Math.max(Number(params.limit) || 100, 1), 200);
    return {
      ok: true,
      date: agg.date,
      counts: {
        open: (agg.open || []).length,
        dueToday: (agg.dueToday || []).length,
        overdue: (agg.overdue || []).length,
        pendingConfirm: (agg.pendingConfirm || []).length,
      },
      items: items.slice(0, limit),
      dueToday: agg.dueToday || [],
      overdue: agg.overdue || [],
      partial: agg.partial === true,
      errors: agg.errors || [],
    };
  },
};

const capTaskAccept = {
  id: 'CAP-008',
  domain: '任务',
  name: 'task.accept',
  description: '接单：把当前用户的待接任务从 TODO 推进到 IN_PROGRESS，复用 collab.actions.acceptTask 的权限与实施门禁。',
  intentExamples: ['这个任务我接了', '接下方案工程师示例派给我的任务', '帮我接单'],
  mode: 'WRITE',
  params: {
    taskId: { type: 'string', required: true, description: '任务 ID' },
    actionId: { type: 'string', required: false, description: '幂等动作 ID' },
  },
  async handler(user, params = {}) {
    const taskId = taskIdOf(params);
    return unwrap(acceptTask(user, taskId, params.actionId || params.requestId));
  },
};

const capTaskProgress = {
  id: 'CAP-009',
  domain: '任务',
  name: 'task.progress',
  description: '记录任务进展（progress 分支），不等于提交验收；复用 collab.actions.reportProgress 的真实状态机。',
  intentExamples: ['这项任务完成了现场调研', '记录一下这个任务今天做到哪了', '任务进展：设备已到场安装'],
  mode: 'WRITE',
  params: {
    taskId: { type: 'string', required: true, description: '任务 ID' },
    note: { type: 'string', required: true, description: '进展说明' },
  },
  async handler(user, params = {}) {
    const taskId = taskIdOf(params);
    const note = need(params.note || params.progress, 'NOTE');
    // actions.reportProgress 服务内置状态机但未做负责人校验；能力层补齐，避免代人报进展。
    const local = getTaskWork(String(taskId));
    if (local && !taskIsMine(user, local)) fail('FORBIDDEN', '只能为本人负责的任务记录进展');
    return unwrap(reportProgress(user, taskId, { note: String(note), blocked: false }));
  },
};

const capTaskBlock = {
  id: 'CAP-010',
  domain: '任务',
  name: 'task.block',
  description: '标记任务阻塞（progress blocked=true），保留阻塞原因；不改变任务负责人。',
  intentExamples: ['卡在客户没提供样品', '这个任务被供应商延误了，标记阻塞', '任务阻塞：等客户确认接口'],
  mode: 'WRITE',
  params: {
    taskId: { type: 'string', required: true, description: '任务 ID' },
    reason: { type: 'string', required: true, description: '阻塞原因' },
  },
  async handler(user, params = {}) {
    const taskId = taskIdOf(params);
    const reason = need(params.reason || params.note, 'REASON');
    const local = getTaskWork(String(taskId));
    if (local && !taskIsMine(user, local)) fail('FORBIDDEN', '只能为本人负责的任务标记阻塞');
    return unwrap(reportProgress(user, taskId, { note: String(reason), blocked: true }));
  },
};

const capTaskSubmit = {
  id: 'CAP-011',
  domain: '任务',
  name: 'task.submit',
  description: '提交任务验收及证据（submit 分支）；证据文本必填，附件 ID 必须是真实文件资产并回写任务关联。',
  intentExamples: ['任务做好了，帮我提交验收', '提交验收，证据是这份测试报告', '这个任务已完成，附件为现场照片'],
  mode: 'WRITE',
  params: {
    taskId: { type: 'string', required: true, description: '任务 ID' },
    evidence: { type: 'string', required: false, description: '证据说明' },
    fileIds: { type: 'array', required: false, description: '真实文件资产 ID 列表' },
    fileId: { type: 'string', required: false, description: '单个真实文件资产 ID' },
  },
  async handler(user, params = {}) {
    const taskId = taskIdOf(params);
    const fileIds = [];
    for (const id of [].concat(params.fileIds || [], params.fileId ? [params.fileId] : [])) {
      const v = String(id || '').trim();
      if (v && !fileIds.includes(v)) fileIds.push(v);
    }
    const evidenceInput = params.evidence || params.note || '';
    if (!String(evidenceInput).trim() && !fileIds.length) need(null, 'EVIDENCE');

    const store = fileIds.length ? await fileStore() : null;
    const assets = [];
    for (const id of fileIds) {
      const asset = store.getAsset(id);
      if (!asset) fail('EVIDENCE_FILE_NOT_FOUND', `证据文件不存在：${id}`);
      assets.push(asset);
    }
    const evidence = String(evidenceInput).trim()
      || `证据文件：${assets.map((a) => `${a.original_name || a.id}(${a.id})`).join('、')}`;

    const result = unwrap(submitTask(user, taskId, { evidence }));
    const linked = [];
    for (const id of fileIds) {
      try {
        const r = store.linkAsset(id, 'task', String(taskId));
        linked.push({ fileId: id, ok: r?.ok !== false, code: r?.code || null });
      } catch (e) {
        linked.push({ fileId: id, ok: false, error: e.message });
      }
    }
    return { ...result, evidenceFiles: linked };
  },
};

const capTaskReviewApprove = {
  id: 'CAP-012',
  domain: '任务',
  name: 'task.review.approve',
  description: '验收通过（review approve=true）；只允许任务验收人或管理员操作，复用 collab.actions.reviewTask。',
  intentExamples: ['这项任务验收通过', '通过验收，可以结单', '任务做得没问题，验收通过'],
  mode: 'APPROVE',
  params: {
    taskId: { type: 'string', required: true, description: '任务 ID' },
    note: { type: 'string', required: false, description: '验收意见' },
  },
  async handler(user, params = {}) {
    const taskId = taskIdOf(params);
    return unwrap(reviewTask(user, taskId, { approve: true, note: params.note || '' }));
  },
};

const capTaskReviewReject = {
  id: 'CAP-013',
  domain: '任务',
  name: 'task.review.reject',
  description: '验收退回（review approve=false），必须填写退回原因；只允许任务验收人或管理员操作。',
  intentExamples: ['退回这个任务，需要补测试结果', '验收不通过，现场照片不清晰', '退回任务并说明原因'],
  mode: 'APPROVE',
  params: {
    taskId: { type: 'string', required: true, description: '任务 ID' },
    reason: { type: 'string', required: true, description: '退回原因' },
  },
  async handler(user, params = {}) {
    const taskId = taskIdOf(params);
    const reason = need(params.reason || params.note, 'REASON');
    return unwrap(reviewTask(user, taskId, { approve: false, note: String(reason) }));
  },
};

const capTaskExtension = {
  id: 'CAP-014',
  domain: '任务',
  name: 'task.extension.request',
  description: '申请任务延期，填写新截止日期与原因；生成 PENDING 延期申请交管理员审批，不直接改截止日期。',
  intentExamples: ['任务推迟到下周三，原因是缺样品', '帮我申请延期到 11 月 30 日', '这个任务需要延期，客户还没确认'],
  mode: 'WRITE',
  params: {
    taskId: { type: 'string', required: true, description: '任务 ID' },
    newDue: { type: 'string', required: true, description: '新截止日期/时间' },
    reason: { type: 'string', required: true, description: '延期原因' },
  },
  async handler(user, params = {}) {
    const taskId = taskIdOf(params);
    const newDueRaw = need(params.newDue || params.newDueAt || params.dueDate, 'NEW_DUE');
    const reason = need(params.reason || params.note, 'REASON');
    const newDue = new Date(newDueRaw);
    if (Number.isNaN(newDue.getTime())) fail('INVALID_NEW_DUE', '新截止日期格式无法识别');

    // 服务层 requestExtension 未内嵌负责人校验；能力层先按本人任务校验，避免越权代报。
    const local = getTaskWork(String(taskId));
    if (local && !taskIsMine(user, local)) fail('FORBIDDEN', '只能为本人负责的任务申请延期');

    return unwrap(requestExtension(user, taskId, {
      newDue: newDue.toISOString(),
      reason: String(reason),
    }));
  },
};

// ============================================================
// CAP-054 ~ CAP-059：确认中心
// ============================================================

const capChangeList = {
  id: 'CAP-054',
  domain: '确认中心',
  name: 'changeDraft.list',
  description: '查询待我确认/我发起/已执行的变更草稿列表，或按草稿 ID 查看详情；详情按确认人、发起人、管理员权限裁剪字段。',
  intentExamples: ['有什么变更等我确认', '看看我发起的变更草稿', '打开这个变更草稿的详情'],
  mode: 'READ',
  params: {
    draftId: { type: 'string', required: false, description: '变更草稿 ID；提供时返回详情' },
    channelId: { type: 'string', required: false, description: '按渠道过滤' },
  },
  async handler(user, params = {}) {
    if (params.draftId) {
      const detail = unwrap(ChangeDraft.getDraft(String(params.draftId), user));
      return { ok: true, mode: 'detail', ...detail };
    }
    const channelId = params.channelId ? String(params.channelId) : undefined;
    let result;
    try {
      result = ChangeDraft.listPending(user, channelId ? { channelId } : {});
    } catch (e) {
      // 服务层 channelId 查询存在别名缺陷（与 server.js 相同兜底），退化为全量后过滤。
      result = ChangeDraft.listPending(user, {});
      if (channelId) {
        const byChannel = (arr) => (arr || []).filter((x) => String(x.channelId || '') === channelId);
        result = {
          toConfirm: byChannel(result.toConfirm),
          mine: byChannel(result.mine),
          executed: byChannel(result.executed),
        };
      }
    }
    return { ok: true, mode: 'list', ...result };
  },
};

const capChangeEdit = {
  id: 'CAP-055',
  domain: '确认中心',
  name: 'changeDraft.edit',
  description: '编辑变更草稿（仅草稿状态可改），基于 expectedRevision 做乐观锁并重算 payloadHash；不直接执行变更。',
  intentExamples: ['这项待办负责人改成研发工程师示例', '把变更草稿里的交付日期改成 12 月 5 日', '修改草稿，金额改为 10 万'],
  mode: 'WRITE',
  params: {
    draftId: { type: 'string', required: true, description: '变更草稿 ID' },
    expectedRevision: { type: 'number', required: true, description: '当前草稿版本号（乐观锁）' },
    patch: { type: 'array', required: true, description: '差异项 [{field,oldValue,newValue,evidence,op}]' },
    requestId: { type: 'string', required: false, description: '幂等键' },
  },
  async handler(user, params = {}) {
    const draftId = need(params.draftId, 'DRAFT_ID');
    const expectedRevision = need(
      params.expectedRevision !== undefined ? params.expectedRevision : params.revision,
      'EXPECTED_REVISION',
    );
    const patch = normalizePatch(params);
    return unwrap(ChangeDraft.patchDraft(user, String(draftId), {
      expectedRevision,
      patch,
      requestId: params.requestId != null ? String(params.requestId) : null,
    }));
  },
};

const capChangeResubmit = {
  id: 'CAP-056',
  domain: '确认中心',
  name: 'changeDraft.resubmit',
  description: '修改后重新提交变更草稿，重走确认审批；未显式提供确认人时沿用该草稿上一轮的确认人/角色范围。',
  intentExamples: ['修改好了，重新提交', '重新提交这份变更草稿', '按原来的确认人再走一遍审批'],
  mode: 'WRITE',
  params: {
    draftId: { type: 'string', required: true, description: '变更草稿 ID' },
    confirmers: { type: 'array', required: false, description: '确认人 [{role?,userid?,scope?}]，不填则沿用上一轮' },
    expiresInMs: { type: 'number', required: false, description: '确认有效期毫秒数' },
  },
  async handler(user, params = {}) {
    const draftId = need(params.draftId, 'DRAFT_ID');
    let confirmers = params.confirmers;
    if (confirmers !== undefined && !Array.isArray(confirmers)) fail('INVALID_CONFIRMERS', 'confirmers 必须是数组');
    if (!confirmers || confirmers.length === 0) {
      confirmers = priorConfirmersOf(String(draftId), user);
    }
    if (!confirmers.length) need(null, 'CONFIRMERS');

    const opts = { confirmers };
    if (Number(params.expiresInMs) > 0) opts.expiresInMs = Number(params.expiresInMs);
    return unwrap(ChangeDraft.submitForConfirm(user, String(draftId), opts));
  },
};

const capChangeConfirmExecute = {
  id: 'CAP-057',
  domain: '确认中心',
  name: 'changeDraft.confirmAndExecute',
  description: '确认并执行变更草稿：confirm 生成执行清单后交给 changeExecutor 逐项真实执行；部分成功/未知/失败按实际结果返回，不写全成功。',
  intentExamples: ['确认这批变更', '确认并执行这份草稿', '这批变更我确认了，执行吧'],
  mode: 'APPROVE',
  params: {
    draftId: { type: 'string', required: true, description: '变更草稿 ID' },
    revision: { type: 'number', required: true, description: '待确认的草稿版本号' },
    itemIds: { type: 'array', required: false, description: '指定变更项（当前服务要求整单确认）' },
    expectedPayloadHash: { type: 'string', required: false, description: '确认卡上的 payloadHash' },
    requestId: { type: 'string', required: false, description: '幂等键' },
  },
  async handler(user, params = {}) {
    const draftId = need(params.draftId, 'DRAFT_ID');
    const revision = need(params.revision !== undefined ? params.revision : params.expectedRevision, 'REVISION');

    const confirmed = ChangeDraft.confirm(user, String(draftId), {
      revision,
      itemIds: Array.isArray(params.itemIds) ? params.itemIds : null,
      requestId: params.requestId != null ? String(params.requestId) : null,
      expectedPayloadHash: params.expectedPayloadHash,
    });
    if (confirmed && confirmed.ok === false) {
      fail(confirmed.code || 'CONFIRM_FAILED', confirmed.message || '确认变更失败', { serviceResult: confirmed });
    }
    if (confirmed.replayed && ['SUCCEEDED', 'PARTIAL', 'UNKNOWN', 'FAILED', 'EXECUTING'].includes(confirmed.status)) {
      if (confirmed.status !== 'SUCCEEDED') {
        fail('EXEC_NOT_SUCCESS', `上次执行状态为 ${confirmed.status}，未重复执行，请到确认中心核对`, { status: confirmed.status, replayed: true });
      }
      return { ok: true, replayed: true, draftId: String(draftId), status: confirmed.status, results: [] };
    }

    const exec = await executeConfirmedDraft(user, String(draftId), confirmed.executionList || []);
    if (exec && exec.ok === false) {
      fail(exec.code || 'EXECUTE_FAILED', '变更执行失败', { serviceResult: exec });
    }
    const status = exec.draftStatus;
    if (status === 'FAILED' || status === 'UNKNOWN') {
      fail(status === 'FAILED' ? 'EXEC_FAILED' : 'EXEC_UNKNOWN', `变更执行${status === 'FAILED' ? '失败' : '结果未知'}，请到确认中心核对`, { status, results: exec.results || [] });
    }
    return {
      ok: status === 'SUCCEEDED',
      code: status === 'PARTIAL' ? 'EXEC_PARTIAL' : undefined,
      draftId: String(draftId),
      status,
      partial: status === 'PARTIAL',
      results: exec.results || [],
      remainingConfirmers: confirmed.remainingConfirmers,
    };
  },
};

const capChangeReject = {
  id: 'CAP-058',
  domain: '确认中心',
  name: 'changeDraft.reject',
  description: '退回变更草稿，必须填写退回理由并持久化状态；只允许授权确认人或管理员操作。',
  intentExamples: ['退回，日期不对', '这份变更退回，金额需要重新核算', '拒绝这次变更并说明原因'],
  mode: 'APPROVE',
  params: {
    draftId: { type: 'string', required: true, description: '变更草稿 ID' },
    reason: { type: 'string', required: true, description: '退回理由' },
    requestId: { type: 'string', required: false, description: '幂等键' },
  },
  async handler(user, params = {}) {
    const draftId = need(params.draftId, 'DRAFT_ID');
    const reason = need(params.reason, 'REASON');
    return unwrap(ChangeDraft.reject(user, String(draftId), {
      reason: String(reason),
      requestId: params.requestId != null ? String(params.requestId) : null,
    }));
  },
};

const capChangeCancel = {
  id: 'CAP-059',
  domain: '确认中心',
  name: 'changeDraft.cancel',
  description: '取消本人发起且尚未执行的变更草稿；已确认/执行中的步骤不能假装撤销，服务层会按状态拒绝。',
  intentExamples: ['取消我这份未执行草稿', '这份变更不做了，取消掉', '撤销我发起的变更草稿'],
  mode: 'WRITE',
  params: {
    draftId: { type: 'string', required: true, description: '变更草稿 ID' },
  },
  async handler(user, params = {}) {
    const draftId = need(params.draftId, 'DRAFT_ID');
    return unwrap(ChangeDraft.cancel(user, String(draftId)));
  },
};

// ============================================================
// 导出（顺序按 CAP 编号）
// ============================================================

export const capabilities = [
  capProjectList,
  capProjectDetail,
  capProjectCreate,
  capProjectDaily,
  capTaskList,
  capTaskAccept,
  capTaskProgress,
  capTaskBlock,
  capTaskSubmit,
  capTaskReviewApprove,
  capTaskReviewReject,
  capTaskExtension,
  capChangeList,
  capChangeEdit,
  capChangeResubmit,
  capChangeConfirmExecute,
  capChangeReject,
  capChangeCancel,
];

export default capabilities;
