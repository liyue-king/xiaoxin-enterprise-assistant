import { canReadField, resolveUser } from '../authz.js';
import { listCapabilities, executeCapability } from '../capabilities/index.js';
import {
  executeDshArtifactGet,
  executeDshCompanyExport,
} from './dshArtifactTools.js';
import {
  cancel as cancelDshIntake,
  confirm as confirmDshIntake,
  get as getDshIntake,
  patch as patchDshIntake,
  prepare as prepareDshIntake,
  resolvePresentedConfirmation,
  resolveUniquePresentedConfirmation,
  stageResponseForRun,
} from './dshIntakeTools.js';
import { executeDshProjectTool } from './dshProjectTools.js';
import {
  audienceAllowsAclData,
  executeExecutiveTool,
  privateContextRequired,
} from './executiveTools.js';
import { verifyToolTicket } from './toolTicket.js';

/**
 * First Buddy pilot tool surface.
 *
 * This module is intentionally narrower than toolCatalog.js. It exposes only
 * read-only customer tools and maps every outcome to a stable envelope. The
 * DSH worker calls this gateway; the model never receives a server credential.
 */
const PILOT_TOOL_SPECS = [
  {
    capabilityId: 'CAP-024',
    name: 'crm.companies.search',
    description: '按名称检索当前员工有权访问的公司候选。多个候选时不得擅自选择第一条。',
    objectType: 'company',
    ambiguousWhenMultiple: true,
    arguments: {
      q: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '公司名称或简称关键词',
      },
      limit: {
        type: 'integer',
        min: 1,
        max: 20,
        description: '返回条数上限，最多 20',
      },
      offset: {
        type: 'integer',
        min: 0,
        max: 1000,
        description: '分页偏移',
      },
    },
  },
  {
    capabilityId: 'CAP-024',
    name: 'crm.companies.export',
    description: '按当前员工权限检索客户并生成私有 Excel 客户清单。仅当用户明确要求导出或下载客户清单时调用。',
    objectType: 'company_export',
    readOnly: false,
    artifact: true,
    arguments: {
      q: {
        type: 'string',
        maxLength: 200,
        description: '可选的公司名称或简称关键词；为空时导出当前员工可见的客户',
      },
      limit: {
        type: 'integer',
        min: 1,
        max: 1000,
        description: '导出条数上限，最多 1000',
      },
    },
  },
  {
    capabilityId: 'CAP-024',
    name: 'artifacts.get',
    description: '读取当前员工有权下载的制品元数据，并返回短时有效的签名下载凭证。不会返回服务器文件路径。',
    objectType: 'artifact',
    artifactRead: true,
    arguments: {
      artifactId: {
        type: 'string',
        required: true,
        minLength: 5,
        maxLength: 200,
        description: '制品 ID；必须来自当前员工的导出结果或文件中心',
      },
    },
  },
  {
    capabilityId: 'CAP-023',
    name: 'crm.companies.profile',
    description: '按公司 ID 读取当前员工有权访问的公司档案、联系人、商机和互动。',
    objectType: 'company_profile',
    arguments: {
      id: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '公司 ID；必须来自公司检索或用户明确选择',
      },
    },
  },
  {
    capabilityId: 'CAP-106',
    name: 'crm.contacts.list',
    description: '列出当前员工有权访问的指定公司联系人。',
    objectType: 'contact',
    arguments: {
      companyId: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '公司 ID',
      },
      limit: {
        type: 'integer',
        min: 1,
        max: 100,
        description: '返回条数上限，最多 100',
      },
      offset: {
        type: 'integer',
        min: 0,
        max: 10000,
        description: '分页偏移',
      },
    },
  },
  {
    capabilityId: 'CAP-029',
    name: 'crm.interactions.list',
    description: '列出当前员工有权访问的指定公司互动，可按日期筛选。',
    objectType: 'interaction',
    arguments: {
      companyId: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '公司 ID',
      },
      dateFrom: {
        type: 'date',
        description: '起始日期，格式 YYYY-MM-DD',
      },
      dateTo: {
        type: 'date',
        description: '结束日期，格式 YYYY-MM-DD',
      },
      limit: {
        type: 'integer',
        min: 1,
        max: 100,
        description: '返回条数上限，最多 100',
      },
      offset: {
        type: 'integer',
        min: 0,
        max: 10000,
        description: '分页偏移',
      },
    },
  },
  {
    capabilityId: 'CAP-003',
    name: 'projects.find_similar',
    description: '按行业、设备、车间、客户或场景关键词，从当前员工可见项目中检索历史相似项目。只返回项目主档和匹配理由。',
    objectType: 'project',
    executive: true,
    arguments: {
      query: {
        type: 'string',
        maxLength: 300,
        description: '用户描述的场景、工序、设备或历史项目线索',
      },
      industry: {
        type: 'string',
        maxLength: 120,
        description: '可选行业或业务类型',
      },
      equipment: {
        type: 'string',
        maxLength: 120,
        description: '可选设备、算法或工序',
      },
      customer: {
        type: 'string',
        maxLength: 200,
        description: '可选历史客户名称',
      },
      limit: {
        type: 'integer',
        min: 1,
        max: 20,
        description: '候选项目数，默认 5',
      },
    },
  },
  {
    capabilityId: 'CAP-003',
    name: 'projects.list',
    description: '按当前员工权限列出项目，可按阶段、负责人、客户、健康状态、逾期、排序和是否包含已关闭项目筛选。',
    objectType: 'project',
    projectTool: true,
    mode: 'READ',
    arguments: {
      status: { type: 'string', maxLength: 200, description: '项目阶段代码或中文名，可逗号分隔' },
      owner: { type: 'string', maxLength: 200, description: '负责人姓名或 userid；本人可写 me' },
      customer: { type: 'string', maxLength: 200, description: '客户名称关键词' },
      health: { type: 'string', maxLength: 40, description: 'normal/watch/block 或正常/关注/阻塞' },
      overdue: { type: 'boolean', description: '仅看交付日期已逾期项目' },
      sort: { type: 'string', maxLength: 40, description: 'updatedAt/deliveryDate/projectNumber/name/stage' },
      sortDir: { type: 'string', maxLength: 8, description: 'asc 或 desc' },
      includeClosed: { type: 'boolean', description: '是否包含已完成或关闭项目' },
      limit: { type: 'integer', min: 1, max: 100, description: '最多返回条数，默认 50' },
    },
  },
  {
    capabilityId: 'CAP-004',
    name: 'projects.get',
    description: '按真实项目 ID、项目编号、名称或客户关键词读取一个项目详情、四负责人、方案版本和近期日报进展。多个候选时必须歧义澄清。',
    objectType: 'project',
    projectTool: true,
    mode: 'READ',
    arguments: {
      projectId: { type: 'string', maxLength: 200, description: '真实项目 ID；优先使用' },
      projectKeyword: { type: 'string', maxLength: 200, description: '项目编号、名称或客户关键词' },
    },
  },
  {
    capabilityId: 'CAP-117',
    name: 'project.number.list',
    description: '查询当前员工有权查看的项目编号、名称、类型和可生成编号的类型列表，可按名称或编号搜索。',
    objectType: 'project_number',
    projectTool: true,
    mode: 'READ',
    arguments: {
      q: { type: 'string', maxLength: 200, description: '项目名称或编号关键词' },
    },
  },
  {
    capabilityId: 'CAP-118',
    name: 'project.number.preview',
    description: '根据完整项目名称和类型生成待确认项目编号单。只预检，不占用序号，不创建项目。',
    objectType: 'project_number_confirmation',
    projectTool: true,
    mode: 'READ',
    arguments: {
      name: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '完整项目名称',
      },
      businessType: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 120,
        description: '工业视觉 IV、AI智慧视觉 AI、智慧园区 SP 或 AGV集成',
      },
    },
  },
  {
    capabilityId: 'CAP-118',
    name: 'project.number.confirm',
    description: '仅在用户本轮明确确认后，登记当前私聊唯一待确认的项目编号。重复确认返回同一编号。',
    objectType: 'project_number',
    projectTool: true,
    mode: 'WRITE',
    readOnly: false,
    requiresConfirmationIntent: 'confirm',
    arguments: {},
  },
  {
    capabilityId: 'CAP-118',
    name: 'project.number.cancel',
    description: '仅在用户本轮明确取消后，取消当前私聊唯一待确认的项目编号单，不删除已登记编号。',
    objectType: 'project_number',
    projectTool: true,
    mode: 'WRITE',
    readOnly: false,
    requiresConfirmationIntent: 'cancel',
    arguments: {},
  },
  {
    capabilityId: 'CAP-081',
    name: 'knowledge.search',
    description: '检索当前员工有权查看的已发布知识文档和结构化知识条目，并返回来源。',
    objectType: 'knowledge',
    executive: true,
    arguments: {
      query: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 500,
        description: '要检索的制度、方案、设备、案例或技术问题',
      },
      category: {
        type: 'string',
        maxLength: 120,
        description: '可选知识分类',
      },
      limit: {
        type: 'integer',
        min: 1,
        max: 20,
        description: '返回条数，默认 5',
      },
    },
  },
  {
    capabilityId: 'CAP-119',
    name: 'meetings.decisions',
    description: '按问题、项目或日期范围检索当前员工有权查看的正式会议决定、纪要线索和行动项。只有 confirmedDecisions 中 status=CONFIRMED 的记录可称为正式决定。',
    objectType: 'meeting_decision',
    executive: true,
    arguments: {
      query: {
        type: 'string',
        maxLength: 500,
        description: '会议主题、决定内容或追问关键词',
      },
      projectId: {
        type: 'string',
        maxLength: 240,
        description: '可选关联项目 ID',
      },
      companyId: {
        type: 'string',
        maxLength: 240,
        description: '可选关联公司 ID 或名称线索',
      },
      dateFrom: {
        type: 'date',
        description: '起始日期，格式 YYYY-MM-DD',
      },
      dateTo: {
        type: 'date',
        description: '结束日期，格式 YYYY-MM-DD',
      },
      limit: {
        type: 'integer',
        min: 1,
        max: 20,
        description: '返回会议数，默认 5',
      },
    },
  },
  {
    capabilityId: 'CAP-030',
    name: 'crm.opportunities.list',
    description: '列出当前员工有权查看的商机，可按客户、商机名称、阶段和“我负责”筛选。金额按字段权限裁剪。只读，不修改商机。',
    objectType: 'opportunity',
    executive: true,
    arguments: {
      query: {
        type: 'string',
        maxLength: 300,
        description: '商机名称或客户名称关键词',
      },
      stage: {
        type: 'string',
        maxLength: 100,
        description: '可选阶段代码或中文阶段名',
      },
      mine: {
        type: 'boolean',
        description: '是否仅查看本人负责或参与的商机',
      },
      cursor: {
        type: 'string',
        maxLength: 500,
        description: '上一页返回的 nextCursor；用户明确要求下一页或继续列出时传入',
      },
      limit: {
        type: 'integer',
        min: 1,
        max: 100,
        description: '最多返回条数，默认 50',
      },
    },
  },
  {
    capabilityId: 'CAP-030',
    name: 'crm.opportunity_summary',
    description: '读取一条有权查看的商机摘要、负责人、阶段、下次跟进和最近有效客户互动证据。金额和字段按当前员工权限裁剪。',
    objectType: 'opportunity',
    executive: true,
    arguments: {
      id: {
        type: 'string',
        maxLength: 240,
        description: '商机 ID；已知时优先传入',
      },
      query: {
        type: 'string',
        maxLength: 300,
        description: '商机名称或客户名称关键词；未提供 id 时必填',
      },
      staleAfterDays: {
        type: 'integer',
        min: 1,
        max: 365,
        description: '可选停滞阈值；只有业务明确给出阈值时才传入',
      },
    },
  },
  {
    capabilityId: 'CAP-031',
    name: 'crm.intake.prepare',
    description: '把一段自然语言整理成商机接入草稿。只创建草稿，不发号、不创建客户、联系人或正式商机；缺少字段时列出待补项。',
    objectType: 'opportunity_intake',
    intakeTool: true,
    mode: 'WRITE',
    readOnly: false,
    arguments: {
      customer: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '客户或公司名称',
      },
      name: {
        type: 'string',
        maxLength: 300,
        description: '商机名称',
      },
      businessType: {
        type: 'string',
        maxLength: 120,
        description: '业务类型或商机类别',
      },
      amountYuan: {
        type: 'number',
        min: 0,
        max: 10000000000000,
        description: '预算或金额，单位为元',
      },
      requirement: {
        type: 'string',
        maxLength: 8000,
        description: '客户需求',
      },
      nextStep: {
        type: 'string',
        maxLength: 2000,
        description: '下一步动作，例如下周三发方案',
      },
      contact: {
        type: 'string',
        maxLength: 200,
        description: '联系人姓名',
      },
      closeDate: {
        type: 'date',
        description: '明确的预计成交日期，格式 YYYY-MM-DD',
      },
      entityId: {
        type: 'string',
        maxLength: 200,
        description: '已确认的公司 ID',
      },
      maintenanceOwner: {
        type: 'string',
        maxLength: 200,
        description: '主维护人姓名；服务端会校验为已认证员工，无法唯一匹配时留空，禁止猜测',
      },
      decisionOwner: {
        type: 'string',
        maxLength: 200,
        description: '决策负责人姓名；服务端会校验为已认证员工，无法唯一匹配时留空，禁止猜测',
      },
      approver: {
        type: 'string',
        maxLength: 200,
        description: '审核人姓名或 userid；无商机权限的用户提交时可选，未提供则默认管理员',
      },
    },
  },
  {
    capabilityId: 'CAP-032',
    name: 'crm.intake.get',
    description: '读取当前会话拥有的商机接入草稿、版本、金额、下一步和待补字段。',
    objectType: 'opportunity_intake',
    intakeTool: true,
    arguments: {
      draftId: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '当前会话已有的草稿 ID',
      },
      expectedRevision: {
        type: 'integer',
        min: 0,
        max: 1000000,
        description: '可选版本校验',
      },
    },
  },
  {
    capabilityId: 'CAP-033',
    name: 'crm.intake.patch',
    description: '修改当前会话已有的商机接入草稿，保留同一 draftId 并提升 revision。仍然不发号和正式写入。',
    objectType: 'opportunity_intake',
    intakeTool: true,
    mode: 'WRITE',
    readOnly: false,
    arguments: {
      draftId: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '当前会话已有的草稿 ID',
      },
      expectedRevision: {
        type: 'integer',
        required: true,
        min: 0,
        max: 1000000,
        description: '草稿当前版本',
      },
      customer: { type: 'string', maxLength: 200, description: '客户或公司名称' },
      name: { type: 'string', maxLength: 300, description: '商机名称' },
      businessType: { type: 'string', maxLength: 120, description: '业务类型或类别' },
      amountYuan: {
        type: 'number',
        min: 0,
        max: 10000000000000,
        description: '修改后的金额，单位为元',
      },
      requirement: { type: 'string', maxLength: 8000, description: '客户需求' },
      nextStep: { type: 'string', maxLength: 2000, description: '下一步动作' },
      contact: { type: 'string', maxLength: 200, description: '联系人姓名' },
      closeDate: { type: 'date', description: '明确的预计成交日期 YYYY-MM-DD' },
      entityId: { type: 'string', maxLength: 200, description: '已确认的公司 ID' },
      maintenanceOwner: {
        type: 'string',
        maxLength: 200,
        description: '主维护人姓名；服务端会校验为已认证员工',
      },
      decisionOwner: {
        type: 'string',
        maxLength: 200,
        description: '决策负责人姓名；服务端会校验为已认证员工',
      },
    },
  },
  {
    capabilityId: 'CAP-034',
    name: 'crm.intake.confirm',
    description: '用户明确确认后，提交当前商机草稿。会正式发号并写入 CRM；只可在用户本轮明确说确认/提交时调用。',
    objectType: 'opportunity_intake',
    intakeTool: true,
    mode: 'WRITE',
    readOnly: false,
    requiresConfirmationIntent: 'confirm',
    arguments: {
      draftId: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '当前会话已有的草稿 ID',
      },
      expectedRevision: {
        type: 'integer',
        required: true,
        min: 0,
        max: 1000000,
        description: '用户看到并确认的草稿版本',
      },
    },
  },
  {
    capabilityId: 'CAP-033',
    name: 'crm.intake.cancel',
    description: '用户明确取消后，取消当前会话的商机接入草稿。只改变草稿状态，不删除正式业务记录。',
    objectType: 'opportunity_intake',
    intakeTool: true,
    mode: 'WRITE',
    readOnly: false,
    requiresConfirmationIntent: 'cancel',
    arguments: {
      draftId: {
        type: 'string',
        required: true,
        minLength: 1,
        maxLength: 200,
        description: '当前会话已有的草稿 ID',
      },
      expectedRevision: {
        type: 'integer',
        required: true,
        min: 0,
        max: 1000000,
        description: '用户看到并取消的草稿版本',
      },
    },
  },
];

