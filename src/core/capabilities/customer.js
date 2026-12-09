// 客户关系能力模块（CAP-022 ~ CAP-029、CAP-105 ~ CAP-107）。
// 原则：只编排现有服务，user 全程透传；失败抛出带 code 的错误，绝不返回假成功。
import * as CRM from '../crm/interactions.js';
import * as LegacyCustomers from '../collab/customers.js';
import * as Reminders from '../crm/reminders.js';

function makeError(code, message, extra = {}) {
  const err = new Error(message || code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function requireUser(user) {
  if (!user || typeof user !== 'object') {
    throw makeError('MISSING_USER', '缺少当前用户身份（user）');
  }
  return user;
}

function requireParam(params, key, code) {
  const value = params ? params[key] : undefined;
  if (value === undefined || value === null) {
    throw makeError(code, '缺少必填参数：' + key, { param: key });
  }
  if (typeof value === 'string' && !value.trim()) {
    throw makeError(code, '缺少必填参数：' + key, { param: key });
  }
  return value;
}

// 服务报错统一补 code，保证调用方拿到可判定的失败原因。
async function callService(fn, fallbackCode) {
  try {
    return await fn();
  } catch (err) {
    if (err && typeof err === 'object') {
      if (!err.code) err.code = fallbackCode;
      throw err;
    }
    throw makeError(fallbackCode, String(err));
  }
}

// 旧服务以 {ok:false,code,message} 表达失败，这里转成 throw，避免被当成成功结果。
function unwrapService(result, fallbackCode) {
  if (result && typeof result === 'object' && result.ok === false) {
    throw makeError(result.code || fallbackCode, result.message || result.code || fallbackCode);
  }
  return result;
}

function pageOf(items, params = {}) {
  if (!Array.isArray(items)) {
    throw makeError('INVALID_SERVICE_RESULT', '服务返回的列表格式异常，不能当作空结果');
  }
  const list = items;
  const total = list.length;
  const offset = params.offset === undefined || params.offset === null ? 0 : Number(params.offset);
  if (!Number.isInteger(offset) || offset < 0) {
    throw makeError('INVALID_OFFSET', 'offset 必须是非负整数');
  }
  let limit = null;
  if (params.limit !== undefined && params.limit !== null) {
    limit = Number(params.limit);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw makeError('INVALID_LIMIT', 'limit 必须是正整数');
    }
  }
  const end = limit === null ? undefined : offset + limit;
  return { items: list.slice(offset, end), total, offset, limit };
}

function dateOnly(value) {
  return String(value || '').slice(0, 10);
}

export const capabilities = [
  {
    id: 'CAP-022',
    name: 'crm.contacts.list',
    description: '按姓名关键词或公司筛选查询当前用户可见范围内的联系人列表。',
    intentExamples: ['找我维护的林主任', '查一下深能集团的联系人', '列出我负责的客户联系人'],
    params: {
      q: { type: 'string', required: false, description: '联系人姓名关键词' },
      companyId: { type: 'string', required: false, description: '公司ID，只查该公司联系人' },
      limit: { type: 'number', required: false, description: '返回条数上限' },
      offset: { type: 'number', required: false, description: '分页偏移' },
    },
    mode: 'READ',
    handler: async (user, params, context = {}) => {
      requireUser(user);
      const p = params || {};
      const items = await callService(
        () => CRM.listPeople(user, p.q || '', p.companyId || undefined, {
          signal: context.signal,
        }),
        'CRM_CONTACTS_LIST_FAILED',
      );
      const page = pageOf(items, p);
      return { ok: true, ...page };
    },
  },
  {
    id: 'CAP-023',
    name: 'crm.accounts.profile',
    description: '查询公司统一档案列表，或按账户/公司ID读取档案详情（含成员公司、联系人、商机与走访）。',
    intentExamples: ['看看深能集团有哪些联系人', '查一下这个客户账户的档案', '公司统一档案里有哪些客户'],
    params: {
      id: { type: 'string', required: false, description: '客户账户ID或公司ID；传入时返回详情' },
      q: { type: 'string', required: false, description: '档案名称或成员公司关键词' },
      limit: { type: 'number', required: false, description: '返回条数上限' },
      offset: { type: 'number', required: false, description: '分页偏移' },
    },
    mode: 'READ',
    handler: async (user, params, context = {}) => {
      requireUser(user);
      const p = params || {};
      if (p.id) {
        const account = await callService(
          () => CRM.getAccount(user, p.id, { signal: context.signal }),
          'CRM_ACCOUNT_GET_FAILED',
        );
        if (!account) throw makeError('ACCOUNT_NOT_FOUND', '未找到公司档案：' + p.id);
        return { ok: true, ...account };
      }
      const items = await callService(
        () => CRM.listAccounts(user, p.q || '', { signal: context.signal }),
        'CRM_ACCOUNTS_LIST_FAILED',
      );
      const page = pageOf(items, p);
      return { ok: true, ...page };
    },
  },
  {
    id: 'CAP-024',
    name: 'crm.companies.search',
    description: '按名称关键词检索当前用户有权访问的公司，返回候选公司列表用于消歧选择。',
    intentExamples: ['找一下湘桥那家环保公司', '搜一下深能', '公司候选有哪些'],
    params: {
      q: { type: 'string', required: false, description: '公司名称或简称关键词，空则返回可见候选' },
      limit: { type: 'number', required: false, description: '返回条数上限' },
      offset: { type: 'number', required: false, description: '分页偏移' },
    },
    mode: 'READ',
    handler: async (user, params, context = {}) => {
      requireUser(user);
      const p = params || {};
      const items = await callService(
        () => CRM.searchCompanies(user, p.q || '', { signal: context.signal }),
        'CRM_COMPANIES_SEARCH_FAILED',
      );
      const page = pageOf(items, p);
      return { ok: true, ...page };
    },
  },
  {
    id: 'CAP-025',
    name: 'crm.companies.create',
    description: '新建客户公司档案；服务端负责同名查重、创建权限与可见范围授权。',
    intentExamples: ['建个客户，XX有限公司', '新增一家公司叫汕头环保集团', '帮我建一个客户档案：深能集团'],
    params: {
      name: { type: 'string', required: true, description: '公司全称' },
      relationTag: { type: 'string', required: false, description: '关系标签（可选）' },
      approverUserid: { type: 'string', required: false, description: '无创建权限时选择的审核人 userid/姓名' },
    },
    mode: 'WRITE',
    handler: async (user, params) => {
      requireUser(user);
      const p = params || {};
      const name = String(requireParam(p, 'name', 'MISSING_NAME')).trim();
      try {
        const result = await callService(
          () => CRM.createCompany(user, name, { relationTag: p.relationTag }),
          'CRM_COMPANY_CREATE_FAILED',
        );
        return { ok: true, ...result };
      } catch (error) {
        if (error?.code !== 'FORBIDDEN') throw error;
        const { createApprovalRequest } = await import('../collab/createApproval.js');
        return createApprovalRequest(user, {
          kind: 'customer',
          payload: { name, relationTag: p.relationTag || '' },
          approverUserid: p.approverUserid || p.approver || '',
          channelType: 'bot',
        });
      }
    },
  },
  {
    id: 'CAP-026',
    name: 'crm.contacts.get',
    description: '按联系人ID读取联系人详情及其真实参与过的沟通记录。',
    intentExamples: ['林主任上次聊了什么', '看看这个联系人的详情', '张经理的沟通记录'],
    params: {
      id: { type: 'string', required: true, description: '联系人ID' },
    },
    mode: 'READ',
    handler: async (user, params) => {
      requireUser(user);
      const p = params || {};
      const id = requireParam(p, 'id', 'MISSING_PERSON_ID');
      const result = await callService(
        () => CRM.getPerson(user, id),
        'CRM_PERSON_GET_FAILED',
      );
      if (!result) throw makeError('PERSON_NOT_FOUND', '未找到联系人：' + id);
      return { ok: true, ...result };
    },
  },
  {
    id: 'CAP-027',
    name: 'crm.contacts.create',
    description: '为指定公司新增联系人；称呼可直接录入，同名联系人不自动合并。',
    intentExamples: ['给这家公司加个联系人林主任', '新增联系人张经理，职务采购', '在深能集团下面建个联系人'],
    params: {
      name: { type: 'string', required: true, description: '联系人称呼/姓名' },
      companyId: { type: 'string', required: true, description: '所属公司ID' },
      jobTitle: { type: 'string', required: false, description: '职务' },
      approverUserid: { type: 'string', required: false, description: '无创建权限时选择的审核人 userid/姓名' },
    },
    mode: 'WRITE',
    handler: async (user, params) => {
      requireUser(user);
      const p = params || {};
      const name = String(requireParam(p, 'name', 'MISSING_NAME')).trim();
      const companyId = requireParam(p, 'companyId', 'MISSING_COMPANY');
      let result;
      try {
        result = await callService(
          () => CRM.createPerson(user, {
            name,
            companyId,
            jobTitle: p.jobTitle || '',
          }),
          'CRM_PERSON_CREATE_FAILED',
        );
      } catch (error) {
        if (error?.code !== 'FORBIDDEN') throw error;
        const { createApprovalRequest } = await import('../collab/createApproval.js');
        return createApprovalRequest(user, {
          kind: 'contact',
          payload: { name, companyId, jobTitle: p.jobTitle || '' },
          approverUserid: p.approverUserid || p.approver || '',
          channelType: 'bot',
        });
      }
      // v2 客户工作台读取本地 cust_contacts；Bot 通过 CAP-027 写入 Twenty 后
      // 同步补一条本地投影，保证老板在手机/网页客户详情里能立即看到联系人。
      let localContactId = null;
      try {
        const CW = await import('../collab/customerWorkspace.js');
        const listed = CW.listCustomerWorkspace(user, { pageSize: 200 });
        const customer = (listed?.items || []).find((item) => (
          Array.isArray(item.companyIds) && item.companyIds.includes(companyId)
        ));
        if (customer) {
          const detail = CW.getCustomerWorkspace(user, customer.id);
          const entity = (detail?.entities || []).find((item) => item.companyId === companyId)
            || (detail?.entities || [])[0];
          if (entity) {
            const local = CW.createWorkspaceContact(user, {
              customerId: customer.id,
              entityId: entity.id,
              name,
              title: p.jobTitle || '',
              requestId: 'bot:contact:' + String(result?.id || result?.result?.id || name),
            });
            if (local?.ok) localContactId = local.contactId || null;
          }
        }
      } catch {
        // 远端写入已成功；本地投影失败不能让整次确认变成失败。
      }
      return { ok: true, ...result, localContactId };
    },
  },
  {
    id: 'CAP-028',
    name: 'crm.interactions.create',
    description: '登记公司拜访或联系人沟通；联系人可空，摘要与发生时间按真实值记录，不强制关联商机。',
    intentExamples: ['今天去移动介绍业务，先记一下', '给深能集团登记一条拜访', '记录一下和林主任的电话沟通'],
    params: {
      companyId: { type: 'string', required: true, description: '公司ID' },
      summary: { type: 'string', required: true, description: '沟通/拜访摘要' },
      interactionType: { type: 'string', required: false, description: '类型，默认“拜访”' },
      occurredAt: { type: 'string', required: false, description: '发生时间（ISO/日期字符串），默认当前时间' },
      needStatus: { type: 'string', required: false, description: '需求状态' },
      nextAction: { type: 'string', required: false, description: '下一步动作' },
      nextContactAt: { type: 'string', required: false, description: '下次联系时间' },
      handlerUserId: { type: 'string', required: false, description: '经办人用户ID' },
      externalKey: { type: 'string', required: false, description: '幂等键' },
      requestId: { type: 'string', required: false, description: '请求ID（作为幂等键后备）' },
      participants: { type: 'array', required: false, description: '参与人快照数组' },
    },
    mode: 'WRITE',
    handler: async (user, params) => {
      requireUser(user);
      const p = params || {};
      const companyId = requireParam(p, 'companyId', 'MISSING_COMPANY_ID');
      const summary = String(requireParam(p, 'summary', 'MISSING_SUMMARY')).trim();
      if (p.occurredAt !== undefined && p.occurredAt !== null && Number.isNaN(Date.parse(String(p.occurredAt)))) {
        throw makeError('INVALID_OCCURRED_AT', 'occurredAt 不是合法时间');
      }
      const result = await callService(
        () => CRM.createInteraction(user, {
          companyId,
          interactionType: p.interactionType || '拜访',
          occurredAt: p.occurredAt || undefined,
          summary,
          needStatus: p.needStatus || '',
          nextAction: p.nextAction || undefined,
          nextContactAt: p.nextContactAt || undefined,
          handlerUserId: p.handlerUserId || undefined,
          sourceType: 'bot',
          externalKey: p.externalKey || p.requestId || undefined,
          participants: Array.isArray(p.participants) ? p.participants : [],
        }),
        'CRM_INTERACTION_CREATE_FAILED',
      );
      return { ok: true, ...result };
    },
  },
  {
    id: 'CAP-029',
    name: 'crm.interactions.list',
    description: '查询走访/沟通记录列表，支持公司、日期与分页筛选；传ID时返回记录详情。',
    intentExamples: ['找昨天那条拜访', '看看深能集团的走访记录', '打开这条沟通记录'],
    params: {
      id: { type: 'string', required: false, description: '记录ID；传入时返回详情' },
      companyId: { type: 'string', required: false, description: '公司ID' },
      dateFrom: { type: 'string', required: false, description: '起始日期（YYYY-MM-DD）' },
      dateTo: { type: 'string', required: false, description: '结束日期（YYYY-MM-DD）' },
      limit: { type: 'number', required: false, description: '返回条数上限' },
      offset: { type: 'number', required: false, description: '分页偏移' },
    },
    mode: 'READ',
    handler: async (user, params, context = {}) => {
      requireUser(user);
      const p = params || {};
      if (p.id) {
        const item = await callService(
          () => CRM.getInteraction(user, p.id, { signal: context.signal }),
          'CRM_INTERACTION_GET_FAILED',
        );
        if (!item) throw makeError('INTERACTION_NOT_FOUND', '未找到走访记录：' + p.id);
        return { ok: true, item };
      }
      if (p.dateFrom && Number.isNaN(Date.parse(String(p.dateFrom)))) {
        throw makeError('INVALID_DATE_FROM', 'dateFrom 不是合法日期');
      }
      if (p.dateTo && Number.isNaN(Date.parse(String(p.dateTo)))) {
        throw makeError('INVALID_DATE_TO', 'dateTo 不是合法日期');
      }
      let items = await callService(
        () => CRM.listInteractions(user, p.companyId || undefined, {
          signal: context.signal,
        }),
        'CRM_INTERACTIONS_LIST_FAILED',
      );
      const from = p.dateFrom ? dateOnly(p.dateFrom) : '';
      const to = p.dateTo ? dateOnly(p.dateTo) : '';
      if (from || to) {
        items = items.filter((x) => {
          const d = dateOnly(x && x.occurredAt);
          if (!d) return false;
          if (from && d < from) return false;
          if (to && d > to) return false;
          return true;
        });
      }
      const page = pageOf(items, p);
      return { ok: true, ...page };
    },
  },
  {
    id: 'CAP-105',
    name: 'crm.customers.legacy',
    description: '查询旧客户档案与抬头历史（cust_customers/cust_entities 旧模型），兼容旧记录并保留历史，不隐藏。',
    intentExamples: ['找旧客户抬头下的拜访', '查一下老客户档案', '看看这个客户的抬头历史'],
    params: {
      id: { type: 'string', required: false, description: '旧客户ID；传入时返回客户、抬头、联系人与拜访汇总' },
      limit: { type: 'number', required: false, description: '列表返回条数，默认20' },
      offset: { type: 'number', required: false, description: '分页偏移' },
    },
    mode: 'READ',
    handler: async (user, params) => {
      requireUser(user);
      const p = params || {};
      if (p.id) {
        const result = await callService(
          () => LegacyCustomers.getCustomer(user, p.id),
          'CRM_LEGACY_CUSTOMER_GET_FAILED',
        );
        unwrapService(result, 'CRM_LEGACY_CUSTOMER_GET_FAILED');
        return { ok: true, ...result };
      }
      const result = await callService(
        () => LegacyCustomers.listCustomers(user, {
          limit: p.limit === undefined ? 20 : p.limit,
          offset: p.offset === undefined ? 0 : p.offset,
        }),
        'CRM_LEGACY_CUSTOMERS_LIST_FAILED',
      );
      unwrapService(result, 'CRM_LEGACY_CUSTOMERS_LIST_FAILED');
      return { ok: true, ...result };
    },
  },
  {
    id: 'CAP-106',
    name: 'crm.companies.contacts',
    description: '加载指定公司的联系人列表；按实际公司ID查询，集团账户需先解析到成员公司。',
    intentExamples: ['这家公司我们认识谁', '加载深能集团的联系人', '看看这个单位有哪些联系人'],
    params: {
      companyId: { type: 'string', required: true, description: '公司ID（实际单位，不是集团账户ID）' },
      limit: { type: 'number', required: false, description: '返回条数上限' },
      offset: { type: 'number', required: false, description: '分页偏移' },
    },
    mode: 'READ',
    handler: async (user, params, context = {}) => {
      requireUser(user);
      const p = params || {};
      const companyId = requireParam(p, 'companyId', 'MISSING_COMPANY_ID');
      const items = await callService(
        () => CRM.listPeople(user, '', companyId, { signal: context.signal }),
        'CRM_COMPANY_CONTACTS_LIST_FAILED',
      );
      const page = pageOf(items, p);
      return { ok: true, ...page };
    },
  },
  {
    id: 'CAP-107',
    name: 'crm.reminders.due',
    description: '查询当前用户到期且未处理的联系提醒；管理员可见全部，其他用户仅见本人提醒。',
    intentExamples: ['今天该联系谁', '看看有哪些到期联系提醒', '我这周要跟进哪些客户'],
    params: {
      asOf: { type: 'string', required: false, description: '截止时间，默认当前时间' },
    },
    mode: 'READ',
    handler: async (user, params) => {
      requireUser(user);
      const p = params || {};
      let asOf = new Date();
      if (p.asOf !== undefined && p.asOf !== null && p.asOf !== '') {
        asOf = new Date(p.asOf);
        if (Number.isNaN(asOf.getTime())) throw makeError('INVALID_AS_OF', 'asOf 不是合法时间');
      }
      const rows = await callService(
        () => Reminders.listDue(asOf.toISOString()),
        'CRM_REMINDERS_DUE_FAILED',
      );
      if (!Array.isArray(rows)) {
        throw makeError('CRM_REMINDERS_DUE_FAILED', '提醒服务返回格式异常');
      }
      const isAdmin = user.roleCode === 'admin' || Number(user.level) >= 100;
      const visible = isAdmin
        ? rows
        : rows.filter((r) => r && r.owner_userid && r.owner_userid === user.userid);
      const items = visible.map((r) => ({
        id: r.id,
        interactionId: r.interaction_id,
        ownerUserid: r.owner_userid || '',
        title: r.title || '',
        dueAt: r.due_at,
        status: r.status,
      }));
      return { ok: true, items, total: items.length, asOf: asOf.toISOString() };
    },
  },
];