const PILOT_TOOL_BY_NAME = new Map(PILOT_TOOL_SPECS.map((spec) => [spec.name, spec]));
const PILOT_CAPABILITY_IDS = new Set(PILOT_TOOL_SPECS.map((spec) => spec.capabilityId));
const SAFE_WRITE_CAPABILITY_IDS = new Set([
  'CAP-031',
  'CAP-033',
  'CAP-034',
  'CAP-118',
]);
const DSH_INTAKE_TOOL_NAMES = Object.freeze(
  PILOT_TOOL_SPECS.filter((spec) => spec.intakeTool === true).map((spec) => spec.name),
);
const DSH_INTAKE_TOOL_NAME_SET = new Set(DSH_INTAKE_TOOL_NAMES);
const DSH_PROJECT_ACTION_TOOL_NAME_SET = new Set([
  'project.number.preview',
  'project.number.confirm',
  'project.number.cancel',
]);
const PRIVATE_ACL_TOOL_NAMES = new Set([
  'crm.companies.search',
  'crm.companies.export',
  'artifacts.get',
  'crm.companies.profile',
  'crm.contacts.list',
  'crm.interactions.list',
  'projects.find_similar',
  'projects.list',
  'projects.get',
  'project.number.list',
  'project.number.preview',
  'project.number.confirm',
  'project.number.cancel',
  'meetings.decisions',
  'crm.opportunities.list',
  'crm.opportunity_summary',
  'crm.intake.prepare',
  'crm.intake.get',
  'crm.intake.patch',
  'crm.intake.confirm',
  'crm.intake.cancel',
]);
export const BUDDY_PILOT_TOOL_NAMES = Object.freeze(
  PILOT_TOOL_SPECS.map((spec) => spec.name),
);
const BUDDY_PILOT_TOOL_NAME_SET = new Set(BUDDY_PILOT_TOOL_NAMES);
const RESERVED_ARGUMENTS = new Set([
  'user',
  'userid',
  'userId',
  'actor',
  'actorUserId',
  'role',
  'roleCode',
  'tenant',
  'tenantId',
  'scopeKey',
  'audience',
  'runId',
  'capabilityId',
  'confirmationToken',
  'presentationId',
  'contentHash',
  'operationKey',
  'executionRevision',
  'executionHash',
]);

function envelope(status, fields = {}) {
  return {
    status,
    ...fields,
  };
}

function denied(code = 'TOOL_FORBIDDEN') {
  return envelope('forbidden', { ok: false, code });
}

function cancelled() {
  return envelope('cancelled', {
    ok: false,
    code: 'TOOL_CANCELLED',
    message: '任务已取消。',
  });
}

function bindingMismatch(claims, binding) {
  for (const key of ['tenantId', 'runId', 'scopeKey', 'leaseOwner', 'leaseEpoch']) {
    if (binding?.[key] != null && String(binding[key]) !== String(claims[key])) return true;
  }
  return false;
}

function localTenantMatches(claims, actor) {
  const claimTenant = String(claims?.tenantId || '').trim();
  const actorTenant = String(actor?.tenantId || 'demo').trim();
  // Local knowledge, meeting and CRM collaborators do not yet carry a
  // tenant column. Until that isolation layer exists, only the built-in
  // tenant may use these tools.
  return claimTenant === actorTenant && claimTenant === 'demo';
}

function audienceForScopeKey(scopeKey) {
  const scope = String(scopeKey || '').trim().toLowerCase();
  if (/^(?:single|private|dm):/.test(scope)) {
    return { type: 'private' };
  }
  if (/^(?:group|groupchat):/.test(scope)) {
    return { type: 'group' };
  }
  // Fail closed. An unrecognized scope might reach more than one person.
  return { type: 'unknown' };
}

export function dshConfirmationIntentForText(rawText) {
  const value = String(rawText || '').trim();
  const explicitlyCancelsBusinessDraft = (
    /(?:取消|放弃|撤销|作废)(?:掉)?\s*(?:这份|当前|刚才那?|这个)?\s*(?:笔|份)?\s*(?:还没提交的|未提交的|待确认的)?\s*(?:商机|客户|联系人)?\s*草稿/
      .test(value)
    || /(?:这份|当前|刚才那?|这个)\s*(?:笔|份)?\s*(?:还没提交的|未提交的|待确认的)?\s*(?:商机|客户|联系人)?\s*草稿\s*(?:先|就)?\s*(?:取消|放弃|作废|不要了|不建了|不提交了|不建档了)/
      .test(value)
  );
  if (
    /^(?:(?:请|好的?|可以|行|没问题)[，,\s]*)?(?:确认|确定|确认执行|确认提交|按这个提交|按这个建档|提交|保存)(?:执行|建档|提交)?(?:吧|。|！|!)?$/
      .test(value)
    || /^(?:(?:请|好的?|可以|行|没问题)[，,\s]*)?(?:确认|确定|提交)(?:这个|当前|待确认)?项目编号(?:吧|。|！|!)?$/
      .test(value)
  ) return 'confirm';
  if (
    explicitlyCancelsBusinessDraft
    ||
    /^(?:(?:请|好的?|可以|行)[，,\s]*)?(?:取消|取消建档|算了|不建了|先不建|放弃)(?:吧|。|！|!)?$/
      .test(value)
    || /^(?:(?:请|好的?|可以|行)[，,\s]*)?(?:取消|放弃)(?:这个|当前|待确认)?项目编号(?:吧|。|！|!)?$/
      .test(value)
  ) return 'cancel';
  return 'none';
}

export function selectDshToolNamesForText(rawText) {
  const value = String(rawText || '').trim();
  const selected = new Set();
  const add = (...names) => {
    for (const name of names) {
      if (BUDDY_PILOT_TOOL_NAME_SET.has(name)) selected.add(name);
    }
  };

  const confirmationIntent = dshConfirmationIntentForText(value);
  if (confirmationIntent === 'confirm') {
    return ['crm.intake.get', 'crm.intake.confirm'];
  }
  if (confirmationIntent === 'cancel') {
    return ['crm.intake.get', 'crm.intake.cancel'];
  }

  const correctionRequested = /(?:改成|改为|更正|纠正|修正|补充|更新|金额.{0,12}(?:错|不对)|说错)/.test(value);
  const businessWriteRequested = (
    /(?:新增|新建|创建|建个|加个|新加|添加|录入|登记|建档).{0,60}(?:客户|公司|联系人|商机|商机线索|需求|预算)/.test(value)
    || (
      value.length >= 20
      && /(?:客户|公司|联系人|商机|拜访|跟进|预算|需求|方案)/.test(value)
      && /(?:帮我|请|登记|录入|建档|报了|去了|见了|想做|需要做)/.test(value)
    )
  );
  const draftReadRequested = /(?:商机草稿|当前草稿|这条草稿|刚才那笔|草稿版本|还缺什么)/.test(value);
  const businessTypeContinuation = /^(?:工业视觉|AI智慧视觉|智慧园区|AGV集成|SOP|仪表|表计)$/i.test(value);
  const explicitReadRequested = /(?:查询|查找|查看|查|找|看|列出|显示|搜索|整理|摘要|简报)/.test(value);

  if (correctionRequested || businessTypeContinuation) {
    if (!explicitReadRequested) {
      return ['crm.intake.get', 'crm.intake.patch'];
    }
    add('crm.intake.get', 'crm.intake.patch');
  }
  if (businessWriteRequested) {
    if (!explicitReadRequested) {
      return ['crm.intake.prepare'];
    }
    add('crm.intake.prepare');
  }
  if (draftReadRequested) {
    add('crm.intake.get');
  }

  const projectNumberRequested = /(?:项目编号|编号规则|编号生成)/.test(value);
  const projectNumberPreviewRequested = (
    /(?:生成|登记|申请|占用).{0,16}(?:项目编号|编号)/.test(value)
    || /(?:项目编号|编号).{0,16}(?:生成|登记|申请|占用)/.test(value)
  ) && !/(?:查询|查找|看看|列出|显示|搜索|规则|是什么|是多少)/.test(value);
  const projectObjectListRequested = (
    /(?:当前|已有|现有|全部|我的).{0,16}项目/.test(value)
    || /(?:所有).{0,16}项目(?!编号)/.test(value)
    || /项目.{0,12}(?:名称|列表|总览|全景)/.test(value)
  );
  const projectListCue = (
    /(?:所有|全部|列出|显示|查看|看看|有哪些|我的).{0,24}项目/.test(value)
    || /项目.{0,12}(?:列表|总览|全景|有哪些)/.test(value)
    || (
      /(?:查|找|看).{0,24}(?<!(?:类似|历史|以前|上次|案例))项目/.test(value)
      && !/(?:项目|工程).{0,8}(?:资料|文档|文件|方案|案例|知识)/.test(value)
      && !/(?:资料|文档|文件|方案|案例|知识).{0,8}(?:项目|工程)/.test(value)
    )
    || /项目.{0,24}(?:相关|关联)/.test(value)
  );
  const projectListRequested = projectListCue
    && (!projectNumberRequested || projectObjectListRequested);
  const projectNumberListRequested = projectNumberRequested
    && !projectNumberPreviewRequested
    && !projectListRequested
    && !/(?:规则|制度|知识库|资料)/.test(value);
  const projectDetailRequested = (
    /(?:项目详情|项目进展|项目负责人|项目阶段|打开项目|看下.{0,12}项目)/.test(value)
    || /(?:XM|IV|AI|SP|AGV)-?\d{2}-?\d{3}/i.test(value)
  ) && !projectNumberRequested;

  if (projectNumberPreviewRequested) {
    return ['project.number.preview'];
  }
  if (projectNumberListRequested) {
    return ['project.number.list'];
  }
  if (projectListRequested) {
    add('projects.list');
  }
  if (projectDetailRequested) {
    add('projects.get');
  }

  const exportRequested = /(?:导出|下载|生成).{0,24}(?:客户|公司).{0,24}(?:清单|列表|Excel|xlsx)/i
    .test(value)
    || /(?:客户|公司).{0,24}(?:清单|列表).{0,12}(?:导出|下载|Excel|xlsx)/i
      .test(value);
  const companyRequested = /(?:客户|公司|单位|企业)/.test(value);
  const customerDetailRequested = /(?:联系人|客户档案|客户详情|客户简报|客户调研|客户画像|客户资料|客户情况|客户进展|客户状态|最近沟通|最近怎么样|最近咋样|聊得如何|跟得怎么样|拜访简报|拜访记录|沟通记录|互动记录|跟进记录|最近联系|最近跟进|联系人名单)/
    .test(value);
  const similarProjectRequested = !projectNumberRequested
    && !projectListRequested
    && !projectDetailRequested
    && /(?:类似|历史|以前|上次|案例)/.test(value)
    && /(?:项目|方案)/.test(value);
  const explicitKnowledgeRequested = /(?:知识库|制度|技术文档|选型|案例库|规范|政策|操作手册)/
    .test(value);
  const knowledgeRequested = explicitKnowledgeRequested
    || (
      !projectListRequested
      && !projectDetailRequested
      && /(?:资料|文档|文件|方案|案例)/.test(value)
    );
  const meetingRequested = /(?:会议|早会|纪要|决定|结论|行动项)/.test(value);
  const opportunityListRequested = (
    /(?:商机).{0,20}(?:看板|列表|总览|清单|漏斗|有哪些|多少)/.test(value)
    || /(?:看板|列表|总览|清单|漏斗).{0,20}(?:商机)/.test(value)
    || /(?:我的|当前|所有|全部|可见).{0,12}商机/.test(value)
    || /(?:商机).{0,30}(?:负责人|下一步|阶段|最近|跟进|提醒)/.test(value)
    || /(?:负责人|下一步|阶段|最近|跟进|提醒).{0,30}(?:商机)/.test(value)
  );
  const opportunityRequested = (
    /(?:最后联系|最近联系|多久没|停滞|该提醒|需要提醒)/.test(value)
    || /(?:最近跟进).{0,30}(?:商机|负责人|下一步|阶段)/.test(value)
    || /(?:商机).{0,30}(?:负责人|下一步|阶段|最近|跟进|提醒)/.test(value)
    || /(?:负责人|下一步|阶段|提醒).{0,30}(?:商机)/.test(value)
    || /(?:最近|跟进).{0,30}(?:商机).{0,30}(?:负责人|下一步|阶段|提醒)/.test(value)
  );
  const artifactRequested = /(?:下载|附件|文件|产物|报表|清单)/.test(value);

  if (exportRequested) {
    add('crm.companies.search', 'crm.companies.export');
  }
  if (companyRequested) {
    add('crm.companies.search');
  }
  if (customerDetailRequested) {
    add(
      'crm.companies.search',
      'crm.companies.profile',
      'crm.contacts.list',
      'crm.interactions.list',
    );
  }
  if (similarProjectRequested) {
    add('projects.find_similar');
  }
  if (knowledgeRequested) {
    add('knowledge.search');
  }
  if (meetingRequested) {
    add('meetings.decisions');
  }
  if (opportunityListRequested) {
    add('crm.opportunities.list');
  }
  if (opportunityRequested) {
    add('crm.opportunity_summary');
  }
  if (artifactRequested) {
    add('artifacts.get');
  }

  if (!selected.size) {
    // A recent DSH follow-up has no explicit noun. Keep the safe read-only
    // secretary surface, but never grant export unless this turn asks for it.
    add(...BUDDY_PILOT_TOOL_NAMES.filter((name) => (
      name !== 'crm.companies.export'
      && !DSH_INTAKE_TOOL_NAME_SET.has(name)
      && !DSH_PROJECT_ACTION_TOOL_NAME_SET.has(name)
    )));
  }
  return [...selected];
}

/**
 * Select the minimum tool surface for one DSH turn.
 *
 * Bare confirm/cancel defaults to the opportunity-intake tools for backward
 * compatibility. When the private conversation has a presented project-number
 * confirmation, the project-number tool is selected instead. If both a draft
 * and a number confirmation exist, both tools stay available so the model asks
 * the user to choose; the project-number executor still fails closed on
 * multiple pending number confirmations.
 */
export function selectDshToolNamesForTurn(rawText, context = {}) {
  const selected = new Set(selectDshToolNamesForText(rawText));
  const value = String(rawText || '').trim();
  const explicitAction = String(context?.confirmationAction || '')
    .trim()
    .toLowerCase();
  const confirmationIntent = ['confirm', 'cancel'].includes(explicitAction)
    ? explicitAction
    : dshConfirmationIntentForText(value);
  const drafts = Array.isArray(context?.activeDrafts) ? context.activeDrafts : [];
  const pendingProjectNumber = context?.pendingProjectNumber;
  const hasProjectNumberConfirmation = Boolean(
    pendingProjectNumber
    && typeof pendingProjectNumber === 'object'
    && Number(pendingProjectNumber.count) > 0,
  );
  const hasExplicitDraftTarget = Boolean(
    context?.confirmationTarget
    && typeof context.confirmationTarget === 'object'
    && context.confirmationTarget.draftId,
  );

  if (hasExplicitDraftTarget) {
    selected.delete('project.number.confirm');
    selected.delete('project.number.cancel');
    return [...selected];
  }

  if (!hasProjectNumberConfirmation || !['confirm', 'cancel'].includes(confirmationIntent)) {
    return [...selected];
  }

  if (!drafts.length) {
    for (const name of [...selected]) {
      if (name.startsWith('crm.intake.')) selected.delete(name);
    }
  }
  selected.add(
    confirmationIntent === 'confirm'
      ? 'project.number.confirm'
      : 'project.number.cancel',
  );
  return [...selected];
}

export function capabilityIdsForToolNames(toolNames) {
  const selected = new Set(
    Array.isArray(toolNames)
      ? toolNames.map((name) => String(name || '').trim()).filter(Boolean)
      : [],
  );
  return [...new Set(
    PILOT_TOOL_SPECS
      .filter((spec) => selected.has(spec.name))
      .map((spec) => spec.capabilityId),
  )];
}

async function authorizeToolRequest({
  ticket,
  binding,
  secret,
  now,
  actorResolver,
}) {
  if (!['tenantId', 'runId', 'scopeKey', 'leaseOwner', 'leaseEpoch']
    .every((key) => String(binding?.[key] || '').trim())) {
    return { ok: false, response: denied() };
  }
  const verified = verifyToolTicket(ticket, { secret, now });
  if (!verified.ok) return { ok: false, response: denied(verified.code) };
  if (bindingMismatch(verified.claims, binding)) return { ok: false, response: denied() };

  let actor;
  try {
    actor = await actorResolver(verified.claims.actorUserId);
  } catch {
    return { ok: false, response: denied() };
  }
  if (!actor || String(actor.userid || '') !== String(verified.claims.actorUserId)) {
    return { ok: false, response: denied() };
  }

  const requested = new Set(verified.claims.capabilityIds);
  const capabilities = listCapabilities().filter((capability) => (
    PILOT_CAPABILITY_IDS.has(capability.id)
    && requested.has(capability.id)
    && (
      capability.mode === 'READ'
      || SAFE_WRITE_CAPABILITY_IDS.has(capability.id)
    )
  ));
  return { ok: true, claims: verified.claims, actor, capabilities };
}

function inputSchema(spec) {
  return {
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(spec.arguments).map(([name, definition]) => [
        name,
        {
          type: ['integer', 'number', 'boolean', 'string'].includes(definition.type)
            ? definition.type
            : 'string',
          description: definition.description,
          ...(definition.min != null ? { minimum: definition.min } : {}),
          ...(definition.max != null ? { maximum: definition.max } : {}),
          ...(definition.minLength != null ? { minLength: definition.minLength } : {}),
          ...(definition.maxLength != null ? { maxLength: definition.maxLength } : {}),
        },
      ]),
    ),
    required: Object.entries(spec.arguments)
      .filter(([, definition]) => definition.required === true)
      .map(([name]) => name),
    additionalProperties: false,
  };
}

function publicTool(spec, capability) {
  const mode = String(spec.mode || capability.mode || 'READ').toUpperCase();
  return {
    name: spec.name,
    capabilityId: spec.capabilityId,
    description: spec.description || capability.description || capability.name,
    mode,
    read_only: spec.readOnly !== false,
    idempotent: spec.idempotent !== false,
    input_schema: inputSchema(spec),
  };
}

function pilotArguments(spec, value) {
  if (value == null) return { ok: false };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const keys = Object.keys(value);
  if (keys.some((key) => !Object.hasOwn(spec.arguments, key))) return { ok: false };
  const args = {};

  for (const [name, definition] of Object.entries(spec.arguments)) {
    const raw = value[name];
    const missing = raw === undefined || raw === null;
    if (definition.required && missing) return { ok: false };
    if (missing) continue;
    if (definition.type === 'integer') {
      if (
        !Number.isInteger(raw)
        || (definition.min != null && raw < definition.min)
        || (definition.max != null && raw > definition.max)
      ) return { ok: false };
      args[name] = raw;
      continue;
    }
    if (definition.type === 'number') {
      if (
        typeof raw !== 'number'
        || !Number.isFinite(raw)
        || (definition.min != null && raw < definition.min)
        || (definition.max != null && raw > definition.max)
      ) return { ok: false };
      args[name] = raw;
      continue;
    }
    if (definition.type === 'boolean') {
      if (typeof raw !== 'boolean') return { ok: false };
      args[name] = raw;
      continue;
    }
    if (typeof raw !== 'string') return { ok: false };
    const text = raw.trim();
    if (!text && !definition.required && definition.minLength == null) continue;
    if (
      !text
      || (definition.minLength != null && text.length < definition.minLength)
      || (definition.maxLength != null && text.length > definition.maxLength)
    ) return { ok: false };
    if (
      definition.type === 'date'
      && (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(text)))
    ) return { ok: false };
    args[name] = text;
  }

  return { ok: true, args };
}

export async function listBuddyPilotTools({
  ticket,
  binding,
  secret,
  now,
  actorResolver = resolveUser,
} = {}) {
  const authorized = await authorizeToolRequest({
    ticket,
    binding,
    secret,
    now,
    actorResolver,
  });
  if (!authorized.ok) return authorized.response;
  if (!localTenantMatches(authorized.claims, authorized.actor)) return denied();
  const capabilitiesById = new Map(
    authorized.capabilities.map((capability) => [capability.id, capability]),
  );
  return envelope('ok', {
    ok: true,
    runId: authorized.claims.runId,
    tools: PILOT_TOOL_SPECS
      .filter((spec) => capabilitiesById.has(spec.capabilityId))
      .filter((spec) => authorized.claims.toolNames.includes(spec.name))
      .map((spec) => publicTool(spec, capabilitiesById.get(spec.capabilityId))),
  });
}

function stringField(value, maxLength = 500) {
  return String(value ?? '').trim().slice(0, maxLength);
}

function safeCompany(value) {
  return {
    id: stringField(value?.id, 200),
    name: stringField(value?.name, 300),
  };
}

function personName(value) {
  if (typeof value === 'string') return stringField(value, 200);
  if (!value || typeof value !== 'object') return '';
  return stringField(
    `${value.firstName || ''}${value.lastName || ''}`,
    200,
  );
}

function safeContact(value) {
  return {
    id: stringField(value?.id, 200),
    name: personName(value?.name),
    jobTitle: stringField(value?.jobTitle, 200),
    companyId: stringField(value?.companyId, 200),
  };
}

function opportunityAmount(value) {
  const rawAmount = value?.amount;
  if (rawAmount === undefined || rawAmount === null || rawAmount === '') return null;
  const amountMicros = typeof rawAmount === 'object'
    ? rawAmount.amountMicros
    : rawAmount;
  if (amountMicros === undefined || amountMicros === null || amountMicros === '') return null;
  const micros = Number(amountMicros);
  if (!Number.isFinite(micros)) return null;
  return typeof rawAmount === 'object' ? micros / 1_000_000 : micros;
}

function safeOpportunity(value, { canReadAmount = false } = {}) {
  return {
    id: stringField(value?.id, 200),
    name: stringField(value?.name, 300),
    stage: stringField(value?.stage, 100),
    amount: canReadAmount ? opportunityAmount(value) : null,
    amountHidden: !canReadAmount,
    closeDate: stringField(value?.closeDate, 100),
    companyId: stringField(value?.companyId, 200),
  };
}

function safeInteraction(value) {
  return {
    id: stringField(value?.id, 200),
    name: stringField(value?.name, 300),
    interactionType: stringField(value?.interactionType, 100),
    occurredAt: stringField(value?.occurredAt, 100),
    summary: stringField(value?.summary, 4000),
    needStatus: stringField(value?.needStatus, 200),
    nextAction: stringField(value?.nextAction, 1000),
    nextContactAt: stringField(value?.nextContactAt, 100),
    companyId: stringField(value?.companyId, 200),
  };
}

function noMatch(objectType) {
  return envelope('no_match', {
    ok: false,
    code: 'TOOL_NO_MATCH',
    objectType,
    items: [],
    total: 0,
  });
}

function classifyCapabilityResult(result, spec, actor) {
  if (!result || result.ok === false) {
    const nestedCode = String(result?.code || result?.result?.code || '').toUpperCase();
    if (/FORBIDDEN|UNAUTHORIZED|NOT_ALLOWED/.test(nestedCode)) return denied();
    if (/NOT_FOUND|NO_MATCH/.test(nestedCode)) return noMatch(spec.objectType);
    if (result?.partial === true || nestedCode === 'PARTIAL_SUCCESS') {
      return envelope('partial', {
        ok: false,
        code: 'TOOL_PARTIAL',
        items: Array.isArray(result?.result?.items) ? result.result.items : [],
      });
    }
    return envelope('failed', {
      ok: false,
      code: 'TOOL_EXECUTION_FAILED',
      message: '工具执行失败，请稍后重试。',
    });
  }

  const payload = result.result && typeof result.result === 'object'
    ? result.result
    : result;

  if (spec.capabilityId === 'CAP-023') {
    if (!payload.account || typeof payload.account !== 'object') return noMatch(spec.objectType);
    let canReadAmount = false;
    try {
      canReadAmount = canReadField(actor, 'opportunity.amount') === true;
    } catch {
      canReadAmount = false;
    }
    const companies = Array.isArray(payload.companies) ? payload.companies.map(safeCompany) : [];
    const contacts = Array.isArray(payload.people) ? payload.people.map(safeContact) : [];
    const opportunities = Array.isArray(payload.opportunities)
      ? payload.opportunities.map((value) => safeOpportunity(value, { canReadAmount }))
      : [];
    const interactions = Array.isArray(payload.interactions)
      ? payload.interactions.map(safeInteraction)
      : [];
    return envelope('ok', {
      ok: true,
      objectType: spec.objectType,
      source: 'crm',
      profile: {
        account: {
          id: stringField(payload.account.id, 200),
          name: stringField(payload.account.name, 300),
          kind: stringField(payload.account.kind, 50),
          tags: Array.isArray(payload.account.tags)
            ? payload.account.tags.map((tag) => stringField(tag, 100)).filter(Boolean)
            : [],
        },
        companies,
        contacts,
        opportunities,
        interactions,
      },
    });
  }

  if (!Array.isArray(payload.items)) {
    return envelope('failed', {
      ok: false,
      code: 'TOOL_RESULT_INVALID',
      message: '工具返回格式异常，未把结果当作空列表。',
    });
  }
  const items = spec.capabilityId === 'CAP-106'
    ? payload.items.map(safeContact)
    : spec.capabilityId === 'CAP-029'
      ? payload.items.map(safeInteraction)
      : payload.items.map(safeCompany);
  const total = Number.isFinite(Number(payload.total)) ? Number(payload.total) : items.length;
  if (!items.length) return noMatch(spec.objectType);
  const ambiguous = spec.ambiguousWhenMultiple === true && items.length > 1;
  return envelope(ambiguous ? 'ambiguous' : 'ok', {
    ok: true,
    objectType: spec.objectType,
    source: 'crm',
    items,
    total,
    ...(ambiguous ? { code: 'TOOL_AMBIGUOUS' } : {}),
  });
}

export async function executeBuddyPilotTool({
  ticket,
  tool,
  arguments: rawArguments,
  binding,
  signal,
  secret,
  now,
  actorResolver = resolveUser,
  capabilityExecutor = executeCapability,
  artifactExecutor = executeDshCompanyExport,
  artifactReadExecutor = executeDshArtifactGet,
  executiveExecutor = executeExecutiveTool,
  projectExecutor = executeDshProjectTool,
  confirmationResolver = resolvePresentedConfirmation,
  confirmationTargetResolver = resolveUniquePresentedConfirmation,
  intakeExecutor = {
    prepare: prepareDshIntake,
    get: getDshIntake,
    patch: patchDshIntake,
    confirm: confirmDshIntake,
    cancel: cancelDshIntake,
  },
} = {}) {
  if (signal?.aborted) return cancelled();
  const authorized = await authorizeToolRequest({
    ticket,
    binding,
    secret,
    now,
    actorResolver,
  });
  if (!authorized.ok) return authorized.response;
  if (!localTenantMatches(authorized.claims, authorized.actor)) return denied();

  const name = String(tool || '').trim();
  const spec = PILOT_TOOL_BY_NAME.get(name)
    || PILOT_TOOL_SPECS.find((item) => item.capabilityId === name);
  if (!spec) return denied();
  if (!authorized.claims.toolNames.includes(spec.name)) return denied();
  const capability = authorized.capabilities.find((item) => (
    item.id === spec.capabilityId
  ));
  if (!capability) return denied();

  if (
    rawArguments
    && typeof rawArguments === 'object'
    && Object.keys(rawArguments).some((key) => RESERVED_ARGUMENTS.has(key))
  ) {
    return denied('TOOL_ARGUMENT_FORBIDDEN');
  }
  const parsed = pilotArguments(spec, rawArguments);
  if (!parsed.ok) {
    return envelope('failed', {
      ok: false,
      code: 'TOOL_ARGUMENT_INVALID',
      message: '查询条件无效。',
    });
  }
  const audience = audienceForScopeKey(authorized.claims.scopeKey);
  if (
    PRIVATE_ACL_TOOL_NAMES.has(spec.name)
    && !audienceAllowsAclData(audience)
  ) {
    return privateContextRequired(spec.objectType);
  }

  if (spec.projectTool === true) {
    const requiredIntent = String(spec.requiresConfirmationIntent || '');
    if (
      requiredIntent
      && String(authorized.claims.confirmationIntent || 'none') !== requiredIntent
    ) {
      return denied('USER_CONFIRMATION_REQUIRED');
    }
    return projectExecutor({
      name: spec.name,
      actor: authorized.actor,
      scopeKey: authorized.claims.scopeKey,
      runId: authorized.claims.runId,
      arguments: parsed.args,
      confirmationIntent: authorized.claims.confirmationIntent || 'none',
      capabilityExecutor,
      signal,
    });
  }

  if (spec.intakeTool === true) {
    const requiredIntent = String(spec.requiresConfirmationIntent || '');
    if (
      requiredIntent
      && String(authorized.claims.confirmationIntent || 'none') !== requiredIntent
    ) {
      return denied('USER_CONFIRMATION_REQUIRED');
    }
    const runScopedRequestKey = `${authorized.claims.runId}:${spec.name}`;
    const invoke = (operation, payload) => {
      const executor = intakeExecutor?.[operation];
      if (typeof executor !== 'function') {
        return envelope('failed', {
          ok: false,
          code: 'TOOL_EXECUTION_FAILED',
          message: '录入工具暂时不可用。',
        });
      }
      return executor(payload);
    };
    let result;
    if (spec.name === 'crm.intake.prepare') {
      result = await invoke('prepare', {
        actor: authorized.actor,
        tenantId: authorized.claims.tenantId,
        scopeKey: authorized.claims.scopeKey,
        requestKey: runScopedRequestKey,
        input: parsed.args,
      });
    } else if (spec.name === 'crm.intake.get') {
      result = await invoke('get', {
        actor: authorized.actor,
        tenantId: authorized.claims.tenantId,
        scopeKey: authorized.claims.scopeKey,
        draftId: parsed.args.draftId,
        ...(parsed.args.expectedRevision != null
          ? { expectedRevision: parsed.args.expectedRevision }
          : {}),
      });
    } else if (spec.name === 'crm.intake.patch') {
      const {
        draftId,
        expectedRevision,
        ...patch
      } = parsed.args;
      result = await invoke('patch', {
        actor: authorized.actor,
        tenantId: authorized.claims.tenantId,
        scopeKey: authorized.claims.scopeKey,
        requestKey: runScopedRequestKey,
        draftId,
        expectedRevision,
        patch,
      });
    } else if (spec.name === 'crm.intake.confirm') {
      let targetDraftId = authorized.claims.confirmationDraftId || null;
      let targetRevision = Number.isInteger(authorized.claims.confirmationRevision)
        ? authorized.claims.confirmationRevision
        : null;
      if (targetDraftId) {
        if (
          targetDraftId !== parsed.args.draftId
          || targetRevision !== parsed.args.expectedRevision
        ) {
          return denied('CONFIRMATION_TARGET_MISMATCH');
        }
      } else {
        const resolvedTarget = await confirmationTargetResolver({
          actor: authorized.actor,
          tenantId: authorized.claims.tenantId,
          scopeKey: authorized.claims.scopeKey,
          now,
        });
        if (!resolvedTarget?.ok) return resolvedTarget;
        targetDraftId = resolvedTarget.draftId;
        targetRevision = Number(resolvedTarget.expectedRevision);
      }
      const confirmation = await confirmationResolver({
        actor: authorized.actor,
        tenantId: authorized.claims.tenantId,
        scopeKey: authorized.claims.scopeKey,
        draftId: targetDraftId,
        expectedRevision: targetRevision,
      });
      const requestKey = confirmation.ok && confirmation.presentationId
        ? `confirm:${confirmation.presentationId}`
        : runScopedRequestKey;
      result = confirmation.ok
        ? await invoke('confirm', {
          actor: authorized.actor,
          tenantId: authorized.claims.tenantId,
          scopeKey: authorized.claims.scopeKey,
          runId: authorized.claims.runId,
          requestKey,
          draftId: targetDraftId,
          expectedRevision: targetRevision,
          confirmationIntent: authorized.claims.confirmationIntent,
          confirmationToken: confirmation.confirmationToken,
          presentationId: confirmation.presentationId,
          contentHash: confirmation.contentHash,
        })
        : confirmation;
    } else if (spec.name === 'crm.intake.cancel') {
      let targetDraftId = authorized.claims.confirmationDraftId || null;
      let targetRevision = Number.isInteger(authorized.claims.confirmationRevision)
        ? authorized.claims.confirmationRevision
        : null;
      if (targetDraftId) {
        if (
          targetDraftId !== parsed.args.draftId
          || targetRevision !== parsed.args.expectedRevision
        ) {
          return denied('CONFIRMATION_TARGET_MISMATCH');
        }
      } else {
        const resolvedTarget = await confirmationTargetResolver({
          actor: authorized.actor,
          tenantId: authorized.claims.tenantId,
          scopeKey: authorized.claims.scopeKey,
          now,
        });
        if (!resolvedTarget?.ok) return resolvedTarget;
        targetDraftId = resolvedTarget.draftId;
        targetRevision = Number(resolvedTarget.expectedRevision);
      }
      const requestKey = `cancel:${targetDraftId}:${targetRevision}`;
      result = await invoke('cancel', {
        actor: authorized.actor,
        tenantId: authorized.claims.tenantId,
        scopeKey: authorized.claims.scopeKey,
        requestKey,
        draftId: targetDraftId,
        expectedRevision: targetRevision,
        confirmationIntent: authorized.claims.confirmationIntent,
      });
    } else {
      return denied();
    }
    if (signal?.aborted) return cancelled();
    if (['crm.intake.prepare', 'crm.intake.get', 'crm.intake.patch'].includes(spec.name)) {
      stageResponseForRun(
        result,
        {
          actor: authorized.actor,
          actorUserId: String(authorized.actor?.userid || ''),
          scopeKey: authorized.claims.scopeKey,
          tenantId: authorized.claims.tenantId,
        },
        authorized.claims.runId,
        now,
      );
    }
    return result;
  }

  if (spec.executive === true) {
    return executiveExecutor({
      name: spec.name,
      actor: authorized.actor,
      arguments: parsed.args,
      audience,
      capabilityExecutor,
      signal,
    });
  }

  if (spec.artifact === true) {
    return artifactExecutor({
      claims: authorized.claims,
      actor: authorized.actor,
      arguments: parsed.args,
      capabilityExecutor,
      signal,
    });
  }

  if (spec.artifactRead === true) {
    return artifactReadExecutor({
      actor: authorized.actor,
      arguments: parsed.args,
      signal,
      downloadSecret: secret,
      now,
    });
  }

  let result;
  try {
    result = await capabilityExecutor(
      spec.capabilityId,
      authorized.actor,
      parsed.args,
      { signal },
    );
  } catch {
    return envelope('unknown', {
      ok: false,
      code: 'TOOL_RESULT_UNKNOWN',
      message: '工具结果未知，请先核对再重试。',
    });
  }
  if (signal?.aborted) return cancelled();
  return classifyCapabilityResult(result, spec, authorized.actor);
}

export const BUDDY_PILOT_CAPABILITY_IDS = Object.freeze([...PILOT_CAPABILITY_IDS]);
export const BUDDY_PILOT_TOOL_MANIFEST = Object.freeze(PILOT_TOOL_SPECS.map((spec) => ({
  name: spec.name,
  description: spec.description,
  mode: String(spec.mode || 'READ').toUpperCase(),
})));
