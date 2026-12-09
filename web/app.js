/* 个人工作台 · Vue 3（无构建，全局构建）真实数据 + 真实办理（任务接单/进展/提交/验收/延期） */
const { createApp } = Vue;
let webAssistantAbortController = null;
let appRequestEpoch = 0;
let appRequestAbortController = typeof AbortController === 'function' ? new AbortController() : null;

function composeAbortSignal(signal) {
  const globalSignal = appRequestAbortController?.signal;
  if (!signal) return globalSignal;
  if (!globalSignal) return signal;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([globalSignal, signal]);
  }
  return signal;
}
// F05：助手结构化渲染纯函数（web/assistantRender.js 以全局 window.AssistantRender 暴露）
function buildAssistantViewVM(input) {
  const R = (typeof window !== 'undefined' && window.AssistantRender) ? window.AssistantRender : null;
  if (R && typeof R.buildAssistantView === 'function') return R.buildAssistantView(input);
  // 极简兜底（真实前端会加载 assistantRender.js；此处避免未加载时报错）
  if (input == null) return null;
  if (typeof input === 'string') return { isText: true, kind: 'text', status: 'ok', title: input.split('\n')[0] || '回复', summary: '', fields: [], list: null, actions: [], links: [], detail: null };
  if (typeof input === 'object') return { isText: false, kind: input.kind || 'text', status: input.status || 'ok', title: input.title || '（无标题）', summary: input.summary || '', fields: Array.isArray(input.fields) ? input.fields : [], list: null, actions: Array.isArray(input.actions) ? input.actions : [], links: Array.isArray(input.links) ? input.links : [], detail: null };
  return null;
}
// 长任务由 DSH 后台执行。首轮返回 processing 后，页面按运行 ID 轮询到终态。
function resolveAssistantRunVM(reply, signal, fetchJSON, onRun, conversationId) {
  const R = (typeof window !== 'undefined' && window.AssistantRun) ? window.AssistantRun : null;
  if (!R || typeof R.resolveAssistantRun !== 'function') return Promise.resolve(reply);
  return R.resolveAssistantRun(reply, {
    fetchJSON,
    signal,
    onRun,
    conversationId,
    pollMs: 1000,
    timeoutMs: 180000,
  });
}
function cancelAssistantRunVM(runId, signal, fetchJSON, conversationId) {
  const R = (typeof window !== 'undefined' && window.AssistantRun) ? window.AssistantRun : null;
  if (!R || typeof R.cancelAssistantRun !== 'function') {
    return Promise.reject(new Error('停止运行组件尚未加载'));
  }
  return R.cancelAssistantRun(runId, { fetchJSON, signal, conversationId });
}
function findLatestAssistantRunVM(conversationId, signal, fetchJSON) {
  const R = (typeof window !== 'undefined' && window.AssistantRun) ? window.AssistantRun : null;
  if (!R || typeof R.findLatestAssistantRun !== 'function') {
    return Promise.resolve(null);
  }
  return R.findLatestAssistantRun(conversationId, { fetchJSON, signal });
}
function replyFromAssistantRunVM(run) {
  const R = (typeof window !== 'undefined' && window.AssistantRun) ? window.AssistantRun : null;
  if (!R || typeof R.replyFromRun !== 'function') {
    throw new Error('运行结果组件尚未加载');
  }
  return R.replyFromRun({}, run);
}
// 临时诊断：把运行时错误写到 title，便于排查白屏
window.addEventListener('error', (e) => { document.title = 'ERR:' + (e.message || '') + '@' + (e.lineno || ''); });

const ADMIN_NAV = ['工作总览', '早会待办', '客户看板', '客户档案', '商机跟进', '商业漏斗', '丢单复盘', '销售分析', '项目全景', '新建立项', '待我决策', '延期审批', '方案审核', '财务台账', '人事/资产', '规则发布', '知识库', '通知运维', '组织架构'];
const CRM_RELEASE_NAV = new Set([
  '工作总览', '确认中心', '线索管理', '客户档案', '商机跟进',
  '合同管理', '项目全景', '我的任务', '项目编号',
]);
// 商机阶段（用于看板列头/拖拽/详情下拉），顺序即业务推进顺序
const OPP_STAGES = [
  { code: 'LEAD', name: '线索' }, { code: 'CONTACTED', name: '初步对接' },
  { code: 'QUALIFIED', name: '需求确认' }, { code: 'PROPOSAL', name: '方案阶段' },
  { code: 'NEGOTIATION', name: '商务谈判' }, { code: 'SIGNED', name: '合同签订' },
  { code: 'CLOSED', name: '项目关闭' }, { code: 'LOST', name: '丢失' },
];
const STAGE_CN = Object.fromEntries(OPP_STAGES.map((s) => [s.code, s.name]));
const STAGE_CODE = Object.fromEntries(OPP_STAGES.map((s) => [s.name, s.code]));
// 丢单原因枚举（后端 reason 值 → 中文）
const LOST_REASONS = [
  { code: 'PRICE', name: '价格没谈拢' }, { code: 'COMPETITOR', name: '被别人抢了' },
  { code: 'BUDGET', name: '预算不够' }, { code: 'DEMAND_GONE', name: '需求没了' },
  { code: 'SHELVED', name: '搁置观望' }, { code: 'NO_CONTACT', name: '联系不上' },
  { code: 'OTHER', name: '其他原因' },
];

// ===== §六 商机字段分区（字段 key → 分组；无匹配则归业务信息）=====
const OPP_FIELD_GROUP_CN = { basic: '业务信息', people: '人员', tech: '技术', commerce: '商务财务', change: '变更记录' };
// 已知字段归组（后端新增 key 兜底归 basic）。同时按前后缀/前缀做启发式。
const OPP_FIELD_GROUP_BY_KEY = {
  name: 'basic', company: 'basic', customer: 'basic', stage: 'basic', stageName: 'basic',
  category: 'basic', categoryCode: 'basic', source: 'basic', industry: 'basic', workshop: 'basic',
  businessType: 'basic', requirement: 'basic', nextStep: 'basic', nextAction: 'basic',
  nextFollowAt: 'basic', deliveryDate: 'basic', risk: 'basic', riskLevel: 'basic',
  maintenanceOwner: 'people', maintenanceOwnerUserid: 'people', decisionOwner: 'people',
  decisionOwnerUserid: 'people', collaborators: 'people', owner: 'people', ownerUserid: 'people',
  technical: 'tech', bom: 'tech', scheme: 'tech', solution: 'tech', camera: 'tech', techNote: 'tech',
  amount: 'commerce', amountFen: 'commerce', amountYuan: 'commerce', quote: 'commerce',
  quoteStatus: 'commerce', contract: 'commerce', taxMode: 'commerce', payment: 'commerce',
  record: 'change', changeLog: 'change',
};


const ROLE_CONFIG = {
  admin:    { name: '企业负责人', nav: ['工作总览', '确认中心', '线索管理', '客户档案', '商机跟进', '合同管理', ...ADMIN_NAV.slice(1)], tone: '经营与协作总览', sub: '全局视角：线索、客户、商机、合同、待决策与交付健康。', focus: ['decisions', 'projects', 'handoffs'] },
  partner:  { name: '高级合伙人', nav: ['工作总览', '确认中心', '线索管理', '早会待办', '客户档案', '商机跟进', '合同管理', '商机管理', '商业漏斗', '丢单复盘', '销售分析', '项目全景', '待我决策', '知识库'], tone: '商机与业务推进', sub: '关注线索、商机、合同、在谈项目与客户跟进（授权范围内）。', focus: ['opps', 'projects'] },
  sales:    { name: '业务专员', nav: ['工作总览', '确认中心', '线索管理', '早会待办', '客户档案', '商机跟进', '新建立项', '商机管理', '商业漏斗', '丢单复盘', '销售分析', '项目全景', '知识库'], tone: '需求收集与业务跟进', sub: '从线索到客户、商机与项目，按流程推进，确认后办理。', focus: ['intake', 'opps', 'projects'] },
  solution: { name: '方案工程师', nav: ['工作总览', '确认中心', '早会待办', '我的任务', '方案审核', '项目全景', '知识库'], tone: '方案编制与提交', sub: '接需求→编方案/BOM→提交商务审核；看技术资料。', focus: ['tasks', 'proposal', 'knowledge'] },
  rd:       { name: '研发工程师', nav: ['工作总览', '确认中心', '我的任务', '项目全景', '知识库'], tone: '研发任务与交付', sub: '只处理本人技术任务：接单、报进展、提证据、申请延期（不看商务金额）。', focus: ['tasks'] },
  commerce: { name: '商务专员', nav: ['工作总览', '确认中心', '方案审核', '财务台账', '项目全景', '商机管理'], tone: '方案审核与商务', sub: '审核方案版本、通过/退回、跟进报价与合同。', focus: ['proposal', 'finance'] },
  finance:  { name: '财务经理', nav: ['工作总览', '确认中心', '合同管理', '财务台账', '项目全景', '人事/资产', '知识库'], tone: '合同与财务协作', sub: '合同、多期应收、到账核销、人事与资产（不看技术全文）。', focus: ['finance', 'hr'] },
  manager:  { name: '销售经理', nav: ['工作总览', '确认中心', '线索管理', '早会待办', '客户档案', '商机跟进', '商机管理', '商业漏斗', '丢单复盘', '销售分析', '项目全景', '知识库'], tone: '团队业绩与商机管理', sub: '关注团队线索、商机、丢单复盘与销售预测（授权范围内）。', focus: ['opps', 'projects'] },
};

createApp({
  data() {
    return {
      userid: '', accountOptions: [],
      view: '工作总览',
      me: null,
      loggedIn: false, accounts: null, loginId: '', loginEmail: '', loginPassword: '',
      emailLoggingIn: false, loginShowPassword: false, loginErr: '', oauthConfigured: false,
      logoutPending: false,
      wb: { kpis: { openProjects: 0, myTasks: 0, overdue: 0, decisions: 0 }, decisions: [], projects: [], tasks: [], dataTime: null },
      projects: [], tasks: [], decisions: [], opps: [], org: [],
      taskwork: [], extensions: [],
      loading: true, error: null, scopeNotice: '', toast: null,
      detail: null,
      // 工作总览：顶部搜索（前端过滤重点项目）+ 任务页/首页待处理的打开态
      homeSearch: '',
      taskListOpen: { loading: false, error: null, forbidden: false, loaded: false, items: [] },
      form: { taskId: null, note: '', evidence: '', newDue: '', reason: '' },
      intake: { customer: '', businessType: '工业视觉', workshop: '', requirement: '', source: '', deliveryDate: '', bw: '', bt: '', bc: '', bf: '' },
      prop: { projectId: '', technical: '', estimate: '', bom: '', projectSel: '' },
      propHist: { versions: [], latest: null },
      contracts: [], finSel: '', finRecv: [], finRcpt: [], finSum: null,
      fin: { contractNo: '', customer: '', amountYuan: '', taxMode: '', rcSeq: '', rcAmount: '', rcDue: '', rcptAmount: '', rcptEvidence: '', allocRcpt: '', allocRecv: '', allocAmount: '' },
      leadDesk: {
        q: '',
        filter: 'active',
        selectedId: '',
      },
      contractDesk: {
        loading: false, error: null, forbidden: false, loaded: false,
        items: [],
        q: '', status: '', selectedId: '', detailLoading: false, detailError: '',
        requestSeq: 0, summary: null,
        receivables: [], receipts: [], invoices: [], allocations: [],
      },
      customerDeskTab: 'activity',
      kb: { q: '', hits: [], docs: [], title: '', version: 'V1', category: 'tech', text: '', roles: '' },
      hr: { profiles: [], assets: [], assetNo: '', name: '', category: '', valueYuan: '', holder: '' },
      rules: { releases: [], text: '', reason: '' },
      notifyOps: { loading: false, error: null, rows: [], requeueMsg: '' },
      // ---- 客户档案 / 拜访登记 ----
      newOpportunity: { open: false, name: '', customer: '', customerId: '', companyCands: [], companySearching: false, businessType: '工业视觉', requirement: '', saving: false, error: '' },
      projectNumbers: { name: '', businessType: 'AI', q: '', types: [], items: [], loading: false, saving: false, canGenerate: false, error: '', result: null, preview: null, confirmationToken: '', requestId: '' },
      cust: { items: [], total: 0, loading: false, error: null, forbidden: false, loaded: false, offset: 0, limit: 50 },
      custSel: { id: null, detail: null, loading: false, error: null, forbidden: false },
      contactSel: { id: null, contact: null, visits: [], total: 0, loading: false, error: null },
      visitForm: { open: false, requestId: '', entityId: '', contactIds: [], projectId: '', opportunityId: '', visitedAt: '', summary: '', nextAction: '', companyId: '', companyQuery: '', companyCands: [], companySearching: false, needStatus: '暂无具体需求', pname: '', ptitle: '', personId: '' },
      crmRel: { loaded: false, loading: false, items: [], error: null, companyNameById: {} },
      crmDetail: { open: false, loading: false, item: null, error: null },
      crmUnits: { loaded: false, loading: false, items: [], error: null, q: '' },
      crmFocus: { companyId: '', name: '' },
      crmContacts: { open: false, loading: false, companyId: '', companyName: '', items: [], error: '', form: { name: '', jobTitle: '' }, saving: false },
      crmPerson: { open: false, loading: false, item: null, interactions: [], error: '' },
      visitSaving: false, visitErr: '',
      // ---- 商机跟进看板 / 商机详情 ----
      oppBoard: { loading: false, error: null, forbidden: false, loaded: false, mode: 'board' },
      oppDetail: { open: false, loading: false, error: null, forbidden: false, id: null, data: null, toStage: '', saving: false, followupText: '', followupSaving: false, requestId: '', rowFilter: '' },
      // ---- 早会待办（V2 §5 / PDF 画面 08）----
      meetings: {
        loading: false, error: null, forbidden: false, loaded: false,
        list: [], total: 0, selId: null,
        detailLoading: false, detailError: null, detailForbidden: false,
        detail: null, entryItems: [],
        // 派单表单：按行动项 id 存 {ownerName,dueDate,saving}
        assign: {},
        // 新增早会纪要
        formOpen: false, formErr: '', formSaving: false,
        form: { bizDate: '', rawText: '', itemsText: '' },
      },
      myActions: { loading: false, error: null, forbidden: false, loaded: false, items: [] },
      // ---- 商业漏斗 ----
      funnel: {
        loading: false, error: null, forbidden: false, loaded: false, metric: 'count',
        snapshot: null, snapshotErr: null, snapshotForbidden: false,
        cohort: null, cohortErr: null, cohortForbidden: false, cohortLoading: false,
        createdFrom: '', createdTo: '', observeDate: '', selStage: '',
      },
      // ---- 客户看板（销售看板：按阶段分列 + 拖拽改阶段）----
      kanban: {
        loading: false, error: null, forbidden: false, loaded: false,
        items: [], mobileStage: 'ALL', dragId: null, dragFrom: '', dragOver: '',
        detail: { open: false, loading: false, error: null, forbidden: false, id: null, opportunity: null, history: [], requestId: '', saving: false, lostReason: '', lostNote: '', reviving: false },
      },
      // ---- 丢单复盘 ----
      lostReview: {
        loading: false, error: null, forbidden: false, loaded: false, data: null,
        rejectingId: '', reviveId: '', patchReason: {}, // 每项待补原因 { [opportunityId]: reasonCode }
      },
      // ---- 销售分析 ----
      salesAnalytics: {
        loading: false, error: null, forbidden: false, loaded: false,
        deal: { loading: false, error: null, forbidden: false, data: null, from: '', to: '' },
        silent: { loading: false, error: null, forbidden: false, data: null, thresholdDays: 14 },
        forecast: { loading: false, error: null, forbidden: false, data: null },
      },
      // ===== §9 确认中心（变更草稿：待我确认/我发起/已执行）=====
      changeCenter: {
        loading: false, error: null, forbidden: false, loaded: false,
        list: { toConfirm: [], mine: [], executed: [] },
        // 详情弹层
        detail: {
          open: false, loading: false, error: null, forbidden: false, stale: false,
          id: null, draft: null, saving: false, confirming: false,
          // 每字段可编辑新值 { [field]: newValue }
          edits: {}, requestId: '', rejectReason: '',
          confirmResult: null, // { status, execution, partial } 真实执行结果
        },
      },
      // ===== §10 助手今日工作 =====
      assistant: {
        loading: false, error: null, forbidden: false, disabled: false, loaded: false,
        today: null, // { tasks, pendingChanges, date }
        turnText: '', turnReply: '', turnReplyView: null, turnSending: false, turnErr: '',
      },
      webAssistant: {
        open: false,
        conversationId: '',
        conversationActorUid: '',
        authEpoch: 0,
        restoring: false,
        recoveredRunId: '',
        polling: false,
        messages: [],
        text: '',
        sending: false,
        error: '',
        retry: null,
        lastIntentText: '',
        activeRun: {
          id: '',
          status: '',
          cancelling: false,
        },
      },
      lastBusinessRefreshAt: 0,
      // ===== §13 商机转项目 =====
      oppConvert: {
        open: false, loading: false, error: null,
        projectId: null, projectNumber: null, replayed: false, converting: false,
        msg: '',
      },
      // ===== §9/§10 第四步：商机七位编号 + 人员草稿 =====
      // 商机 profile（编号/类别/负责人/成员），四态包装；与 oppDetail 同源 id
      oppProfile: { loading: false, error: null, forbidden: false, loaded: false, data: null },
      // 人员调整（草稿确认）：主维护/决策/协作人
      oppPeople: {
        open: false, saving: false, err: '', draftId: null, done: false,
        form: { maintenanceOwnerUserid: '', maintenanceOwnerName: '', decisionOwnerUserid: '', decisionOwnerName: '', collaboratorUserids: '', collaboratorNames: '' },
      },
      // 商机接入草稿（待确认卡）：来自确认中心 toConfirm 中 targetType='opportunity_intake'
      intakeDrafts: [],
      // ===== C01 新增商机 · 手机轻表单（草稿补全页 #draft=<id>）=====
      draftPage: {
        open: false, loading: false, error: null, forbidden: false, stale: false, notFound: false,
        id: null,
        step: 1,                  // 1 补充信息 / 2 确认建档
        revision: null,           // 当前版本（提交时回传，E08 旧版本失效）
        status: '',               // COLLECTING/READY/PENDING_CONFIRM/CONFIRMED…
        view: null,               // { customer,businessType,categoryCode,amountYuan,source,contact,closeDate,requirement,region,maintenanceOwnerUserid,decisionOwnerUserid }
        missing: [], pending: false,
        people: [],               // 已验证人员候选（后端返回）
        peopleLoaded: false, peopleLoading: false,
        form: {                   // 可编辑表单
          customer: '', entityId: '', businessType: '', contact: '', source: '',
          amountYuan: '', closeDate: '', requirement: '', region: '',
          maintenanceOwnerUserid: '', decisionOwnerUserid: '',
        },
        ownerQuery: { maintenance: '', decision: '' }, // 负责人搜索框输入
        dirty: false,             // 有未保存修改（离开提醒）
        saving: false, confirming: false,
        confirmResult: null,      // { number, amountYuan, maintenanceOwnerUserid, twentyId, replayed }
        requestId: '',            // 确认幂等 requestId（提交中/成功后不重复）
        confirmSubmitted: false,  // 已提交确认（防重复提交）
      },
      // ===== §六 扁平维护列表 + 商机字段分区 + AI提案待确认 =====
      // 字段定义表（GET /api/opportunity-fields），四态
      oppFieldDefs: { loading: false, error: null, forbidden: false, loaded: false, fields: [] },
      // 扁平维护列表（复用 /api/opportunities；前端附加 profile 编号/人员/待确认）
      oppMaint: {
        tab: '分析视图',            // 分析视图 / 维护列表
        loading: false, error: null, forbidden: false, loaded: false,
        enrichLoading: false,       // 明细补全（profile）进行中
        profileMap: {},             // { [oppId]: profile 数据 }
        profileErr: {},             // { [oppId]: errText }
        fieldsMap: {},              // { [oppId]: { values, editable, missingAtStage, stage } }
        fieldsErr: {},              // { [oppId]: errText }
        filter: 'all',              // all/mine/collab/confirm/overdue/unassigned
        fCategory: '', fStage: '', fOwner: '',
        amountHidden: false,
      },
      // 商机字段编辑面板（弹层/侧栏/手机底部抽屉）
      oppFieldPanel: {
        open: false, loading: false, error: null, forbidden: false, notReady: false,
        id: null, values: {}, editable: [], missingAtStage: [], stage: '',
        edit: {},                   // 改动草稿 { [key]: newValue }
        // 提案确认流程
        draftId: null, revision: null, proposed: [],
        confirming: false, conflict: false, requestId: '',
        // 字段定义（含 options/type），从 oppFieldDefs 同步
        fields: [],
      },
      // ===== §9/§10 第四步：项目合同状态条 + 启动实施 =====
      projContract: {
        open: false, loading: false, error: null, forbidden: false,
        projectId: null,
        contracts: { loading: false, error: null, forbidden: false, loaded: false, items: [] },
        gate: { loading: false, error: null, forbidden: false, loaded: false, data: null },
        execution: { loading: false, error: null, forbidden: false, data: null },
        // 补合同表单
        createForm: { open: false, saving: false, err: '', contractNo: '', amountYuan: '', effectiveFrom: '', effectiveTo: '', noExpiry: false, evidence: '', attachmentId: '', doVerify: true },
        // 启动实施
        starting: false, startMsg: '', startBlockers: [], requestId: '',
      },
      // ===== §10 阶段责任与交接（HT4 前端）=====
      // 阶段责任卡：opDetail(商机) 与 detail.kind==='project'(项目) 共用，按当前详情对象加载
      stageResp: {
        loading: false, error: null, forbidden: false, partial: false, loaded: false,
        objectType: '', objectId: '', data: null,
      },
      // 看板/列表批量责任：{ opportunity:[{objectId,currentOwner,longTermOwner,stage,pendingHandoff}], project:[...] }
      stageRespBatch: { loading: false, error: null, loaded: false, opp: [], project: [] },
      // 发起交接表单弹层（复用 .detail/.vsheet）
      handoffForm: {
        open: false, loading: false, error: null, forbidden: false, previewing: false, previewError: null,
        objectType: '', objectId: '', objectName: '', sourceStage: '', fromUserid: '', fromName: '',
        sourceRevision: null, expectedAssignmentRevision: null, requestId: '',
        toStage: '', candidateUserid: '', candidateName: '', candidateChangedReason: '',
        // preview 结果
        preview: null, // { rule, candidates, pending, checklist, affectedTasks, needsApproval, dueAt }
        checklistDone: {}, // { [key]: bool } 资料清单自检
        taskDecisions: {}, // { [taskId]: 'keep'|'move'|'cancel' }
        result: null, // { handoffId, status } 提交后真实结果
        submitting: false, err: '',
        payload: { result: '', materials: '', nextStep: '', dueSuggestion: '', openTasks: '', risks: '' },
      },
      // 交接接收详情（确认中心 targetType='stage_handoff'）
      handoffRecv: {
        open: false, loading: false, error: null, forbidden: false,
        id: null, data: null, // { fromName,toName,fromStage,toStage,result,materials,openTasks,risks,dueAt,status,revision,... }
        acceptedTerms: false, reason: '', saving: false, err: '',
        requestId: '', confirmResult: null, // { status, nextStatus, msg }
      },
      // 看板筛选：我维护的/我当前主办的/待我接收
      boardFilter: { mode: 'all' }, // all / maintain / host / incoming
      // P38 阶段分工规则（只读展示）
      stageRules: {
        loading: false, error: null, forbidden: false, loaded: false, rows: [], source: '',
      },
    };
  },
  computed: {
    workspaceGroups() {
      const groups = [
        ['经营总览','home',['工作总览']],
        ['销售流程','funnel-plot',['线索管理','客户看板','客户档案','商机跟进','商机管理','商业漏斗','丢单复盘','销售分析','合同管理']],
        ['待我处理','check-square',['确认中心','待我决策','我的任务','延期审批','方案审核']],
        ['编号与交付','team',['项目编号']],
        ['项目交付','project',['项目全景','新建立项']],
        ['合同与回款','file-text',['财务台账']],
        ['知识与协作','read',['早会待办','知识库']],
        ['管理设置','setting',['人事/资产','规则发布','通知运维','组织架构']],
      ];
      const known = new Set(groups.flatMap(g => g[2]));
      const extra = this.nav.filter(n => !known.has(n));
      if (extra.length) groups.push(['其他功能','appstore',extra]);
      return groups.map(([title,icon,items]) => ({title,icon,items:items.filter(n => this.nav.includes(n))})).filter(g => g.items.length);
    },

    roleCfg() { return ROLE_CONFIG[this.me && this.me.role] || ROLE_CONFIG.admin; },
    nav() {
      const base = this.roleCfg.nav.includes('我的任务') ? this.roleCfg.nav : [...this.roleCfg.nav, '我的任务'];
      const allowed = this.me && this.me.release && Array.isArray(this.me.release.allowedNavigation)
        ? this.me.release.allowedNavigation
        : null;
      if (!allowed) return base;
      const allowedSet = new Set(allowed.filter((name) => CRM_RELEASE_NAV.has(name)));
      return [...new Set([...base, '项目编号'])].filter(name => allowedSet.has(name));
    },
    linkedExtension() {
      const id = new URLSearchParams(location.search).get('extension');
      return /^ext-[0-9]+-[0-9]+$/.test(id || '') ? id : '';
    },
    linkedDraft() {
      const id = new URLSearchParams(location.search).get('draft');
      return /^cd-\d+-\d+$/.test(id || '') ? id : '';
    },
    linkedModule() {
      const key = new URLSearchParams(location.search).get('module');
      const target = {
        home: '工作总览', pending: '确认中心', tasks: '我的任务',
        leads: '线索管理', customers: '客户档案', customerBoard: '商机跟进',
        opportunities: '商机跟进', contracts: '合同管理',
        projects: '项目全景', approvals: '延期审批', number: '项目编号',
      }[key] || '';
      return target && this.nav.includes(target) ? target : '';
    },
    oauthStartUrl() {
      const returnTo = this.safePostLoginPath();
      if (returnTo) {
        const target = new URL(returnTo, location.origin);
        const section = String(target.hash || '').replace(/^#\/?/, '');
        if (
          ['home', 'leads', 'customers', 'opportunities', 'contracts'].includes(section)
          && ['/workspace-v2', '/m/workspace-v2'].includes(target.pathname)
        ) {
          const prefix = target.pathname === '/m/workspace-v2' ? 'v2m:' : 'v2:';
          return '/api/oauth/start?state=' + encodeURIComponent(prefix + section);
        }
      }
      const key = new URLSearchParams(location.search).get('module');
      const state = this.linkedDraft || this.linkedExtension || (this.linkedModule ? 'view:' + key : 'home');
      return '/api/oauth/start?state=' + encodeURIComponent(state);
    },
    mobileTabs() {
      const permitted = [
        '线索管理', '客户档案', '商机跟进', '合同管理',
        '确认中心', '我的任务', '项目全景', '财务台账',
      ].filter((name) => this.nav.includes(name));
      return ['工作总览', ...permitted.slice(0, 3), '全部功能'];
    },
    releaseFull() { return !(this.me && this.me.release && this.me.release.full === false); },
    tone() { return this.view === '工作总览' ? (this.releaseFull ? this.roleCfg.tone : 'CRM、商机与项目总览') : this.view; },
    sub() {
      if (this.view === '工作总览') {
        return this.releaseFull
          ? this.roleCfg.sub
          : '从今日待办进入线索、客户、商机与合同，所有关键数字都能下钻。';
      }
      return ({
        线索管理: '接住来自企微和手工录入的需求，补全来源、负责人和下一步。',
        客户档案: '单位、联系人、商机、合同和走访记录共用一份客户关系。',
        商机跟进: '按阶段推进商机，查看下一步、主维护人和当前主办。',
        合同管理: '统一查看合同、应收、到账与核销进度。',
      })[this.view] || '';
    },
    salesWorkspaceView() {
      return ['工作总览', '线索管理', '客户档案', '商机跟进', '合同管理'].includes(this.view);
    },
    focus() { return this.releaseFull ? this.roleCfg.focus : ['opps', 'projects', 'tasks']; },
    hasDemo() { return (this.accounts || []).some((a) => a && a.demo); },
    // 当前客户实体列表（抬头）
    custEntities() { return (this.custSel.detail && this.custSel.detail.entities) || []; },
    custTotals() { return (this.custSel.detail && this.custSel.detail.totals) || { contacts: 0, projects: 0, visits: 0 }; },
    custName() { return (this.custSel.detail && this.custSel.detail.customer && this.custSel.detail.customer.name) || ''; },
    customerUnitRows() {
      const q = String(this.crmUnits.q || '').trim().toLowerCase();
      return (this.crmUnits.items || []).filter((u) => (
        !this.isCrmTestUnit(u)
        && (!q || String(u.name || '').toLowerCase().includes(q))
      ));
    },
    activeCrmUnit() {
      return (this.crmUnits.items || []).find((u) => u.id === this.crmFocus.companyId) || null;
    },
    customerTestDataCount() {
      return (this.crmUnits.items || []).filter((u) => this.isCrmTestUnit(u)).length;
    },
    customerRelatedOpportunities() {
      const unit = this.activeCrmUnit;
      if (!unit) return [];
      const names = new Set([
        unit.name,
        ...(Array.isArray(unit.memberNames) ? unit.memberNames : []),
      ].map((name) => String(name || '').trim()).filter(Boolean));
      return (this.visibleOpps || []).filter((item) => (
        names.has(String(item?.company || '').trim())
      ));
    },
    customerRelatedContracts() {
      const unit = this.activeCrmUnit;
      if (!unit) return [];
      const names = new Set([
        unit.name,
        ...(Array.isArray(unit.memberNames) ? unit.memberNames : []),
      ].map((name) => String(name || '').trim()).filter(Boolean));
      return (this.contractDesk.items || []).filter((item) => (
        names.has(String(item?.customer || '').trim())
      ));
    },
    salesJourneyStages() {
      return [
        { view: '工作总览', label: '今日', detail: '待办与重点', count: this.needTodayList.length },
        { view: '线索管理', label: '线索', detail: '等待判断', count: this.leadRows.length },
        { view: '客户档案', label: '客户', detail: '客户关系', count: this.customerUnitRows.length },
        { view: '商机跟进', label: '商机', detail: '推进阶段', count: this.visibleOpps.length },
        { view: '合同管理', label: '合同', detail: '履约回款', count: (this.contractDesk.items || []).length },
      ].filter((item) => this.nav.includes(item.view));
    },
    leadRows() {
      const q = String(this.leadDesk.q || '').trim().toLowerCase();
      return (this.visibleOpps || [])
        .filter((item) => this.stageCodeOf(item) === 'LEAD')
        .filter((item) => {
          const owner = this.oppMaintainLabel(item);
          if (this.leadDesk.filter === 'mine') {
            return owner && this.me && owner === this.me.name;
          }
          if (this.leadDesk.filter === 'pool') {
            return !owner || owner === '未指定' || owner === '—';
          }
          return true;
        })
        .filter((item) => {
          if (!q) return true;
          return [
            item.name,
            item.company,
            item.requirement,
            item.nextStep,
            item.source,
          ].some((value) => String(value || '').toLowerCase().includes(q));
        });
    },
    leadStats() {
      const rows = (this.visibleOpps || []).filter((item) => this.stageCodeOf(item) === 'LEAD');
      const mine = rows.filter((item) => (
        this.oppMaintainLabel(item) === (this.me && this.me.name)
      )).length;
      const pool = rows.filter((item) => {
        const owner = this.oppMaintainLabel(item);
        return !owner || owner === '未指定' || owner === '—';
      }).length;
      const needsInfo = rows.filter((item) => (
        !String(item.company || '').trim()
        || !String(item.requirement || '').trim()
        || !String(item.nextStep || item.nextAction || '').trim()
      )).length;
      return { total: rows.length, mine, pool, needsInfo };
    },
    contractRows() {
      const q = String(this.contractDesk.q || '').trim().toLowerCase();
      const status = String(this.contractDesk.status || '').trim();
      return (this.contractDesk.items || []).filter((item) => {
        if (status && String(item.verification_status || item.status || '') !== status) {
          return false;
        }
        if (!q) return true;
        return [
          item.contract_no,
          item.customer,
          item.project_number,
          item.project_id,
        ].some((value) => String(value || '').toLowerCase().includes(q));
      });
    },
    contractStatusOptions() {
      return [...new Set((this.contractDesk.items || [])
        .map((item) => String(item.verification_status || item.status || ''))
        .filter(Boolean))].sort();
    },
    selectedContract() {
      return (this.contractDesk.items || []).find((item) => (
        String(item.id || '') === String(this.contractDesk.selectedId || '')
      )) || null;
    },
    contractStats() {
      const rows = this.contractRows || [];
      const amountFen = rows.reduce((sum, item) => sum + Number(item.amount_fen || 0), 0);
      const verified = rows.filter((item) => (
        String(item.verification_status || '').toUpperCase() === 'VERIFIED'
      )).length;
      return { total: rows.length, amountFen, verified };
    },
    crmRelationRows() {
      const seen = new Set();
      return (this.crmRel.items || []).filter((item) => {
        if (!item || this.isCrmTestInteraction(item)) return false;
        const companyName = this.crmRel.companyNameById?.[item.companyId] || item.companyName || '';
        if (!companyName) return false;
        const key = [
          item.companyId || companyName,
          item.occurredAt || '',
          item.interactionType || '',
          item.summary || '',
          item.needStatus || '',
        ].join('|');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    },
    customerContactCount() {
      return this.customerUnitRows.reduce((sum, u) => sum + Number(u.contactCount || 0), 0);
    },
    customerOpportunityCount() {
      return this.customerUnitRows.reduce((sum, u) => sum + Number(u.opportunityCount || 0), 0);
    },
    // 登记拜访弹层可选的实体/联系人（来自当前客户上下文）
    visitEntityOpts() { return this.custEntities.filter((e) => (e.contacts && e.contacts.length)); },
    visitContactOpts() {
      const e = this.custEntities.find((x) => x.id === this.visitForm.entityId);
      return (e && e.contacts) || [];
    },
    // 登记拜访可选的关联商机（若客户详情里带 opportunities，或从全局 opps 按客户过滤）
    visitOppOpts() {
      const d = this.custSel.detail || {};
      if (Array.isArray(d.opportunities)) return d.opportunities;
      const cname = (d.customer && d.customer.name) || '';
      if (!cname) return [];
      return (this.opps || []).filter((o) => o && o.company && o.company === cname);
    },
    // ===== 商机跟进看板 =====
    oppStageOrder() {
      const seen = [];
      (this.visibleOpps || []).forEach((o) => {
        const stageName = this.oppStageName(o);
        if (!seen.includes(stageName)) seen.push(stageName);
      });
      const base = ['线索', '初步对接', '需求确认', '方案阶段', '商务谈判', '合同签订', '项目丢失', '丢失'];
      base.forEach((s) => { if (!seen.includes(s)) seen.push(s); });
      return seen;
    },
    oppColumns() {
      const groups = {};
      this.oppStageOrder.forEach((s) => { groups[s] = []; });
      (this.visibleOpps || []).forEach((o) => {
        const s = this.oppStageName(o);
        if (!groups[s]) groups[s] = [];
        groups[s].push(o);
      });
      return this.oppStageOrder.map((s) => ({ stage: s, items: groups[s] || [] }));
    },
    visibleOpps() {
      return (this.opps || []).filter((o) => !this.isCrmTestOpportunity(o));
    },
    opportunityFunnelRows() {
      const list = this.visibleOpps || [];
      const max = Math.max(1, ...OPP_STAGES.map((stage) => (
        list.filter((item) => this.stageCodeOf(item) === stage.code).length
      )));
      return OPP_STAGES.map((stage) => {
        const items = list.filter((item) => this.stageCodeOf(item) === stage.code);
        const amountFen = items.reduce((sum, item) => (
          sum + (item && item.amountFen != null ? Number(item.amountFen || 0) : 0)
        ), 0);
        return {
          code: stage.code,
          name: stage.name,
          count: items.length,
          amountFen,
          amountHidden: items.some((item) => item && item.amountHidden),
          amountMissing: items.length > 0 && items.every((item) => item.amountFen == null),
          pct: Math.round((items.length / max) * 100),
        };
      });
    },
    opportunityFunnelSummary() {
      const list = this.visibleOpps || [];
      return {
        count: list.length,
        amountFen: list.reduce((sum, item) => (
          sum + (item && item.amountFen != null ? Number(item.amountFen || 0) : 0)
        ), 0),
        amountHidden: list.some((item) => item && item.amountHidden),
        amountMissing: list.length > 0 && list.every((item) => item.amountFen == null),
      };
    },
    projectNumberYear() {
      return String(new Date().getFullYear()).slice(-2);
    },
    projectNumberPreviewCode() {
      const preview = this.projectNumbers && this.projectNumbers.preview;
      if (!preview) return '待预检';
      return preview.number || preview.projectNumber || preview.code || '待预检';
    },
    oppChips() {
      const list = this.visibleOpps || [];
      const today = this.todayStr();
      const dateOf = (item) => String(
        item.nextFollowAt || item.nextFollowUpAt || item.nextActionAt || '',
      ).slice(0, 10);
      return {
        mine: list.length,
        dueToday: list.filter((item) => dateOf(item) === today).length,
        overdue: list.filter((item) => {
          const due = dateOf(item);
          return due && due < today;
        }).length,
      };
    },
    // 商业漏斗：快照阶段行（含条长百分比）
    funnelRows() {
      const s = this.funnel.snapshot;
      if (!s || !Array.isArray(s.stages)) return [];
      const metric = this.funnel.metric;
      const vals = s.stages.map((x) => metric === 'amount' ? (x.amountFen || 0) : (x.count || 0));
      const max = Math.max(1, ...vals);
      return s.stages.map((x, i) => {
        const v = vals[i];
        return { stage: x.stage, stageName: x.stageName || x.stage, count: x.count, amountFen: x.amountFen, amountMissing: x.amountMissing, pct: Math.round((v / max) * 100) };
      });
    },
    funnelTotal() { return (this.funnel.snapshot && this.funnel.snapshot.totals) || null; },
    funnelWon() { return (this.funnel.snapshot && this.funnel.snapshot.won) || null; },
    funnelLost() { return (this.funnel.snapshot && this.funnel.snapshot.lost) || null; },
    funnelSelItems() {
      if (!this.funnel.selStage) return [];
      return (this.opps || []).filter((o) => (o && (o.stageName || o.stage)) === this.funnel.selStage);
    },
    // ===== 客户看板：按阶段分列（同一客户可有不同阶段卡）=====
    lostReasonOptions() { return LOST_REASONS; },
    oppStageOptions() { return OPP_STAGES; },
    kanbanColumns() {
      const groups = {};
      OPP_STAGES.forEach((s) => { groups[s.code] = []; });
      (this.kanban.items || []).forEach((o) => {
        if (!o) return;
        const code = o.stage && groups[o.stage] != null ? o.stage : (STAGE_CODE[o.stageName] || 'LEAD');
        if (!groups[code]) groups[code] = [];
        groups[code].push(o);
      });
      return OPP_STAGES.map((s) => ({ code: s.code, name: s.name, items: groups[s.code] || [] }));
    },
    kanbanMobileStageOptions() {
      const filtered = this.boardFiltered(this.kanban.items);
      return [
        { code: 'ALL', name: '全部', count: filtered.length },
        ...this.kanbanColumns.map((column) => ({
          code: column.code,
          name: column.name,
          count: this.boardFiltered(column.items).length,
        })),
      ];
    },
    kanbanMobileItems() {
      const filtered = this.boardFiltered(this.kanban.items);
      const stage = this.kanban.mobileStage || 'ALL';
      const order = new Map(OPP_STAGES.map((item, index) => [item.code, index]));
      return filtered
        .filter((item) => stage === 'ALL' || this.stageCodeOf(item) === stage)
        .slice()
        .sort((left, right) => (
          (order.get(this.stageCodeOf(left)) ?? 99)
          - (order.get(this.stageCodeOf(right)) ?? 99)
        ));
    },
    kanbanDetailOp() { return this.kanban.detail.opportunity || {}; },    kanbanDetailIsLost() { return this.kanbanDetailOp.stage === 'LOST'; },
    // ===== 丢单复盘：清单按金额降序 =====
    lostItemsSorted() {
      const d = this.lostReview.data;
      if (!d || !Array.isArray(d.currentLostItems)) return [];
      return d.currentLostItems.slice().sort((a, b) => (b.amountFen || 0) - (a.amountFen || 0));
    },
    lostReviewHidden() { return !!(this.lostReview.data && this.lostReview.data.amountHidden); },
    // 按金额占比横条（宽度=amountFen / 总 currentLostAmountFen）
    lostReasonBars() {
      const d = this.lostReview.data;
      if (!d || !Array.isArray(d.lostByReason)) return [];
      const total = Number(d.currentLostAmountFen || 0);
      const hidden = !!d.amountHidden;
      const maxFen = Math.max(1, ...d.lostByReason.map((x) => Number(x.amountFen || 0)));
      return d.lostByReason.map((x) => {
        const fen = Number(x.amountFen || 0);
        const pct = hidden ? 0 : (total > 0 ? Math.round((fen / total) * 100) : Math.round((fen / maxFen) * 100));
        return { ...x, pct, hidden };
      });
    },
    // ===== 销售分析：成交月趋势条 =====
    dealMonthBars() {
      const d = this.salesAnalytics.deal.data;
      if (!d || !Array.isArray(d.byMonth)) return [];
      const hidden = !!d.amountHidden;
      const vals = d.byMonth.map((m) => hidden ? (m.count || 0) : (Number(m.amountFen || 0)));
      const max = Math.max(1, ...vals);
      return d.byMonth.map((m, i) => ({ ...m, pct: Math.round((vals[i] / max) * 100), hidden }));
    },
    forecastCurrencies() {
      const d = this.salesAnalytics.forecast.data;
      if (!d || !d.byCurrency) return [];
      return Object.keys(d.byCurrency).map((cur) => ({ currency: cur, ...d.byCurrency[cur] }));
    },
    // ===== 确认中心：三区合计 =====
    visibleChangeDraftBuckets() {
      const list = this.changeCenter.list || { toConfirm: [], mine: [], executed: [] };
      return {
        toConfirm: Array.isArray(list.toConfirm) ? list.toConfirm : [],
        mine: Array.isArray(list.mine) ? list.mine : [],
        executed: Array.isArray(list.executed) ? list.executed : [],
      };
    },
    changeTotals() {
      const l = this.visibleChangeDraftBuckets;
      return {
        toConfirm: l.toConfirm.length,
        mine: l.mine.length,
        executed: l.executed.length,
        total: l.toConfirm.length + l.mine.length + l.executed.length,
      };
    },
    generalToConfirm() {
      const list = this.visibleChangeDraftBuckets.toConfirm;
      return list.filter((item) => item && item.targetType !== 'opportunity_intake');
    },
    // ===== 商机七位编号 / 人员（§9/§10 第四步）=====
    oppProfileData() { return this.oppProfile.data || null; },
    oppNumberText() {
      const d = this.oppProfileData;
      if (!d) return '待编号';
      const n = d.number;
      return (n == null || n === '') ? '待编号' : String(n);
    },
    oppCategoryText() {
      const d = this.oppProfileData;
      if (!d) return '—';
      return d.categoryName || d.categoryCode || '—';
    },
    oppMaintenanceText() {
      const d = this.oppProfileData;
      if (!d) return '—';
      const m = d.maintenanceOwner;
      return (m && (m.name || m.userid)) ? (m.name || m.userid) : '未指定';
    },
    oppDecisionText() {
      const d = this.oppProfileData;
      if (!d) return '—';
      const m = d.decisionOwner;
      if (!m) return '未指定';
      return (typeof m === 'string') ? m : (m.name || m.userid || '未指定');
    },
    oppAmountDisplay() {
      const d = this.oppProfileData || {};
      if (d.amountHidden) return '金额无权限';
      if (d.amountFen != null) return this.yuan(d.amountFen) + ' 元';
      const op = (this.oppDetail.data && this.oppDetail.data.opportunity) || {};
      if (op.amountHidden) return '金额无权限';
      if (op.amountFen != null) return this.yuan(op.amountFen) + ' 元';
      return '未填';
    },
    // 人员表单候选（来自 profile.members；退化时允许文本输入）
    oppMemberOptions() {
      const d = this.oppProfileData;
      const list = (d && Array.isArray(d.members)) ? d.members : [];
      return list.map((m) => ({ userid: m.userid || m.id || '', name: m.name || m.userid || '' })).filter((x) => x.userid || x.name);
    },
    // 确认中心里 targetType='opportunity_intake' 的待确认草稿（商机接入待确认卡）
    intakeToConfirm() {
      const l = this.visibleChangeDraftBuckets.toConfirm;
      return l.filter((d) => d && d.targetType === 'opportunity_intake');
    },
    // ===== C01 草稿补全页：计算属性 =====
    // 视图是否已有 view（可渲染）
    draftHasView() { return !!(this.draftPage.view && typeof this.draftPage.view === 'object'); },
    // 业务类型下拉（中文别名 → 类别码），与后端 categoryCodeOf 对齐
    draftBusinessTypes() {
      return ['工业视觉', 'SOP智能化', '数据看板', 'AGV与物流', '智慧园区', 'AI视觉'];
    },
    // 人员候选过滤：按搜索词过滤「姓名/部门」，显示「姓名（部门）」
    draftMaintenanceOptions() {
      return this.filterPeople(this.draftPage.ownerQuery.maintenance);
    },
    draftDecisionOptions() {
      return this.filterPeople(this.draftPage.ownerQuery.decision);
    },
    // 当前选中的主维护/决策人「姓名（部门）」展示（已选未搜时可见）
    draftMaintenanceLabel() { return this.personLabel(this.draftPage.form.maintenanceOwnerUserid); },
    draftDecisionLabel() { return this.personLabel(this.draftPage.form.decisionOwnerUserid); },
    // 金额显示（amountYuan 是「元」，勿用 yuan(fen)）
    draftAmountText() {
      const v = this.draftPage.view && this.draftPage.view.amountYuan;
      if (v == null || v === '') return '未填';
      const n = Number(v);
      return Number.isFinite(n) ? (n.toLocaleString() + ' 元') : String(v);
    },
    // ===== §六 扁平维护列表：行数据（正式值，绝不含 AI 未生效建议）=====
    oppMaintRows() {
      const list = Array.isArray(this.opps) ? this.opps : [];
      const pm = this.oppMaint.profileMap || {};
      const cmap = this.maintPendingMap;
      return list.map((o) => {
        if (!o) return null;
        const id = o.id;
        const p = pm[id] || null;
        const owner = (p && p.maintenanceOwner) ? (p.maintenanceOwner.name || p.maintenanceOwner.userid || '') : '';
        const amountHidden = o.amountHidden || (p && p.amountHidden);
        const amountFen = (o.amountFen != null) ? o.amountFen : (p ? p.amountFen : null);
        const pend = cmap[id] || 0;
        return {
          id,
          number: (p && p.number != null && p.number !== '') ? String(p.number) : '',
          name: o.name || '（未命名商机）',
          company: o.company || '',
          stage: o.stage || this.stageCodeOf(o) || '',
          stageName: o.stageName || STAGE_CN[o.stage] || o.stage || '—',
          owner,
          ownerId: (p && p.maintenanceOwner) ? (p.maintenanceOwner.userid || '') : '',
          amountFen, amountHidden,
          nextFollowAt: o.nextFollowAt || o.nextFollowUpAt || o.nextActionAt || '',
          nextStep: o.nextStep || o.nextAction || '',
          risk: o.riskLevel || o.risk || '',
          pendingCount: pend,
          category: (p && (p.categoryName || p.categoryCode)) || o.categoryCode || '',
          collaborators: (p && Array.isArray(p.collaborators)) ? p.collaborators : [],
        };
      }).filter(Boolean);
    },
    // 待确认标识：来自确认中心 toConfirm 中 targetType='opportunity' 的提案按 targetId 聚合
    maintPendingMap() {
      const l = (this.changeCenter.list && this.changeCenter.list.toConfirm) || [];
      const m = {};
      l.forEach((d) => {
        if (d && d.targetType === 'opportunity') {
          const tid = d.targetId || d.opportunityId;
          if (tid) m[tid] = (m[tid] || 0) + 1;
        }
      });
      return m;
    },
    // 筛选下拉候选（类别/阶段/人员）
    maintCategoryOpts() {
      const set = [];
      this.oppMaintRows.forEach((r) => { if (r.category && !set.includes(r.category)) set.push(r.category); });
      return set;
    },
    maintStageOpts() {
      const seen = [];
      this.oppMaintRows.forEach((r) => { if (r.stageName && !seen.includes(r.stageName)) seen.push(r.stageName); });
      return seen;
    },
    maintOwnerOpts() {
      const seen = [];
      this.oppMaintRows.forEach((r) => { if (r.owner && !seen.includes(r.owner)) seen.push(r.owner); });
      return seen;
    },
    // 加上筛选后的行
    oppMaintFiltered() {
      const me = this.me || {};
      const myId = me.userid || this.userid || '';
      const myName = me.name || '';
      const now = Date.now();
      const rows = this.oppMaintRows;
      return rows.filter((r) => {
        const f = this.oppMaint.filter;
        if (f === 'mine') { if (!(r.ownerId === myId && myId) && !(myName && r.owner === myName)) return false; }
        else if (f === 'collab') {
          const has = (r.collaborators || []).some((c) => (c.userid && c.userid === myId) || (c.name && myName && c.name === myName));
          if (!has) return false;
        }
        else if (f === 'confirm') { if (!(r.pendingCount > 0)) return false; }
        else if (f === 'overdue') {
          const t = r.nextFollowAt ? new Date(r.nextFollowAt).getTime() : null;
          if (!(t && t < now)) return false;
        }
        else if (f === 'unassigned') { if (r.owner) return false; }
        if (this.oppMaint.fCategory && r.category !== this.oppMaint.fCategory) return false;
        if (this.oppMaint.fStage && r.stageName !== this.oppMaint.fStage) return false;
        if (this.oppMaint.fOwner && r.owner !== this.oppMaint.fOwner) return false;
        return true;
      });
    },
    // ===== 商机字段编辑面板：按五分组切分字段 =====
    oppFieldGroups() {
      const p = this.oppFieldPanel;
      const byKey = {};
      p.fields.forEach((fd) => { byKey[fd.key] = fd; });
      const order = ['basic', 'people', 'tech', 'commerce', 'change'];
      const groups = order.map((g) => ({ key: g, title: OPP_FIELD_GROUP_CN[g], items: [] }));
      const gMap = {}; groups.forEach((x) => { gMap[x.key] = x; });
      const valOf = (k) => Object.prototype.hasOwnProperty.call(p.values, k) ? p.values[k] : '';
      p.fields.forEach((fd) => {
        const g = OPP_FIELD_GROUP_BY_KEY[fd.key] || 'basic';
        const bucket = gMap[g] || gMap.basic;
        const editable = p.editable.includes(fd.key);
        bucket.items.push({
          ...fd, editable,
          current: valOf(fd.key),
          draft: Object.prototype.hasOwnProperty.call(p.edit, fd.key) ? p.edit[fd.key] : undefined,
        });
      });
      return groups.filter((g) => g.items.length);
    },
    oppFieldPanelMissing() {
      return (this.oppFieldPanel.missingAtStage || []).map((m) => m.label || m.key).filter(Boolean);
    },
    oppFieldPanelHasEdits() {
      const p = this.oppFieldPanel;
      return Object.keys(p.edit || {}).some((k) => {
        const cur = p.values[k] == null ? '' : String(p.values[k]);
        const nv = p.edit[k] == null ? '' : String(p.edit[k]);
        return nv !== cur;
      });
    },
    // 差异（旧→新）只列有变化的字段，供“建议值/尚未生效”展示
    oppFieldDiff() {
      const p = this.oppFieldPanel;
      const labelOf = {};
      p.fields.forEach((fd) => { labelOf[fd.key] = fd.label || fd.key; });
      const out = [];
      Object.keys(p.edit || {}).forEach((k) => {
        const cur = p.values[k] == null ? '' : String(p.values[k]);
        const nv = p.edit[k] == null ? '' : String(p.edit[k]);
        if (nv !== cur) out.push({ key: k, label: labelOf[k] || k, oldValue: p.values[k], newValue: p.edit[k] });
      });
      return out;
    },
    // 项目合同状态条：门禁状态文案
    projGate() { return this.projContract.gate.data || null; },
    projImplStatus() {
      const g = this.projGate || {};
      const e = this.projContract.execution.data || {};
      return g.implementationStatus || e.implementationStatus || 'NOT_STARTED';
    },
    projImplStatusCn() {
      return ({ NOT_STARTED: '已立项，待合同', READY: '合同已核验，可申请启动', RUNNING: '实施中', SUSPENDED: '已暂停' })[this.projImplStatus] || this.projImplStatus;
    },
    projImplStatusClass() {
      return ({ NOT_STARTED: 't-warn', READY: 't-ok', RUNNING: 't-ok', SUSPENDED: 't-danger' })[this.projImplStatus] || 't-info';
    },
    projGateAllowed() { return !!(this.projGate && this.projGate.allowed); },
    projGateBlockers() { return (this.projGate && Array.isArray(this.projGate.blockers)) ? this.projGate.blockers : []; },
    projRunning() { return this.projImplStatus === 'RUNNING'; },
    // ===== §10 阶段责任与交接 computed =====
    stageRespData() { return this.stageResp.data || null; },
    stageRespCurrentOwnerText() {
      const d = this.stageRespData;
      const o = d && d.currentOwner;
      return (o && (o.name || o.userid)) || '未指派';
    },
    stageRespLongTermText() {
      const d = this.stageRespData;
      const o = d && d.longTermOwner;
      return (o && (o.name || o.userid)) || '未设置';
    },
    stageRespStageText() {
      const d = this.stageRespData;
      if (!d) return '—';
      return d.stageName || this.stageCn(d.stage) || d.stage || '—';
    },
    stageRespPending() { return (this.stageRespData && this.stageRespData.pendingHandoff) || null; },
    stageRespPendingText() {
      const p = this.stageRespPending;
      if (!p) return '';
      const to = p.toName || p.toUserid || '对方';
      const cur = this.stageRespCurrentOwnerText;
      return `交接状态：等待${to}接收（当前仍由${cur}负责）`;
    },
    // 是否有权限发起交接：当前主办 / 长期主维护 / admin
    handoffCanInitiate() {
      const me = this.me || {};
      const myId = me.userid || this.userid || '';
      if (!myId) return false;
      if (me.role === 'admin') return true;
      const d = this.stageRespData;
      if (!d) return false;
      const cur = d.currentOwner || {};
      const lt = d.longTermOwner || {};
      return (cur.userid && cur.userid === myId) || (lt.userid && lt.userid === myId);
    },
    // 交接表单候选接收人（preview.candidates）
    handoffCandidates() { const p = this.handoffForm.preview; return (p && Array.isArray(p.candidates)) ? p.candidates : []; },
    handoffMissing() { const p = this.handoffForm.preview; return (p && p.checklist && Array.isArray(p.checklist.missing)) ? p.checklist.missing : []; },
    handoffRequired() { const p = this.handoffForm.preview; return (p && p.checklist && Array.isArray(p.checklist.required)) ? p.checklist.required : []; },
    handoffAffectedTasks() { const p = this.handoffForm.preview; return (p && Array.isArray(p.affectedTasks)) ? p.affectedTasks : []; },
    // 阶段分工规则只读行（后端未就绪时给占位说明，不造假写按钮）
    stageRuleRows() { return Array.isArray(this.stageRules.rows) ? this.stageRules.rows : []; },
    // 看板/列表：商机 → 当前主办（来自列表字段或 responsibility 批量Map）
    oppRespMap() {
      const m = {};
      (this.stageRespBatch.opp || []).forEach((it) => { if (it && it.objectId) m[it.objectId] = it; });
      return m;
    },
    // 当前草稿详情 items 与待保存编辑是否为空（决定“保存修改”按钮可用）
    changeDetailItems() { return (this.changeCenter.detail.draft && this.changeCenter.detail.draft.items) || []; },
    changeDetailHasEdits() {
      const e = this.changeCenter.detail.edits || {};
      return this.changeDetailItems.some(it => String(e[it.field] ?? '') !== String(it.newValue ?? ''));
    },
    changeDetailConfirmTasks() { return (this.changeCenter.detail.draft && this.changeCenter.detail.draft.confirmTasks) || []; },
    // ===== 早会待办 =====
    meetingSel() {
      return (this.meetings.list || []).find((m) => m.id === this.meetings.selId) || null;
    },
    meetingItems() { return this.meetings.entryItems || []; },
    // ===== 工作总览（V2 首页装修）=====
    // 顶部搜索：按关键字过滤重点项目（前端轻量过滤，名称/编号/客户/阶段）
    homeFilteredProjects() {
      const q = (this.homeSearch || '').trim().toLowerCase();
      const list = this.projects || [];
      if (!q) return list;
      return list.filter((p) => {
        const hay = [p.name, p.number, p.company, p.stage, p.businessType, p.workshop]
          .filter(Boolean).join(' ').toLowerCase();
        return hay.includes(q);
      });
    },
    // 任务页数据源：优先 /api/taskwork 明细（taskwork），合并 myTasks 便于列表展示
    taskListItems() {
      if (this.taskListOpen.loaded) return this.taskListOpen.items || [];
      return this.taskwork || [];
    },
    // 左栏「今天需要你处理」：逾期任务 > 阻塞任务 > 待决策
    needTodayList() {
      const out = [];
      // 1) 逾期任务（来自 wb.tasks 的 overdue 桶，兜底用 taskwork 中逾期）
      const overdueFromWb = (this.tasks || []).filter((t) => t && t.bucket === 'overdue');
      overdueFromWb.forEach((t, i) => {
        out.push({
          key: 'od-' + (t.id || i), type: 'overdue', tag: '逾期', cls: 't-danger',
          title: t.title || '未命名任务',
          ctx: [t.project && t.project.projectNumber, t.assigneeName ? ('负责人 ' + t.assigneeName) : ''].filter(Boolean).join(' · ') || '已逾期需尽快处理',
          onClick: 'task', payload: t,
        });
      });
      // 2) 阻塞任务（taskwork 中 status=BLOCKED）
      (this.taskwork || []).filter((t) => t && t.status === 'BLOCKED').forEach((t) => {
        out.push({
          key: 'blk-' + t.task_id, type: 'blocked', tag: '有阻塞', cls: 't-warn',
          title: t.title || '未命名任务',
          ctx: [t.project_number, t.assignee_name ? ('负责人 ' + t.assignee_name) : ''].filter(Boolean).join(' · ') || '任务已标记阻塞',
          onClick: 'task', payload: t,
        });
      });
      // 3) 待决策
      (this.decisions || []).forEach((d) => {
        out.push({
          key: 'dec-' + d.id, type: 'decision', tag: '待审批', cls: 't-warn',
          title: d.title || '待决策事项',
          ctx: d.detail || '点击查看依据',
          onClick: 'decision', payload: d,
        });
      });
      return out;
    },
    // 右栏「项目健康」：按阶段/逾期派生 正常/关注/阻塞 三档
    projectHealth() {
      const B = { normal: 0, watch: 0, block: 0 };
      (this.projects || []).forEach((p) => {
        const c = this.healthOf(p);
        if (c === 'block') B.block++;
        else if (c === 'watch') B.watch++;
        else B.normal++;
      });
      const total = B.normal + B.watch + B.block;
      const normalPct = total ? Math.round((B.normal / total) * 100) : 0;
      return { normal: B.normal, watch: B.watch, block: B.block, total, normalPct };
    },
    // AI 工作摘要（确定性文案，非模型臆测）
    aiSummary() {
      const proj = this.projects || [];
      const decs = this.decisions || [];
      const h = this.projectHealth;
      const crossRoles = proj.filter((p) => p && (p.stageCode === 'REVIEW' || p.stageCode === 'FIELD_TEST')).length;
      const unassigned = proj.filter((p) => p && !p.ownerAssigned).length;
      const lines = [];
      if (decs.length) {
        lines.push(`当前有 ${decs.length} 项待决策/待审批需要你处理，建议优先核对「${decs[0].title}」。`);
      } else {
        lines.push('当前无待决策事项，可推进在办项目。');
      }
      if (proj.length) {
        lines.push(`在办项目 ${proj.length} 个：正常 ${h.normal}、关注 ${h.watch}、阻塞 ${h.block}；${crossRoles ? (crossRoles + ' 个处于评审/现场测试需跨岗协调') : '无高风险评审/测试项目'}${unassigned ? ('，' + unassigned + ' 个尚未指派负责人') : ''}。`);
      } else {
        lines.push('暂无在办项目。');
      }
      if (h.block) lines.push(`建议先处理 ${h.block} 个阻塞项目，避免交付延误。`);
      return lines.slice(0, 3);
    },
  },
  watch: {
    view(v) {
      if (v === '项目编号') this.loadProjectNumbers();
      if (window.matchMedia('(max-width:820px)').matches) window.scrollTo(0, 0);
      if (v === '客户档案' && !this.cust.loaded) this.loadCustomers();
      if (v === '客户档案' && !this.crmRel.loaded) this.loadCrmInteractions();
      if (v === '客户档案' && !this.contractDesk.loaded && this.nav.includes('合同管理')) {
        this.loadContractDesk();
      }
      if (v === '线索管理' && !this.oppBoard.loaded) this.loadOppBoard();
      if (v === '商机跟进' && !this.oppBoard.loaded) this.loadOppBoard();
      if (v === '合同管理' && !this.contractDesk.loaded) this.loadContractDesk();
      if (v === '商业漏斗' && !this.funnel.loaded) this.loadFunnel();
      if (v === '商业漏斗' && this.oppMaint.tab === '维护列表' && !this.oppMaint.loaded) this.loadOppMaint();
      if (v === '客户看板' && !this.kanban.loaded) this.loadKanban();
      if (v === '丢单复盘' && !this.lostReview.loaded) this.loadLostReview();
      if (v === '销售分析' && !this.salesAnalytics.loaded) this.loadSalesAnalytics();
      if (v === '我的任务' && !this.taskListOpen.loaded) this.loadTaskList();
      if (v === '早会待办') { if (!this.meetings.loaded) this.loadMeetings(); if (!this.myActions.loaded) this.loadMyActions(); }
      if (v === '通知运维') this.loadNotifyOps();
      if (v === '规则发布' && !this.stageRules.loaded && !this.stageRules.loading) this.loadStageRules();
      if (v === '确认中心' && !this.changeCenter.loaded) this.loadChangeDrafts();
      if (v === '工作总览' && !this.assistant.loaded) this.loadAssistantToday();
    },
  },
  methods: {
    isCrmTestText(value) {
      return /(?:ZZ_?BOT|ZZ_AUTO|E2E_)/i.test(String(value || '').trim());
    },
    isCrmTestUnit(unit) {
      return this.isCrmTestText(unit?.name);
    },
    isCrmTestInteraction(item) {
      if (!item) return false;
      const companyName = this.crmRel.companyNameById?.[item.companyId] || item.companyName || '';
      return this.isCrmTestText(companyName) || this.isCrmTestText(item.summary);
    },
    isCrmTestOpportunity(opportunity) {
      if (!opportunity) return false;
      return this.isCrmTestText(opportunity.name) || this.isCrmTestText(opportunity.company);
    },
    oppStageName(opportunity) {
      if (!opportunity) return '线索';
      return opportunity.stageName || STAGE_CN[opportunity.stage] || opportunity.stage || '线索';
    },
    toggleNewOpportunity() {
      if (this.newOpportunity.open) {
        this.newOpportunity.open = false;
        return;
      }
      this.newOpportunity = {
        open: true,
        name: '',
        customer: '',
        customerId: '',
        companyCands: [],
        companySearching: false,
        businessType: '工业视觉',
        requirement: '',
        saving: false,
        error: '',
      };
    },
    async startOpportunityDraft() {
      const f = this.newOpportunity;
      if (f.saving || !f.name.trim() || !f.customer.trim()) return;
      if (!f.customerId) {
        f.error = '请从候选列表选择已建档的客户单位，避免同名客户关联错误';
        return;
      }
      f.saving = true; f.error = '';
      try {
        const r = await this.fetchJSON('/api/opportunity-intakes', { method: 'POST', body: JSON.stringify({ name: f.name.trim(), customer: f.customer.trim(), entityId: f.customerId, businessType: f.businessType, requirement: f.requirement }) });
        f.open = false; this.openDraftPage(r.draftId);
      } catch (e) { f.error = e.message; } finally { f.saving = false; }
    },
    async searchOpportunityCustomers() {
      const f = this.newOpportunity;
      const q = String(f.customer || '').trim();
      f.customerId = '';
      f.companyCands = [];
      if (!q) return;
      const seq = (this._opportunityCustomerSeq || 0) + 1;
      this._opportunityCustomerSeq = seq;
      f.companySearching = true;
      try {
        const r = await this.fetchJSON('/api/crm/companies?q=' + encodeURIComponent(q));
        if (seq !== this._opportunityCustomerSeq || q !== String(this.newOpportunity.customer || '').trim()) return;
        f.companyCands = (r && r.items || [])
          .filter((company) => !this.isCrmTestUnit(company))
          .slice(0, 8);
        if (f.companyCands.length === 1 && f.companyCands[0].name === q) f.customerId = f.companyCands[0].id;
      } catch (e) {
        if (seq !== this._opportunityCustomerSeq) return;
        f.error = '客户候选读取失败：' + e.message;
      } finally {
        if (seq === this._opportunityCustomerSeq) f.companySearching = false;
      }
    },
    pickOpportunityCustomer(company) {
      if (!company) return;
      this.newOpportunity.customerId = company.id;
      this.newOpportunity.customer = company.name;
      this.newOpportunity.companyCands = [];
      this.newOpportunity.error = '';
    },
    async addCustomer() {
      const name = window.prompt('客户公司全称');
      if (!name || !name.trim()) return;
      try {
        const r = await this.fetchJSON('/api/crm/companies', { method: 'POST', body: JSON.stringify({ name: name.trim() }) });
        this.focusUnit({ id: r.id, name: r.name || name.trim() });
        this.showToast(r.reused ? '已打开现有客户单位' : '客户已添加');
        await this.loadCustomers();
      }
      catch (e) { this.showToast(e.message); }
    },
    async loadProjectNumbers() {
      const state = this.projectNumbers; state.loading = true; state.error = '';
      try { const r = await this.fetchJSON('/api/project-numbers?q=' + encodeURIComponent(state.q)); state.items = r.items; state.types = r.types; state.canGenerate = r.canGenerate; }
      catch (e) { state.error = e.message; } finally { state.loading = false; }
    },
    async generateProjectNumber() {
      const state = this.projectNumbers;
      if (state.saving || !state.name.trim()) return;
      state.saving = true; state.error = ''; state.result = null; state.preview = null; state.confirmationToken = '';
      const payload = JSON.stringify({ name: state.name.trim(), businessType: state.businessType });
      if (state.lastPayload !== payload) { state.requestId = this.newRequestId('project-number'); state.lastPayload = payload; }
      try {
        const r = await this.fetchJSON('/api/project-number-requests', { method: 'POST', body: JSON.stringify({ ...JSON.parse(payload), requestId: state.requestId }) });
        if (r.status === 'CONFIRMED') {
          state.result = r.result;
          await this.loadProjectNumbers();
        } else {
          state.preview = r.preview;
          state.confirmationToken = r.confirmationToken;
        }
      } catch (e) { state.error = e.message; } finally { state.saving = false; }
    },
    async confirmProjectNumber() {
      const state = this.projectNumbers;
      if (state.saving || !state.confirmationToken) return;
      state.saving = true; state.error = '';
      try {
        state.result = await this.fetchJSON('/api/project-number-requests/' + encodeURIComponent(state.confirmationToken) + '/confirm', { method: 'POST', body: '{}' });
        state.preview = null; state.confirmationToken = '';
        await this.loadProjectNumbers();
      } catch (e) { state.error = e.message; } finally { state.saving = false; }
    },
    iconStyle(name) { return {'--icon': 'url("/icons/ant/' + name + '.svg")'}; },
    iconFor(name) {
      const group = this.workspaceGroups.find(g => g.items.includes(name));
      return ({'全部功能':'appstore','早会待办':'calendar','商业漏斗':'funnel-plot','销售分析':'bar-chart','通知运维':'bell','新建立项':'plus','确认中心':'audit'})[name] || (group && group.icon) || 'appstore';
    },

    has(section) { return this.focus.includes(section); },
    fmtDate(s) { return s ? String(s).slice(0, 10) : '—'; },
    fmtTime(s) { return s ? new Date(s).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '—'; },
    bucketCn(b) { return { overdue: '逾期', dueToday: '今天到期', dueTomorrow: '明天到期' }[b] || b; },
    statusCn(s) { return { TODO: '待接单', IN_PROGRESS: '进行中', BLOCKED: '阻塞', IN_REVIEW: '待验收', DONE: '已完成', CANCELLED: '已取消' }[s] || s; },
    showToast(msg) { this.toast = msg; setTimeout(() => (this.toast = null), 3500); },
    activeWebAssistantActorUid() {
      return String(this.userid || this.me?.userid || '').trim();
    },
    rotateAppRequestEpoch() {
      appRequestEpoch += 1;
      try { appRequestAbortController?.abort(); } catch { /* already stopped */ }
      appRequestAbortController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
    },
    invalidateWebAssistantState() {
      try { webAssistantAbortController?.abort(); } catch { /* already stopped */ }
      webAssistantAbortController = null;
      this.webAssistant.authEpoch = Number(this.webAssistant.authEpoch || 0) + 1;
      this.webAssistant.open = false;
      this.webAssistant.conversationId = '';
      this.webAssistant.conversationActorUid = '';
      this.webAssistant.restoring = false;
      this.webAssistant.recoveredRunId = '';
      this.webAssistant.polling = false;
      this.webAssistant.messages = [];
      this.webAssistant.text = '';
      this.webAssistant.sending = false;
      this.webAssistant.error = '';
      this.webAssistant.retry = null;
      this.webAssistant.lastIntentText = '';
      this.webAssistant.activeRun = { id: '', status: '', cancelling: false };
      try { document.body.classList.remove('xiaoxin-open'); } catch { /* document is absent in unit tests */ }
    },
    adoptWebAssistantActor(uid) {
      const actorUid = String(uid || '').trim();
      if (this.webAssistant.conversationActorUid === actorUid) return;
      this.rotateAppRequestEpoch();
      this.invalidateWebAssistantState();
      if (!actorUid) return;
      this.webAssistant.conversationActorUid = actorUid;
    },
    handleAuthenticationLost() {
      this.rotateAppRequestEpoch();
      this.loggedIn = false;
      this.userid = '';
      this.me = null;
      this.loginPassword = '';
      this.loginShowPassword = false;
      this.invalidateWebAssistantState();
    },
    async fetchJSON(path, opts) {
      const requestEpoch = appRequestEpoch;
      const headers = {};
      if (opts && opts.body) headers['Content-Type'] = 'application/json';
      let r;
      try {
        r = await fetch(path, {
          ...(opts || {}),
          headers,
          credentials: 'same-origin',
          signal: composeAbortSignal(opts?.signal),
        });
      } catch (error) {
        if (requestEpoch !== appRequestEpoch || error?.name === 'AbortError') {
          throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
        }
        throw error;
      }
      if (requestEpoch !== appRequestEpoch) {
        throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
      }
      let j = {};
      try {
        j = await r.json();
      } catch (error) {
        if (requestEpoch !== appRequestEpoch || error?.name === 'AbortError') {
          throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
        }
      }
      if (requestEpoch !== appRequestEpoch) {
        throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
      }
      const responseActorUid = String(j?.actorUserid || '').trim();
      const expectedActorUid = this.activeWebAssistantActorUid();
      if (
        responseActorUid
        && expectedActorUid
        && responseActorUid !== expectedActorUid
      ) {
        this.handleAuthenticationLost();
        throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
      }
      if (r.status === 401 && requestEpoch === appRequestEpoch) {
        this.handleAuthenticationLost();
        throw new Error('未登录');
      }
      if (!r.ok) {
        const error = new Error(j.message || j.error || (path + ' HTTP ' + r.status));
        error.status = r.status;
        error.code = j.code || j.error || '';
        error.payload = j;
        throw error;
      }
      return j;
    },
    async loadLogin() {
      const params = new URLSearchParams(location.search);
      const authError = params.get('authError');
      if (authError) {
        this.loginErr = ({
          HANDOFF_INVALID: '控制台登录票据无效，请回到机器人重新发送“控制台”。',
          HANDOFF_USED: '控制台登录票据已使用，请回到机器人重新发送“控制台”。',
          HANDOFF_EXPIRED: '控制台登录票据已过期，请回到机器人重新发送“控制台”。',
          ACCOUNT_NOT_ENABLED: '该账号当前不可登录，请联系管理员。',
        })[authError] || '登录信息已失效，请重新登录。';
      }
      try { this.accounts = await (await fetch('/api/accounts')).json(); } catch { this.accounts = []; }
      try { const s = await (await fetch('/api/oauth/status')).json(); this.oauthConfigured = Boolean(s.configured); } catch { this.oauthConfigured = false; }
      if (this.accounts.length) this.loginId = this.accounts[0].userid;
    },
    safePostLoginPath() {
      const raw = new URLSearchParams(location.search).get('returnTo');
      if (!raw) return '';
      try {
        const target = new URL(raw, location.origin);
        if (target.origin !== location.origin) return '';
        if (!['/workspace-v2', '/m/workspace-v2'].includes(target.pathname)) return '';
        return target.pathname + target.search + target.hash;
      } catch {
        return '';
      }
    },
    finishLoginNavigation() {
      const target = this.safePostLoginPath();
      if (target) {
        window.location.replace(target);
        return true;
      }
      return false;
    },
    async doEmailLogin() {
      this.loginErr = '';
      if (!this.loginEmail.trim() || !this.loginPassword) {
        this.loginErr = '请输入企业邮箱和密码';
        return;
      }
      this.emailLoggingIn = true;
      try {
        const r = await fetch('/api/login/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ email: this.loginEmail.trim(), password: this.loginPassword }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          this.loginErr = j.message || ({
            NO_USER: '该邮箱未开通密码登录',
            BAD_PASSWORD: '邮箱或密码错误',
            EMAIL_NOT_REGISTERED: '企业邮箱未绑定已认证人员',
            ACCOUNT_NOT_ENABLED: '该账号当前不可登录',
            TOO_MANY_ATTEMPTS: '登录尝试过多，请稍后再试',
          })[j.error] || ('登录失败 ' + r.status);
          return;
        }
        this.loginPassword = '';
        this.loginShowPassword = false;
        this.loggedIn = true;
        if (this.finishLoginNavigation()) return;
        await this.load();
      } catch (e) {
        this.loginErr = e.message;
      } finally {
        this.emailLoggingIn = false;
      }
    },
    async doLogin() {
      this.loginErr = '';
      try {
        const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ userid: this.loginId }) });
        const j = await r.json();
        if (!r.ok) { this.loginErr = j.error || ('登录失败 ' + r.status); return; }
        this.loggedIn = true;
        if (this.finishLoginNavigation()) return;
        await this.load();
      } catch (e) { this.loginErr = e.message; }
    },
    async doLogout() {
      if (this.logoutPending) return;
      this.logoutPending = true;
      try {
        const response = await fetch('/api/logout', {
          method: 'POST',
          credentials: 'same-origin',
        });
        if (!response.ok) throw new Error('退出请求失败');
        this.handleAuthenticationLost();
        try {
          window.location.replace('/');
        } catch {
          // The in-memory state is already cleared if navigation is unavailable.
        }
      } catch (error) {
        this.showToast('退出未完成：' + (error.message || '请重试'));
      } finally {
        this.logoutPending = false;
      }
    },
    async load() {
      this.loading = true; this.error = null; this.scopeNotice = '';
      try {
        const nextMe = await this.fetchJSON('/api/me');
        const nextUid = String(nextMe.userid || '').trim();
        this.adoptWebAssistantActor(nextUid);
        this.me = nextMe;
        this.userid = nextUid;
        this.loggedIn = true;
        this.ensureWebAssistantConversation();
        await this.restoreWebAssistantRun();
        const releaseFull = !(this.me.release && this.me.release.full === false);
        const wb = await this.fetchJSON('/api/workbench');
        this.wb = wb;
        this.projects = wb.projects || [];
        this.tasks = wb.tasks || [];
        this.decisions = wb.decisions || [];
        const [opps, org, tw, ext] = await Promise.all([
          this.fetchJSON('/api/opportunities'), this.fetchJSON('/api/org'),
          this.fetchJSON('/api/taskwork'),
          releaseFull ? this.fetchJSON('/api/extensions').catch(() => []) : Promise.resolve([]),
        ]);
        this.opps = opps; this.org = org.roles; this.taskwork = tw; this.extensions = ext;
        if (this.linkedModule && this.nav.includes(this.linkedModule)) this.view = this.linkedModule;
        if (this.linkedDraft) {
          this.view = '确认中心';
          await this.loadChangeDrafts();
          await this.openChangeDraft(this.linkedDraft);
        }
        if (this.linkedExtension && this.nav.includes('延期审批')) {
          try {
            const record = await this.fetchJSON('/api/extensions/' + this.linkedExtension);
            this.view = '延期审批';
            this.detail = { kind: 'extension', record };
          } catch (error) {
            this.detail = { kind: 'extensionError', message: error.message };
          }
        }
        if (this.nav.includes('财务台账')) this.loadFinance && this.loadFinance();
        if (this.nav.includes('知识库')) this.kbLoadDocs && this.kbLoadDocs();
        if (this.nav.includes('人事/资产')) this.loadHrAssets && this.loadHrAssets();
        if (this.nav.includes('规则发布')) this.loadRules && this.loadRules();
        if (this.nav.includes('客户档案')) this.loadCustomers && this.loadCustomers();
        if (this.nav.includes('合同管理')) this.loadContractDesk && this.loadContractDesk();
        if (this.nav.includes('早会待办')) { this.loadMyActions && this.loadMyActions(); }
        // 今日工作是首版导航的一部分，发布范围裁剪后也必须独立加载。
        if (this.nav.includes('工作总览')) this.loadAssistantToday && this.loadAssistantToday();
      } catch (e) {
        const message = String(e && e.message || '');
        const releaseScope = e && (e.code === 'FEATURE_DISABLED' || e.status === 410);
        if (e?.code === 'STALE_AUTH_REQUEST') {
          return;
        } else if (message === '未登录') {
          this.loggedIn = false;
          await this.loadLogin();
        } else if (releaseScope || /^当前版本开放/.test(message)) {
          this.scopeNotice = '当前工作区已聚焦首版能力：线索、客户、商机、合同、项目与机器人。其他功能将按计划陆续开放。';
        } else {
          this.error = message || '工作台数据暂时无法读取';
        }
      } finally { this.loading = false; }
    },
    switchUser() { this.load(); },
    goKpi(kind) { this.view = kind === 'decisions' ? '待我决策' : kind === 'tasks' ? '我的任务' : '项目全景'; },
    // ===== 工作总览：项目健康派生 + 待处理跳转 + 任务页加载 =====
    // 三档派生：阻塞(FIELD_TEST/REVIEW/近期逾期) > 关注(COLLECTING/PROPOSAL/REQUOTING/近期到期) > 正常
    healthOf(p) {
      if (!p) return 'normal';
      const code = p.stageCode;
      const overdue = p.deliveryDate && new Date(p.deliveryDate) < new Date();
      const blockCodes = ['FIELD_TEST', 'REVIEW'];
      const watchCodes = ['COLLECTING', 'PROPOSAL', 'REQUOTING', 'REQ_COLLECTING'];
      if (blockCodes.includes(code) || overdue) return 'block';
      // 关注：收集/方案/重报价阶段，或 14 天内到期
      if (watchCodes.includes(code)) return 'watch';
      if (p.deliveryDate) {
        const days = (new Date(p.deliveryDate) - new Date()) / 86400000;
        if (days >= 0 && days <= 14) return 'watch';
      }
      return 'normal';
    },
    healthCn(c) { return { normal: '正常', watch: '关注', block: '阻塞' }[c] || '正常'; },
    healthClass(c) { return { normal: 't-ok', watch: 't-warn', block: 't-danger' }[c] || 't-info'; },
    // 点击「今天需要你处理」项 → 复用 openTask / openDecision
    openNeedItem(it) {
      if (!it) return;
      if (it.type === 'decision') this.openDecision(it.payload);
      else this.openTask(it.payload);
    },
    // 项目健康下钻：切到项目全景（保持现有页）
    goProjectHealth() { this.view = '项目全景'; },
    // 任务页数据（/api/taskwork），四态包装
    async loadTaskList() {
      const s = this.taskListOpen;
      s.loading = true; s.error = null; s.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/taskwork');
        const items = Array.isArray(r) ? r : ((r && r.items) || []);
        s.items = items; s.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else s.error = e.message;
      } finally { s.loading = false; }
    },

    async act(taskId, action, payload) {
      try {
        const r = await this.fetchJSON('/api/tasks/' + encodeURIComponent(taskId) + '/' + action, { method: 'POST', body: JSON.stringify(payload || {}) });
        if (r.ok === false) { this.showToast('失败：' + (r.message || r.code)); return; }
        this.showToast('已' + ({ accept: '接单', progress: '记录进展', submit: '提交', review: '验收', extension: '申请延期' }[action] || '办理') + (r.actionNo ? (' · 动作 ' + r.actionNo) : ''));
        await this.load();
        if (this.detail && this.detail.kind === 'task') { try { const t = await this.fetchJSON('/api/taskwork/' + encodeURIComponent(taskId)); this.detail = { kind: 'task', t }; } catch {} }
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async doSubmit(t) { if (!this.form.evidence) return this.showToast('请填写交付证据'); await this.act(t.task_id, 'submit', { evidence: this.form.evidence }); this.form.evidence = ''; },
    async doDecide(ext, approve) {
      const note = approve ? '' : window.prompt('请填写退回原因')?.trim();
      if (!approve && !note) return;
      try {
        const r = await this.fetchJSON('/api/extensions/' + encodeURIComponent(ext.id) + '/decision', { method: 'POST', body: JSON.stringify({ approve, note }) });
        if (r.ok === false) { this.showToast('失败：' + (r.message || r.code)); return; }
        this.showToast(approve ? '已批准延期' : '已驳回延期'); await this.load();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async openTask(t) {
      const id = t.task_id || t.id;
      try { const full = await this.fetchJSON('/api/taskwork/' + encodeURIComponent(id)); this.detail = { kind: 'task', t: full }; }
      catch { this.detail = { kind: 'task', t }; }
    },
    async openProject(id) {
      try { const p = await this.fetchJSON('/api/projects/' + encodeURIComponent(id)); this.detail = { kind: 'project', p }; }
      catch (e) { this.detail = { kind: 'project', p: { name: '加载失败', number: e.message, owners: {} } }; }
      if (this.releaseFull) {
        // 合同状态条 + 实施门禁（按契约四态，接口未合并则显示错误）
        this.openProjContract(id);
        // §10 阶段责任（项目）
        this.loadStageResponsibility('project', id);
      }
    },
    openDecision(d) { this.detail = { kind: 'decision', d }; },
    // ================= §10 阶段责任与交接 =================
    hoRequestId() { return 'ho-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10); },
    hoStatusCn(s) {
      return ({
        PENDING_ACCEPT: '待接收', PENDING_APPROVAL: '待批准', ACCEPTED: '已接收',
        REJECTED: '已退回', CANCELLED: '已取消', COMMITTING: '提交中', ACTIVE: '已生效',
        PENDING_COMMIT: '待提交', VERIFYING: '核对中', PARTIAL: '部分成功', STALE: '已失效',
        APPROVED: '已批准', FAILED: '失败', UNKNOWN: '结果待核查',
      })[s] || (s || '—');
    },
    hoStatusClass(s) {
      if (s === 'ACTIVE' || s === 'ACCEPTED' || s === 'APPROVED') return 't-ok';
      if (s === 'PENDING_ACCEPT' || s === 'PENDING_APPROVAL' || s === 'COMMITTING' || s === 'PENDING_COMMIT' || s === 'VERIFYING') return 't-warn';
      if (s === 'REJECTED' || s === 'FAILED' || s === 'STALE') return 't-danger';
      return 't-info';
    },
    // 详情打开后加载阶段责任（objectType: opportunity/project）
    async loadStageResponsibility(objectType, objectId) {
      if (!this.releaseFull) {
        this.stageResp = { loading: false, error: null, forbidden: false, partial: false, loaded: false, objectType, objectId, data: null };
        return;
      }
      const s = this.stageResp;
      this.stageResp = { loading: true, error: null, forbidden: false, partial: false, loaded: false, objectType, objectId, data: null };
      if (!objectType || !objectId) { this.stageResp.loading = false; return; }
      try {
        const r = await this.fetchJSON('/api/stage-responsibility?objectType=' + encodeURIComponent(objectType) + '&objectId=' + encodeURIComponent(objectId));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.stageResp.forbidden = true;
          else this.stageResp.error = r.message || r.code || '加载失败';
        } else {
          this.stageResp.data = r || null;
          this.stageResp.partial = !!(r && r.partial);
        }
        this.stageResp.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.stageResp.forbidden = true;
        else this.stageResp.error = String(e.message || '加载失败');
        this.stageResp.loaded = true;
      } finally { this.stageResp.loading = false; }
    },
    // 批量取责任（看板/列表卡片主办标签）——后端未就绪时静默占位不报错打断页面
    async loadStageRespBatch(objectType) {
      const b = this.stageRespBatch;
      if (!this.releaseFull) {
        b.loading = false;
        b.error = null;
        b.loaded = false;
        return;
      }
      if (b.loading) return;
      b.loading = true; b.error = null;
      try {
        const ids = (objectType === 'project' ? this.projects : this.opps).map((o) => o && o.id).filter(Boolean);
        const list = [];
        // 逐条取（接口为单对象；批量无契约，采用轻量并发，失败静默）
        const slice = ids.slice(0, 60);
        const results = await Promise.all(slice.map(async (id) => {
          try {
            const r = await this.fetchJSON('/api/stage-responsibility?objectType=' + encodeURIComponent(objectType) + '&objectId=' + encodeURIComponent(id));
            if (r && r.ok !== false) return { objectId: id, currentOwner: r.currentOwner || null, longTermOwner: r.longTermOwner || null, stage: r.stage, stageName: r.stageName, pendingHandoff: r.pendingHandoff || null };
          } catch { return null; }
          return null;
        }));
        results.forEach((x) => { if (x) list.push(x); });
        if (objectType === 'project') b.project = list; else b.opp = list;
        b.loaded = list.length > 0;
        this.hydrateBoardOwnersFromBatch(objectType);
      } catch (e) { b.error = String(e.message || '责任批量加载失败'); }
      finally { b.loading = false; }
    },
    // 把批量责任回填到 opps / projects 的 currentOwnerName/stageOwnerName 字段（供卡片显示兜底）
    hydrateBoardOwnersFromBatch(objectType) {
      const list = objectType === 'project' ? this.stageRespBatch.project : this.stageRespBatch.opp;
      const map = {};
      list.forEach((it) => { if (it && it.objectId) map[it.objectId] = it; });
      const arr = objectType === 'project' ? (this.projects || []) : (this.opps || []);
      arr.forEach((o) => {
        if (!o || !o.id) return;
        const it = map[o.id];
        if (!it) return;
        const co = it.currentOwner;
        o.currentOwnerName = (co && (co.name || co.userid)) || o.currentOwnerName || '';
        o.stageOwnerName = o.currentOwnerName;
        o.hasPendingHandoff = !!it.pendingHandoff;
      });
      if (objectType !== 'project') { if (this.kanban) this.kanban.items = this.opps; }
    },
    // 卡片主办标签（列表接口优先 ownerName/stageOwnerName；兜底占位）
    oppStageOwnerLabel(o) {
      if (!o) return '—';
      return o.stageOwnerName || o.currentOwnerName || '—';
    },
    oppMaintainLabel(o) {
      if (!o) return '—';
      return o.maintenanceOwnerName || o.ownerName || '—';
    },
    // 看板筛选应用（结合 boardFilter + responsibility 数据）
    boardFiltered(list) {
      const me = this.me || {};
      const myId = me.userid || this.userid || '';
      const myName = me.name || '';
      const map = this.oppRespMap;
      const mode = this.boardFilter.mode;
      return (list || []).filter((o) => {
        if (!o || this.isCrmTestOpportunity(o)) return false;
        if (mode === 'all') return true;
        const resp = map[o.id] || null;
        const cur = (resp && resp.currentOwner) || null;
        const lt = (resp && resp.longTermOwner) || null;
        const curId = cur && cur.userid, curName = cur && cur.name;
        const ltId = lt && lt.userid, ltName = lt && lt.name;
        if (mode === 'maintain') {
          // 我维护的：长期主维护或商机 ownerName 命中
          if (ltId && ltId === myId) return true;
          if (ltName && myName && ltName === myName) return true;
          if (!resp && ((o.maintenanceOwnerName && o.maintenanceOwnerName === myName) || (o.ownerName && o.ownerName === myName))) return true;
          return false;
        }
        if (mode === 'host') {
          // 我当前主办的：当前主办命中
          if (curId && curId === myId) return true;
          if (curName && myName && curName === myName) return true;
          return false;
        }
        if (mode === 'incoming') {
          // 待我接收：pendingHandoff 的 toUserid 命中
          const ph = resp && resp.pendingHandoff;
          if (!ph) return false;
          return (ph.toUserid && ph.toUserid === myId) || (ph.toName && myName && ph.toName === myName);
        }
        return true;
      });
    },
    // 打开发起交接表单（objectType/objectId/objectName/sourceStage 从当前上下文取）
    openHandoffForm(ctx) {
      const me = this.me || {};
      const f = this.handoffForm;
      const d = this.stageRespData || {};
      const cur = d.currentOwner || {};
      this.handoffForm = {
        open: true, loading: false, error: null, forbidden: false, previewing: false, previewError: null,
        objectType: ctx.objectType, objectId: ctx.objectId, objectName: ctx.objectName || '', sourceStage: ctx.sourceStage || d.stage || '',
        fromUserid: cur.userid || me.userid || this.userid || '', fromName: cur.name || me.name || '',
        sourceRevision: (d.revision != null ? d.revision : ctx.revision != null ? ctx.revision : null),
        expectedAssignmentRevision: (d.revision != null ? d.revision : ctx.revision != null ? ctx.revision : null),
        requestId: this.hoRequestId(),
        toStage: ctx.toStage || '', candidateUserid: '', candidateName: '', candidateChangedReason: '',
        preview: null, checklistDone: {}, taskDecisions: {}, result: null, submitting: false, err: '',
        payload: { result: '', materials: '', nextStep: '', dueSuggestion: '', openTasks: '', risks: '' },
      };
      // 若是拖拽发起交接，先提示来源
      if (ctx.fromDrag && ctx.toStage) this.showToast('拖拽=发起交接，不直接移动；请选择接收人提交交接');
      // 若已带目标阶段（拖拽），自动拉取候选/清单
      if (this.handoffForm.toStage) this.previewHandoff();
    },
    closeHandoffForm() {
      if (this.handoffForm.submitting) return;
      this.handoffForm = { open: false, loading: false, error: null, forbidden: false, previewing: false, previewError: null, objectType: '', objectId: '', objectName: '', sourceStage: '', fromUserid: '', fromName: '', sourceRevision: null, expectedAssignmentRevision: null, requestId: '', toStage: '', candidateUserid: '', candidateName: '', candidateChangedReason: '', preview: null, checklistDone: {}, taskDecisions: {}, result: null, submitting: false, err: '', payload: { result: '', materials: '', nextStep: '', dueSuggestion: '', openTasks: '', risks: '' } };
    },
    handoffStageLabel(code) { return this.stageCn(code) || code || '—'; },
    // 遗留任务展示（兼容数组/JSON字符串/纯文本）
    hoTasksText(v) {
      if (v == null || v === '') return '';
      if (Array.isArray(v)) return v.map((t) => (typeof t === 'string' ? t : `${t.title || t.taskId || t.id || ''}（${({ keep: '留原人', move: '移交', cancel: '取消' })[t.decision] || '待定'}）`)).join('；');
      if (typeof v === 'object') return v.title || v.taskId || JSON.stringify(v);
      return String(v);
    },
    // preview：候选接收人 / 清单 / 遗留任务 / 是否需批准 / 截止建议
    async previewHandoff() {
      const f = this.handoffForm;
      if (!f.toStage) { this.showToast('请选择目标阶段'); return; }
      if (f.toStage === f.sourceStage) { this.showToast('目标阶段不能与源阶段相同'); return; }
      f.previewing = true; f.previewError = null;
      try {
        const body = { objectType: f.objectType, objectId: f.objectId, toStage: f.toStage };
        if (f.candidateUserid) body.candidateUserid = f.candidateUserid;
        const r = await this.fetchJSON('/api/stage-handoffs/preview', { method: 'POST', body: JSON.stringify(body) });
        if (r && r.ok === false) { f.previewError = r.message || r.code || '预览失败'; return; }
        f.preview = r || null;
        // 默认选第一个候选
        const cands = (r && Array.isArray(r.candidates)) ? r.candidates : [];
        if (cands.length) {
          const pick = cands.find((c) => c.userid === f.candidateUserid) || cands[0];
          f.candidateUserid = pick.userid || ''; f.candidateName = pick.name || '';
        }
        if (r && r.dueAt && !f.payload.dueSuggestion) f.payload.dueSuggestion = String(r.dueAt).slice(0, 10);
        // 默认遗留任务：各自留原人
        const tasks = (r && Array.isArray(r.affectedTasks)) ? r.affectedTasks : [];
        const dec = {};
        tasks.forEach((t) => { dec[t.taskId || t.id] = 'keep'; });
        f.taskDecisions = dec;
      } catch (e) {
        const msg = String(e.message || '');
        if (/403|FORBIDDEN|权限/.test(msg)) f.previewError = '无权限发起交接（403）';
        else f.previewError = '预览失败：' + msg;
      } finally { f.previewing = false; }
    },
    pickHandoffCandidate(c) {
      const f = this.handoffForm;
      if (!c) return;
      if (f.candidateUserid && f.candidateUserid !== c.userid) f.candidateChangedReason = f.candidateChangedReason || '';
      f.candidateUserid = c.userid || ''; f.candidateName = c.name || '';
    },
    setTaskDecision(tid, val) { this.handoffForm.taskDecisions[tid] = val; },
    toggleChecklist(key) { const c = this.handoffForm.checklistDone; c[key] = !c[key]; },
    checklistFilled() {
      // 资料清单自检：required 全部勾选；missing 项视为仍需补齐（不允许假通过）
      const req = this.handoffRequired; const done = this.handoffForm.checklistDone; const missing = this.handoffMissing;
      if (missing.length) return false;
      return req.every((k) => done[k]);
    },
    // 提交交接
    async submitHandoff() {
      const f = this.handoffForm;
      if (f.submitting || f.result) return;
      if (!f.toStage) return this.showToast('请选择目标阶段');
      if (!f.candidateUserid && !f.candidateName) return this.showToast('请选择接收人');
      if (this.handoffMissing.length) return this.showToast('资料检查清单仍有缺失项，请先补齐');
      if (!f.payload.result.trim()) return this.showToast('请填写交接结果/当前进展');
      f.submitting = true; f.err = '';
      try {
        // 遗留任务决策 → 写入 payload.openTasks（结构化）
        const taskList = this.handoffAffectedTasks.map((t) => ({ taskId: t.taskId || t.id, title: t.title || '', decision: f.taskDecisions[t.taskId || t.id] || 'keep' }));
        const body = {
          objectType: f.objectType,
          objectId: f.objectId,
          toStage: f.toStage,
          toUserid: f.candidateUserid || f.candidateName,
          fromUserid: f.fromUserid || undefined,
          handoffPayload: {
            result: f.payload.result,
            materials: f.payload.materials,
            nextStep: f.payload.nextStep,
            dueSuggestion: f.payload.dueSuggestion,
            openTasks: taskList.length ? taskList : (f.payload.openTasks || []),
            risks: f.payload.risks,
          },
          sourceRevision: f.sourceRevision,
          expectedAssignmentRevision: f.expectedAssignmentRevision,
          requestId: f.requestId || this.hoRequestId(),
        };
        if (f.candidateChangedReason) body.handoffPayload.candidateChangedReason = f.candidateChangedReason;
        const r = await this.fetchJSON('/api/stage-handoffs', { method: 'POST', body: JSON.stringify(body) });
        if (r && r.ok === false) { f.err = r.message || r.code || '提交失败'; this.showToast('提交失败：' + f.err); return; }
        f.result = { handoffId: (r && r.handoffId) || '', status: (r && r.status) || '' };
        const st = f.result.status;
        if (st === 'PENDING_ACCEPT') this.showToast('交接已发起，等待' + (f.candidateName || '接收人') + '接收');
        else if (st === 'PENDING_APPROVAL') this.showToast('交接已发起，需批准后由接收人接收');
        else this.showToast('交接已提交（状态：' + this.hoStatusCn(st) + '）');
        // 刷新详情责任与看板
        await this.loadStageResponsibility(f.objectType, f.objectId);
        if (f.objectType === 'opportunity' && this.oppDetail.id === f.objectId) { /* 详情卡刷新即读 stageResp */ }
        if (this.kanban.loaded) this.loadStageRespBatch('opportunity');
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE|CONFLICT|冲突/.test(msg)) { f.err = '版本冲突（409）：责任已被他人更新，请刷新后重试'; this.showToast(f.err); await this.loadStageResponsibility(f.objectType, f.objectId); }
        else if (/403|FORBIDDEN|权限/.test(msg)) { f.err = '无权限发起交接（403）'; this.showToast(f.err); }
        else { f.err = '提交失败：' + msg; this.showToast(f.err); }
      } finally { f.submitting = false; }
    },
    // 交接接收详情（确认中心 stage_handoff 待办）
    openHandoffRecv(id, seed) {
      this.handoffRecv = { open: true, loading: true, error: null, forbidden: false, id, data: seed || null, acceptedTerms: false, reason: '', saving: false, err: '', requestId: this.hoRequestId(), confirmResult: null };
      this.loadHandoffRecv(id);
    },
    async loadHandoffRecv(id) {
      const h = this.handoffRecv;
      // 列表卡片已带部分字段，先保留；GET 单条接口若不存在(404)则沿用 seed，不当作致命错误
      h.loading = true; h.error = null; h.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/stage-handoffs/' + encodeURIComponent(id));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') { h.forbidden = true; }
          else if (!h.data) h.error = r.message || r.code || '加载失败';
        } else {
          h.data = (r && (r.handoff || r)) || h.data || null;
        }
      } catch (e) {
        const msg = String(e.message || '');
        if (msg === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(msg)) h.forbidden = true;
        else if (/404|NOT_FOUND|未找到/.test(msg)) { /* 单条接口未提供，沿用列表卡片数据 */ }
        else if (!h.data) h.error = msg;
        // 有 seed 数据时不覆盖为空
      } finally { h.loading = false; }
    },
    closeHandoffRecv() { if (this.handoffRecv.saving) return; this.handoffRecv = { open: false, loading: false, error: null, forbidden: false, id: null, data: null, acceptedTerms: false, reason: '', saving: false, err: '', requestId: '', confirmResult: null }; },
    async acceptHandoff() {
      const h = this.handoffRecv;
      if (!h.data || h.saving) return;
      if (!h.acceptedTerms) return this.showToast('请先勾选“已阅读交接内容并接受条款”');
      h.saving = true; h.err = ''; h.confirmResult = null;
      try {
        const r = await this.fetchJSON('/api/stage-handoffs/' + encodeURIComponent(h.id) + '/accept', { method: 'POST', body: JSON.stringify({ acceptedTerms: true, revision: h.data.revision, requestId: h.requestId || this.hoRequestId() }) });
        if (r && r.ok === false) { h.err = r.message || r.code || '接受失败'; this.showToast(h.err); return; }
        let status = (r && r.status) || '';
        h.confirmResult = { status, nextStatus: status, msg: '已接受交接' };
        // 若进入 COMMITTING，再 POST commit 推进到 ACTIVE/待提交/核对中真实状态
        if (status === 'COMMITTING') {
          h.confirmResult.msg = '已接受，正在提交生效…';
          try {
            const rc = await this.fetchJSON('/api/stage-handoffs/' + encodeURIComponent(h.id) + '/commit', { method: 'POST', body: JSON.stringify({ requestId: this.hoRequestId() }) });
            if (rc && rc.ok === false) { h.confirmResult.msg = '已接受，提交未完成：' + (rc.message || rc.code); }
            else { status = (rc && rc.status) || status; h.confirmResult.status = status; h.confirmResult.msg = '交接已生效（' + this.hoStatusCn(status) + '）'; }
          } catch (ce) {
            const cm = String(ce.message || '');
            if (/409|STALE|冲突/.test(cm)) h.confirmResult.msg = '已接受，提交冲突（409），请刷新查看最新状态';
            else h.confirmResult.msg = '已接受，提交未完成：' + cm;
          }
          h.confirmResult.nextStatus = status;
        }
        await this.loadHandoffRecv(h.id);
        await this.loadChangeDrafts();
        if (this.stageResp.data && this.stageResp.objectId) await this.loadStageResponsibility(this.stageResp.objectType, this.stageResp.objectId);
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE|冲突/.test(msg)) { h.err = '交接已变更（409），请刷新后重试'; await this.loadHandoffRecv(h.id); }
        else if (/403|FORBIDDEN|权限/.test(msg)) h.err = '无权限接收该交接（403）';
        else h.err = '接受失败：' + msg;
        this.showToast(h.err);
      } finally { h.saving = false; }
    },
    async rejectHandoff() {
      const h = this.handoffRecv;
      if (!h.data || h.saving) return;
      const reason = (h.reason || '').trim();
      if (!reason) return this.showToast('退回必须填写原因');
      h.saving = true; h.err = ''; h.confirmResult = null;
      try {
        const r = await this.fetchJSON('/api/stage-handoffs/' + encodeURIComponent(h.id) + '/reject', { method: 'POST', body: JSON.stringify({ reason }) });
        if (r && r.ok === false) { h.err = r.message || r.code || '退回失败'; this.showToast(h.err); return; }
        h.confirmResult = { status: (r && r.status) || 'REJECTED', nextStatus: (r && r.status) || 'REJECTED', msg: '已退回补充' };
        this.showToast('已退回，等待发起人补充');
        await this.loadHandoffRecv(h.id);
        await this.loadChangeDrafts();
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE|冲突/.test(msg)) { h.err = '交接已变更（409），请刷新后重试'; await this.loadHandoffRecv(h.id); }
        else h.err = '退回失败：' + msg;
        this.showToast(h.err);
      } finally { h.saving = false; }
    },
    // P38 阶段分工规则（只读）——尝试读接口，未就绪则显示说明
    async loadStageRules() {
      const s = this.stageRules;
      s.loading = true; s.error = null; s.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/rules/stage-assignments');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else if (r && Array.isArray(r.rows)) {
          s.rows = r.rows; s.source = r.source || ''; s.loaded = true;
        } else if (r && Array.isArray(r)) {
          s.rows = r; s.loaded = true;
        } else {
          s.error = '接口未就绪（无阶段分工规则数据）';
        }
      } catch (e) {
        const msg = String(e.message || '');
        if (/403|FORBIDDEN|权限/.test(msg)) s.forbidden = true;
        else s.error = '阶段分工规则接口未就绪：' + msg;
      } finally { s.loading = false; }
    },
    // ================= 项目合同状态条 + 启动实施（§9/§10 第四步）=================
    openProjContract(id) {
      const c = this.projContract;
      if (!this.releaseFull) {
        c.open = false;
        return;
      }
      c.open = true; c.projectId = id; c.error = null; c.forbidden = false;
      c.startMsg = ''; c.startBlockers = [];
      c.createForm = { open: false, saving: false, err: '', contractNo: '', amountYuan: '', effectiveFrom: '', effectiveTo: '', noExpiry: false, evidence: '', attachmentId: '', doVerify: true };
      c.requestId = 'start-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      this.loadProjectContracts(id);
      this.loadProjectGate(id);
      this.loadProjectExecution(id);
    },
    async loadProjectContracts(id) {
      const s = this.projContract.contracts;
      s.loading = true; s.error = null; s.forbidden = false; s.loaded = false;
      try {
        const r = await this.fetchJSON('/api/projects/' + encodeURIComponent(id) + '/contracts');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else {
          s.items = (r && Array.isArray(r.contracts)) ? r.contracts : (Array.isArray(r) ? r : []);
        }
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else if (/404|NOT_FOUND/.test(String(e.message || ''))) s.error = '合同接口未就绪（404），暂不能读取合同列表';
        else s.error = e.message;
      } finally { s.loading = false; s.loaded = true; }
    },
    async loadProjectGate(id) {
      const s = this.projContract.gate;
      s.loading = true; s.error = null; s.forbidden = false; s.loaded = false; s.data = null;
      try {
        const r = await this.fetchJSON('/api/projects/' + encodeURIComponent(id) + '/implementation-gate');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else { s.data = r || null; }
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else if (/404|NOT_FOUND/.test(String(e.message || ''))) s.error = '实施门禁接口未就绪（404），暂不能判断可启动';
        else s.error = e.message;
      } finally { s.loading = false; s.loaded = true; }
    },
    async loadProjectExecution(id) {
      const s = this.projContract.execution;
      s.loading = true; s.error = null; s.forbidden = false; s.data = null;
      try {
        const r = await this.fetchJSON('/api/projects/' + encodeURIComponent(id) + '/execution');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else { s.data = r || null; }
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else s.error = e.message; // 记录但不阻塞（姿态：以门禁为准）
      } finally { s.loading = false; }
    },
    closeProjContract() { if (this.projContract.starting) return; this.projContract.open = false; },
    contractStatusCn(s) {
      return ({ ACTIVE: '有效', VERIFIED: '已核验', DRAFT: '草稿', PENDING_REVIEW: '待审核', LEGACY_UNVERIFIED: '历史未核验', REJECTED: '已驳回', VOIDED: '已作废', EXPIRED: '已过期' })[s] || (s || '未知');
    },
    contractStatusClass(s) {
      return ({ ACTIVE: 't-ok', VERIFIED: 't-ok', DRAFT: 't-info', PENDING_REVIEW: 't-warn', LEGACY_UNVERIFIED: 't-danger', REJECTED: 't-danger', VOIDED: 't-danger', EXPIRED: 't-danger' })[s] || 't-info';
    },
    // 门禁补齐：按 blocker.code 给对应补齐入口说明
    blockerHint(code) {
      return ({ NO_CONTRACT: '补录合同并核验', CONTRACT_UNVERIFIED: '核验合同生效证据', CONTRACT_EXPIRED: '补录续签合同', ALREADY_RUNNING: '无需重复启动' })[code] || '按提示补齐后重试';
    },
    openCreateContract() { this.projContract.createForm.open = true; this.projContract.createForm.err = ''; },
    closeCreateContract() { if (this.projContract.createForm.saving) return; this.projContract.createForm.open = false; },
    // 补合同：POST /projects/:id/contracts（草稿）→ 可选 POST /contracts/:id/verify
    async submitCreateContract() {
      const id = this.projContract.projectId;
      const f = this.projContract.createForm;
      if (!id) return;
      if (!f.contractNo || !String(f.contractNo).trim()) { f.err = '请填写合同编号'; return; }
      if (f.saving) return;
      f.saving = true; f.err = '';
      try {
        const body = { contractNo: String(f.contractNo).trim() };
        if (f.amountYuan !== '' && f.amountYuan != null) body.amountFen = Math.round(Number(f.amountYuan) * 100);
        if (f.effectiveFrom) body.effectiveFrom = f.effectiveFrom;
        if (f.effectiveTo) body.effectiveTo = f.effectiveTo;
        if (f.noExpiry) body.noExpiry = true;
        const r = await this.fetchJSON('/api/projects/' + encodeURIComponent(id) + '/contracts', { method: 'POST', body: JSON.stringify(body) });
        if (r && r.ok === false) { f.err = r.message || r.code || '创建合同失败'; return; }
        const contractId = r && (r.id || r.contractId || (r.contract && r.contract.id));
        // 可选核验
        if (f.doVerify && contractId && f.evidence) {
          try {
            const vr = await this.fetchJSON('/api/contracts/' + encodeURIComponent(contractId) + '/verify', {
              method: 'POST',
              body: JSON.stringify({ evidence: f.evidence, attachmentId: f.attachmentId || undefined, effectiveFrom: f.effectiveFrom || undefined, effectiveTo: f.effectiveTo || undefined, noExpiry: !!f.noExpiry }),
            });
            if (vr && vr.ok === false) {
              this.showToast('合同已创建，但核验未通过：' + (vr.message || vr.code) + '（请补证据后重试核验）');
            } else {
              this.showToast('合同已创建并提交核验');
            }
          } catch (ve) {
            this.showToast('合同已创建，但核验失败：' + ve.message + '（未假装核验成功）');
          }
        } else {
          this.showToast('合同已创建' + (f.doVerify && !f.evidence ? '（未填证据，未核验）' : ''));
        }
        f.open = false;
        await this.loadProjectContracts(id);
        await this.loadProjectGate(id);
      } catch (e) {
        const msg = String(e.message || '');
        if (/404|NOT_FOUND/.test(msg)) f.err = '合同创建接口未就绪（404），暂不能补合同';
        else f.err = '创建失败：' + msg;
      } finally { f.saving = false; }
    },
    // 核验已有合同
    async verifyContract(contract) {
      const cid = contract && (contract.id || contract.contractId);
      if (!cid) return;
      const evidence = window.prompt('请输入核验证据（如合同扫描件编号/生效凭证）')?.trim();
      if (!evidence) return;
      try {
        const vr = await this.fetchJSON('/api/contracts/' + encodeURIComponent(cid) + '/verify', {
          method: 'POST', body: JSON.stringify({ evidence, effectiveFrom: contract.effectiveFrom || undefined, effectiveTo: contract.effectiveTo || undefined, noExpiry: !!contract.noExpiry }),
        });
        if (vr && vr.ok === false) { this.showToast('核验失败：' + (vr.message || vr.code)); return; }
        this.showToast('合同已核验');
        await this.loadProjectContracts(this.projContract.projectId);
        await this.loadProjectGate(this.projContract.projectId);
      } catch (e) { this.showToast('核验失败：' + e.message); }
    },
    // 启动实施：门禁 allowed 才可点；409/失败明确显示原因（不假装成功）
    async startImplementation() {
      const id = this.projContract.projectId;
      const g = this.projContract.gate.data;
      const c = this.projContract;
      if (!id) return;
      if (c.starting) return;
      if (!g || !g.allowed) { this.showToast('门禁未放行：' + ((this.projContract.gate.data && this.projContract.gate.data.blockers) || []).map((b) => b.message || b.code).join('；') || '请先补合同/核验'); return; }
      const contractId = g.contractId || (c.contracts.items.find((x) => x.verificationStatus === 'VERIFIED') || {}).id;
      if (!contractId) { this.showToast('缺少已核验合同，无法启动'); return; }
      if (!c.requestId) c.requestId = 'start-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      c.starting = true; c.startMsg = ''; c.startBlockers = [];
      try {
        const r = await this.fetchJSON('/api/projects/' + encodeURIComponent(id) + '/start-implementation', {
          method: 'POST', body: JSON.stringify({ requestId: c.requestId, expectedRevision: (g.projectRevision != null ? g.projectRevision : g.revision), contractId }),
        });
        if (r && r.ok === false) {
          if (r.code === 'BLOCKED' || Array.isArray(r.blockers)) {
            c.startBlockers = r.blockers || [];
            this.showToast('启动被拒绝（门禁）：' + c.startBlockers.map((b) => b.message || b.code).join('；'));
          } else {
            c.startMsg = r.message || r.code || '启动失败';
            this.showToast('启动失败：' + c.startMsg);
          }
          return;
        }
        const status = (r && r.status) || 'RUNNING';
        c.startMsg = '已启动实施（' + status + '）';
        this.showToast('已启动实施 · ' + status);
        // 刷新门禁/执行状态
        await this.loadProjectGate(id);
        await this.loadProjectExecution(id);
        await this.loadProjectContracts(id);
      } catch (e) {
        const msg = String(e.message || '');
        if (/409/.test(msg)) { c.startMsg = '启动冲突（409）：门禁未通过或版本已变，请刷新后重试'; this.showToast('启动冲突（409）：门禁未通过或版本已变'); }
        else if (/404|NOT_FOUND/.test(msg)) { c.startMsg = '启动实施接口未就绪（404），暂不能启动'; this.showToast(c.startMsg); }
        else { c.startMsg = '启动失败：' + msg; this.showToast(c.startMsg); }
        try { await this.loadProjectGate(id); } catch { /* ignore */ }
      } finally { c.starting = false; }
    },
    async loadProposal(projectId) {
      try { this.propHist = await this.fetchJSON('/api/projects/' + encodeURIComponent(projectId) + '/proposals'); } catch (e) { this.showToast('读取方案版本失败：' + e.message); }
    },
    goSalesPage(view) {
      if (!view || !this.nav.includes(view)) return;
      this.view = view;
      if (view === '线索管理' && !this.oppBoard.loaded) this.loadOppBoard();
      if (view === '商机跟进' && !this.oppBoard.loaded) this.loadOppBoard();
      if (view === '合同管理' && !this.contractDesk.loaded) this.loadContractDesk();
    },
    openLead(item) {
      if (!item?.id) return;
      this.leadDesk.selectedId = String(item.id);
      return this.openOpp(item.id);
    },
    createLead() {
      this.view = '商机跟进';
      if (!this.newOpportunity.open) this.toggleNewOpportunity();
    },
    async loadContractDesk() {
      const state = this.contractDesk;
      state.loading = true;
      state.error = null;
      state.forbidden = false;
      try {
        const rows = await this.fetchJSON('/api/finance/contracts');
        state.items = Array.isArray(rows) ? rows : [];
        state.loaded = true;
        if (
          state.selectedId
          && !state.items.some((item) => String(item.id || '') === String(state.selectedId))
        ) {
          this.clearContractSelection();
        }
      } catch (error) {
        if (error?.message === '未登录') return;
        state.items = [];
        if (/403|FORBIDDEN|权限/.test(String(error?.message || ''))) {
          state.forbidden = true;
        } else {
          state.error = error?.message || '合同加载失败';
        }
      } finally {
        state.loading = false;
      }
    },
    clearContractSelection() {
      this.contractDesk.requestSeq = Number(this.contractDesk.requestSeq || 0) + 1;
      this.contractDesk.selectedId = '';
      this.contractDesk.detailLoading = false;
      this.contractDesk.detailError = '';
      this.contractDesk.summary = null;
      this.contractDesk.receivables = [];
      this.contractDesk.receipts = [];
      this.contractDesk.invoices = [];
      this.contractDesk.allocations = [];
    },
    async selectContract(contract) {
      if (!contract?.id) return;
      const state = this.contractDesk;
      const selectedId = String(contract.id);
      const requestSeq = Number(state.requestSeq || 0) + 1;
      state.requestSeq = requestSeq;
      state.selectedId = selectedId;
      state.detailLoading = true;
      state.detailError = '';
      state.summary = null;
      state.receivables = [];
      state.receipts = [];
      state.invoices = [];
      state.allocations = [];
      const id = encodeURIComponent(selectedId);
      const results = await Promise.allSettled([
        this.fetchJSON('/api/finance/summary?contractId=' + id),
        this.fetchJSON('/api/finance/receivables?contractId=' + id),
        this.fetchJSON('/api/finance/receipts?contractId=' + id),
        this.fetchJSON('/api/finance/invoices?contractId=' + id),
        this.fetchJSON('/api/finance/allocations?contractId=' + id),
      ]);
      if (state.requestSeq !== requestSeq || state.selectedId !== selectedId) return;
      const valueAt = (index, fallback) => (
        results[index].status === 'fulfilled'
          ? results[index].value
          : fallback
      );
      state.summary = valueAt(0, null);
      state.receivables = Array.isArray(valueAt(1, [])) ? valueAt(1, []) : [];
      state.receipts = Array.isArray(valueAt(2, [])) ? valueAt(2, []) : [];
      state.invoices = Array.isArray(valueAt(3, [])) ? valueAt(3, []) : [];
      state.allocations = Array.isArray(valueAt(4, [])) ? valueAt(4, []) : [];
      const failures = results
        .map((result, index) => ({ result, index }))
        .filter((item) => item.result.status === 'rejected');
      state.detailError = failures.length
        ? `部分合同明细读取失败（${failures.length}/5），当前内容可能不完整。`
        : '';
      state.detailLoading = false;
    },
    contractMoney(contract, field = 'amount_fen') {
      if (!contract) return '—';
      const fen = Number(contract[field]);
      return Number.isFinite(fen) ? this.yuan(fen) + ' 元' : '—';
    },
    contractState(contract) {
      return String(
        contract?.verification_status || contract?.status || 'UNKNOWN',
      ).toUpperCase();
    },
    contractStateLabel(contract) {
      return this.contractStatusCn(this.contractState(contract));
    },
    contractStateClass(contract) {
      return this.contractStatusClass(this.contractState(contract));
    },
    openContractFinancePage(contract) {
      if (!contract?.id) return;
      this.finSel = String(contract.id);
      this.view = '财务台账';
      this.loadFinance();
    },
    async loadFinance() {
      try {
        this.contracts = await this.fetchJSON('/api/finance/contracts');
        if (this.finSel) {
          this.finRecv = await this.fetchJSON('/api/finance/receivables?contractId=' + encodeURIComponent(this.finSel));
          this.finRcpt = await this.fetchJSON('/api/finance/receipts?contractId=' + encodeURIComponent(this.finSel));
          this.finSum = await this.fetchJSON('/api/finance/summary?contractId=' + encodeURIComponent(this.finSel));
        }
      } catch (e) { this.showToast('读取财务失败：' + e.message); }
    },
    async createContract() {
      const f = this.fin;
      if (!f.contractNo || !f.amountYuan) return this.showToast('合同号与金额必填');
      try {
        const r = await this.fetchJSON('/api/finance/contracts', { method: 'POST', body: JSON.stringify({ contractNo: f.contractNo, customer: f.customer, amountYuan: f.amountYuan, taxMode: f.taxMode }) });
        if (r.ok === false) return this.showToast('失败：' + (r.message || r.code));
        this.showToast(r.message); this.fin.contractNo = ''; this.fin.amountYuan = ''; await this.loadFinance();
        if (!this.finSel && this.contracts.length) this.finSel = this.contracts[0].id;
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async addReceivable() {
      const f = this.fin; if (!this.finSel) return this.showToast('请先选合同');
      try {
        const r = await this.fetchJSON('/api/finance/receivables', { method: 'POST', body: JSON.stringify({ contractId: this.finSel, seq: f.rcSeq || 1, amountYuan: f.rcAmount, dueDate: f.rcDue }) });
        if (r.ok === false) return this.showToast('失败：' + (r.message || r.code));
        this.showToast('已加应收节点'); await this.loadFinance();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async addReceipt() {
      const f = this.fin; if (!this.finSel) return this.showToast('请先选合同');
      try {
        const r = await this.fetchJSON('/api/finance/receipts', { method: 'POST', body: JSON.stringify({ contractId: this.finSel, amountYuan: f.rcptAmount, evidence: f.rcptEvidence }) });
        if (r.ok === false) return this.showToast('失败：' + (r.message || r.code));
        this.showToast('已确认到账'); await this.loadFinance();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async doAllocate() {
      const f = this.fin;
      if (!f.allocRcpt || !f.allocRecv || !f.allocAmount) return this.showToast('请选到账/应收并填金额');
      try {
        const r = await this.fetchJSON('/api/finance/allocations', { method: 'POST', body: JSON.stringify({ receiptId: f.allocRcpt, receivableId: f.allocRecv, amountYuan: f.allocAmount }) });
        if (r.ok === false) return this.showToast('失败：' + (r.message || r.code));
        this.showToast('已核销分配（应收状态：' + r.receivableStatus + '）'); await this.loadFinance();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    yuan(fen) { return (Number(fen || 0) / 100).toLocaleString(); },
    async kbSearch() {
      const q = this.kb.q; if (!q.trim()) return this.showToast('输入检索词');
      try { this.kb.hits = await this.fetchJSON('/api/kb/search?q=' + encodeURIComponent(q)); if (!this.kb.hits.length) this.showToast('未找到（或超出你的岗位权限）'); } catch (e) { this.showToast('检索失败：' + e.message); }
    },
    async kbLoadDocs() {
      try { this.kb.docs = await this.fetchJSON('/api/kb/docs'); } catch (e) { this.showToast('读取失败：' + e.message); }
    },
    async kbUpload() {
      const f = this.kb; if (!f.title || !f.text) return this.showToast('标题与正文必填');
      const roles = f.roles ? f.roles.split(/[,，\s]+/).filter(Boolean) : [];
      try {
        const r = await this.fetchJSON('/api/kb/docs', { method: 'POST', body: JSON.stringify({ category: f.category, title: f.title, version: f.version, text: f.text, roles }) });
        if (r.ok === false) return this.showToast('失败：' + (r.message || r.code));
        this.showToast(r.message); f.title = ''; f.text = ''; await this.kbLoadDocs();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async kbAct(id, action, reason) {
      try {
        const r = await this.fetchJSON('/api/kb/docs/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: JSON.stringify({ reason: reason || '' }) });
        if (r.ok === false) return this.showToast('失败：' + (r.message || r.code));
        this.showToast(r.message); await this.kbLoadDocs();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    kbPublish(id) { return this.kbAct(id, 'publish'); },
    kbReject(id) { const r = prompt('驳回原因（必填）：') || ''; if (!r.trim()) return this.showToast('需填原因'); return this.kbAct(id, 'reject', r); },
    kbRetract(id) { return this.kbAct(id, 'retract'); },
    async loadHrAssets() {
      try { this.hr.profiles = await this.fetchJSON('/api/hr/profiles'); this.hr.assets = await this.fetchJSON('/api/assets'); } catch (e) { this.showToast('读取失败：' + e.message); }
    },
    async loadNotifyOps() {
      if (!this.me || this.me.role !== 'admin') { this.notifyOps.rows = []; return; }
      this.notifyOps.loading = true; this.notifyOps.error = null;
      try { this.notifyOps.rows = await this.fetchJSON('/api/outbox'); }
      catch (e) { this.notifyOps.error = e.message; }
      finally { this.notifyOps.loading = false; }
    },
    async requeueNotify() {
      try {
        const r = await this.fetchJSON('/api/outbox/requeue', { method: 'POST', body: '{}' });
        this.notifyOps.requeueMsg = `扫描 ${r.scanned} 条失败，重置待发 ${r.requeued} 条，仍不可达 ${r.stillUnresolved} 条`;
        this.showToast(this.notifyOps.requeueMsg);
        await this.loadNotifyOps();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async loadRules() {
      if (!this.me || this.me.role !== 'admin') { this.rules.releases = []; return; }
      try { this.rules.releases = await this.fetchJSON('/api/rules/releases'); } catch { this.rules.releases = []; }
    },
    async ruleDraft() {
      if (!this.rules.text.trim()) return this.showToast('规则内容必填');
      try { const r = await this.fetchJSON('/api/rules/draft', { method: 'POST', body: JSON.stringify({ text: this.rules.text, reason: this.rules.reason }) }); if (r.ok === false) return this.showToast('失败：' + (r.message || r.code)); this.showToast(r.message); this.rules.text = ''; await this.loadRules(); } catch (e) { this.showToast('失败：' + e.message); }
    },
    async ruleTest(id) { try { const r = await this.fetchJSON('/api/rules/test', { method: 'POST', body: JSON.stringify({ id }) }); if (r && r.ok === false) return this.showToast('试验失败：' + (r.message || r.code)); this.showToast(r.message || (r.passed ? '隔离试验通过' : '隔离试验未通过')); if (!r.passed && r.checks) this.showToast(r.checks.filter(c => !c.pass).map(c => c.name).join('、')); await this.loadRules(); } catch (e) { this.showToast('失败：' + e.message); } },
    async rulePublish(id) { try { const r = await this.fetchJSON('/api/rules/publish', { method: 'POST', body: JSON.stringify({ id }) }); if (r.ok === false) return this.showToast('失败：' + (r.message || r.code)); this.showToast(r.message); await this.loadRules(); } catch (e) { this.showToast('失败：' + e.message); } },
    async ruleRollback(id) { try { const r = await this.fetchJSON('/api/rules/rollback', { method: 'POST', body: JSON.stringify({ id }) }); if (r.ok === false) return this.showToast('失败：' + (r.message || r.code)); this.showToast(r.message); await this.loadRules(); } catch (e) { this.showToast('失败：' + e.message); } },
    async createAsset() {
      const f = this.hr; if (!f.assetNo || !f.name) return this.showToast('资产编号与名称必填');
      try {
        const r = await this.fetchJSON('/api/assets', { method: 'POST', body: JSON.stringify({ assetNo: f.assetNo, name: f.name, category: f.category, valueYuan: f.valueYuan }) });
        if (r.ok === false) return this.showToast('失败：' + (r.message || r.code));
        this.showToast(r.message); f.assetNo = ''; f.name = ''; f.valueYuan = ''; await this.loadHrAssets();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async assetAct(id, action) {
      let toUser = null;
      if (action === 'checkout') { toUser = prompt('领用给（企微userid或姓名）：') || ''; if (!toUser.trim()) return; }
      try {
        const r = await this.fetchJSON('/api/assets/' + encodeURIComponent(id) + '/action', { method: 'POST', body: JSON.stringify({ action, toUser, confirm: true }) });
        if (r.ok === false) return this.showToast('失败：' + (r.message || r.code));
        this.showToast(r.message); await this.loadHrAssets();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async doSubmitProposal() {
      const f = this.prop;
      if (!f.projectSel) return this.showToast('请选择项目');
      const bom = f.bom ? f.bom.split('\n').filter(Boolean).map((l) => ({ name: l.trim() })) : [];
      try {
        const r = await this.fetchJSON('/api/projects/' + encodeURIComponent(f.projectSel) + '/proposals', { method: 'POST', body: JSON.stringify({ technicalSummary: f.technical, estimateSummary: f.estimate, bom, baselineVersion: 'req-v1', files: [] }) });
        if (r.ok === false) { this.showToast('失败：' + (r.message || r.code)); return; }
        this.showToast('已提交方案 V' + r.version); f.technical = ''; f.estimate = ''; f.bom = '';
        await this.loadProposal(f.projectSel); await this.load();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async doDecideProposal(decision) {
      const f = this.prop; const latest = this.propHist.latest;
      if (!latest) return this.showToast('没有可审核版本');
      let reason = '';
      if (decision === 'return') { reason = prompt('退回原因（必填）：') || ''; if (!reason.trim()) return this.showToast('退回必须填写原因'); }
      try {
        const r = await this.fetchJSON('/api/proposals/' + encodeURIComponent(f.projectSel), { method: 'POST', body: JSON.stringify({ version: latest.version, decision, reason }) });
        if (r.ok === false) { this.showToast('失败：' + (r.message || r.code)); return; }
        this.showToast(decision === 'approve' ? '已审核通过 V' + latest.version : '已退回 V' + latest.version);
        await this.loadProposal(f.projectSel); await this.load();
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    async submitIntake() {
      const f = this.intake;
      const miss = [];
      ['customer','businessType','workshop','requirement','source','deliveryDate'].forEach((k) => { if (!f[k]) miss.push(k); });
      if (!f.bw || !f.bt || !f.bc || !f.bf) miss.push('四负责人');
      if (miss.length) return this.showToast('缺项：' + miss.join('、'));
      try {
        const r = await this.fetchJSON('/api/intakes', { method: 'POST', body: JSON.stringify({
          customer: f.customer, businessType: f.businessType, workshop: f.workshop, requirement: f.requirement, source: f.source, deliveryDate: f.deliveryDate,
          draftId: 'web-' + Date.now(),
          owners: { business: f.bw, technical: f.bt, commerce: f.bc, finance: f.bf },
        }) });
        if (r.ok === false) { this.showToast('失败：' + (r.message || r.code)); return; }
        this.showToast(r.duplicate ? r.message : ('已立项 ' + r.projectNumber + ' 并派单给 ' + f.bt));
        this.intake = { customer: '', businessType: '工业视觉', workshop: '', requirement: '', source: '', deliveryDate: '', bw: '', bt: '', bc: '', bf: '' };
        await this.load(); this.view = '我的任务';
      } catch (e) { this.showToast('失败：' + e.message); }
    },
    // ================= 客户档案 / 拜访登记 =================
    todayStr() { return new Date().toISOString().slice(0, 10); },
    newRequestId() { return 'web-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10); },
    async loadCustomers() {
      this.cust.loading = true; this.cust.error = null; this.cust.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/customers?limit=' + this.cust.limit + '&offset=' + this.cust.offset);
        this.cust.items = (r && r.items) || [];
        this.cust.total = (r && r.total) || this.cust.items.length;
        this.cust.loaded = true;
        // 自动选中第一个客户，便于直接看到全貌
        if (this.cust.items.length && !this.custSel.id) this.openCustomer(this.cust.items[0].id);
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.cust.forbidden = true;
        else this.cust.error = e.message;
        this.cust.loaded = true;
      } finally { this.cust.loading = false; }
    },
    async openCustomer(id) {
      if (!id) return;
      this.custSel = { id, detail: null, loading: true, error: null, forbidden: false };
      this.contactSel = { id: null, contact: null, visits: [], total: 0, loading: false, error: null };
      try {
        const r = await this.fetchJSON('/api/customers/' + encodeURIComponent(id));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.custSel.forbidden = true;
          else this.custSel.error = r.message || r.code || '无权限或不存在';
          return;
        }
        this.custSel.detail = r;
        // 预选第一个抬头下的第一个联系人
        const ents = (r.entities || []).filter((e) => e.contacts && e.contacts.length);
        if (ents.length) this.openContact(ents[0], ents[0].contacts[0]);
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.custSel.forbidden = true;
        else this.custSel.error = e.message;
      } finally { this.custSel.loading = false; }
    },
    async openContact(entity, contact) {
      if (!contact) return;
      this.contactSel = { id: contact.id, contact, entity, visits: [], total: 0, loading: true, error: null };
      try {
        const r = await this.fetchJSON('/api/contacts/' + encodeURIComponent(contact.id) + '/visits?limit=50&offset=0');
        this.contactSel.visits = (r && r.items) || [];
        this.contactSel.total = (r && r.total) || this.contactSel.visits.length;
      } catch (e) {
        if (e.message === '未登录') return;
        this.contactSel.error = e.message;
      } finally { this.contactSel.loading = false; }
    },
    openVisitForm(entity, contact) {
      const ent = entity || (this.contactSel && this.contactSel.entity) || (this.visitEntityOpts && this.visitEntityOpts[0]) || null;
      const payload = { open: true, requestId: this.newRequestId(), entityId: ent ? ent.id : '', contactIds: contact ? [contact.id] : [], projectId: '', opportunityId: '', visitedAt: this.todayStr(), summary: '', nextAction: '', companyId: '', companyQuery: '', companyCands: [], companySearching: false, needStatus: '暂无具体需求', pname: '', ptitle: '' };
      this.visitForm = payload; this.visitErr = '';
    },
    async searchUnitCompany() {
      const q = (this.visitForm.companyQuery || '').trim();
      this.visitForm.companySearching = true;
      try {
        const r = await this.fetchJSON('/api/crm/companies?q=' + encodeURIComponent(q));
        this.visitForm.companyCands = (r && r.items) || [];
      } catch (e) { this.showToast('搜索单位失败：' + e.message); }
      finally { this.visitForm.companySearching = false; }
    },
    pickUnitCompany(c) { this.visitForm.companyId = c.id; this.visitForm.companyQuery = c.name; this.visitForm.companyCands = []; },
    async createUnitCompany() {
      const name = (this.visitForm.companyQuery || '').trim();
      if (!name) { this.showToast('请先填写单位名称'); return; }
      try {
        const r = await this.fetchJSON('/api/crm/companies', { method: 'POST', body: JSON.stringify({ name }) });
        if (r && r.ok === false) { this.showToast('新增单位失败：' + (r.message || r.code)); return; }
        this.pickUnitCompany({ id: r.id, name: r.name || name });
        this.showToast('已新增单位');
      } catch (e) { this.showToast('新增单位失败：' + e.message); }
    },
    closeVisitForm() { if (this.visitSaving) return; this.visitForm.open = false; this.visitErr = ''; },
    onVisitEntityChange() { this.visitForm.contactIds = []; },
    async submitVisit() {
      const f = this.visitForm;
      if (!f.summary || !String(f.summary).trim()) { this.visitErr = '沟通结果（概要）必填'; return; }
      const useCompany = !!f.companyId; // 普通单位（Twenty）路径
      if (!useCompany) {
        if (!f.contactIds || !f.contactIds.length) { this.visitErr = '请至少选择一个联系人（或改用“普通单位”记录）'; return; }
        if (!f.entityId) { this.visitErr = '请选择抬头（或改用“普通单位”记录）'; return; }
      }
      this.visitSaving = true; this.visitErr = '';
      try {
        if (useCompany) {
          const participants = (f.pname || f.ptitle || f.personId) ? [{ nameSnapshot: f.pname || '', titleSnapshot: f.ptitle || '', ...(f.personId ? { personId: f.personId } : {}) }] : [];
          const r = await this.fetchJSON('/api/crm/interactions', { method: 'POST', body: JSON.stringify({ companyId: f.companyId, interactionType: '拜访', occurredAt: f.visitedAt ? new Date(f.visitedAt + 'T09:00:00').toISOString() : new Date().toISOString(), summary: f.summary, needStatus: f.needStatus, nextAction: f.nextAction || undefined, participants, externalKey: f.requestId }) });
          if (r && r.ok === false) { this.visitErr = r.message || ('提交失败：' + (r.code || '未知')); return; }
          this.showToast('已记录走访（未创建商机）');
          this.visitForm.open = false;
          return;
        }
        const body = { requestId: f.requestId, entityId: f.entityId, contactIds: f.contactIds.slice(), visitedAt: f.visitedAt || this.todayStr(), summary: f.summary };
        if (f.projectId) body.projectId = f.projectId;
        if (f.opportunityId) body.opportunityId = f.opportunityId;
        if (f.nextAction && String(f.nextAction).trim()) body.nextAction = f.nextAction;
        const r = await this.fetchJSON('/api/visits', { method: 'POST', body: JSON.stringify(body) });
        if (r && r.ok === false) { this.visitErr = r.message || ('提交失败：' + (r.code || '未知错误')); return; }
        this.showToast('已登记拜访' + (r.visitId ? (' · ' + r.visitId) : ''));
        const savedContact = this.contactSel.contact;
        const savedEntity = this.contactSel.entity;
        this.visitForm.open = false;
        // 刷新当前联系人的拜访记录 + 客户抬头汇总
        if (savedContact) await this.openContact(savedEntity, savedContact);
        if (this.custSel.id) {
          try {
            const d = await this.fetchJSON('/api/customers/' + encodeURIComponent(this.custSel.id));
            if (d && d.ok !== false) this.custSel.detail = d;
          } catch {}
        }
      } catch (e) {
        this.visitErr = '提交失败：' + e.message;
      } finally { this.visitSaving = false; }
    },
    async openInteractionDetail(id) {
      this.crmDetail = { open: true, loading: true, item: null, error: null };
      try {
        const r = await this.fetchJSON('/api/crm/interactions/' + encodeURIComponent(id));
        this.crmDetail.item = (r && r.item) || null;
        if (!this.crmDetail.item) this.crmDetail.error = '记录不存在';
      } catch (e) { this.crmDetail.error = e.message; }
      finally { this.crmDetail.loading = false; }
    },
    closeInteractionDetail() { this.crmDetail.open = false; this.crmDetail.item = null; },
    // ================= 商机跟进看板 =================
    async loadCrmInteractions() {
      this.crmRel.loading = true;
      this.crmRel.error = null;
      this.crmUnits.loading = true;
      this.crmUnits.error = null;
      const interactionUrl = '/api/crm/interactions' + (this.crmFocus && this.crmFocus.companyId ? ('?companyId=' + encodeURIComponent(this.crmFocus.companyId)) : '');
      try {
        const [interactionResult, accountResult] = await Promise.allSettled([
          this.fetchJSON(interactionUrl),
          this.fetchJSON('/api/crm/accounts'),
        ]);
        if (accountResult.status === 'fulfilled') {
          const accounts = accountResult.value || {};
          const map = {};
          (accounts.items || []).forEach((c) => { map[c.id] = c.name; });
          this.crmRel.companyNameById = map;
          this.crmUnits.items = accounts.items || [];
          this.crmUnits.loaded = true;
        } else {
          this.crmUnits.error = accountResult.reason?.message || '客户单位读取失败';
        }
        if (interactionResult.status === 'fulfilled') {
          this.crmRel.items = ((interactionResult.value || {}).items || []).slice(0, 50);
          this.crmRel.loaded = true;
        } else {
          this.crmRel.items = [];
          this.crmRel.error = interactionResult.reason?.message || '关系动态读取失败';
        }
      } finally {
        this.crmRel.loading = false;
        this.crmUnits.loading = false;
      }
    },
    focusUnit(c) {
      this.crmFocus = { companyId: c.id, name: c.name };
      this.customerDeskTab = 'activity';
      this.loadCrmInteractions();
    },
    clearFocusUnit() {
      this.crmFocus = { companyId: '', name: '' };
      this.customerDeskTab = 'activity';
      this.loadCrmInteractions();
    },
    recordVisitForUnit(c) { this.openVisitForm(); this.visitForm.companyId = c.id; this.visitForm.companyQuery = c.name; },
    async openContacts(u) {
      this.crmContacts = { open: true, loading: true, companyId: u.id, companyName: u.name, items: [], error: '', form: { name: '', jobTitle: '' }, saving: false };
      await this.loadContacts();
    },
    closeContacts() { this.crmContacts.open = false; },
    async loadContacts() {
      this.crmContacts.loading = true; this.crmContacts.error = '';
      try { const r = await this.fetchJSON('/api/crm/people?companyId=' + encodeURIComponent(this.crmContacts.companyId)); this.crmContacts.items = (r && r.items) || []; }
      catch (e) { this.crmContacts.error = e.message; }
      finally { this.crmContacts.loading = false; }
    },
    async addContact() {
      const f = this.crmContacts.form;
      if (!f.name || !String(f.name).trim()) { this.showToast('请填写姓名/称呼'); return; }
      this.crmContacts.saving = true;
      try {
        const r = await this.fetchJSON('/api/crm/people', { method: 'POST', body: JSON.stringify({ name: f.name, jobTitle: f.jobTitle, companyId: this.crmContacts.companyId }) });
        if (r && r.ok === false) { this.showToast('添加失败：' + (r.message || r.code)); return; }
        this.crmContacts.form = { name: '', jobTitle: '' };
        await this.loadContacts();
        this.loadCrmInteractions();
        this.showToast('已添加联系人');
      } catch (e) { this.showToast('添加失败：' + e.message); }
      finally { this.crmContacts.saving = false; }
    },
    recordContact(p) {
      this.openVisitForm();
      this.visitForm.companyId = this.crmContacts.companyId;
      this.visitForm.companyQuery = this.crmContacts.companyName;
      this.visitForm.personId = p.id;
      this.visitForm.pname = p.name || '';
      this.visitForm.ptitle = p.jobTitle || '';
      this.crmContacts.open = false;
    },
    async openPersonDetail(p) {
      this.crmPerson = { open: true, loading: true, item: null, interactions: [], error: '' };
      try { const r = await this.fetchJSON('/api/crm/people/' + encodeURIComponent(p.id)); this.crmPerson.item = (r && r.person) || null; this.crmPerson.interactions = (r && r.interactions) || []; }
      catch (e) { this.crmPerson.error = e.message; }
      finally { this.crmPerson.loading = false; }
    },
    closePersonDetail() { this.crmPerson.open = false; },
    async loadOppBoard() {
      this.oppBoard.loading = true; this.oppBoard.error = null; this.oppBoard.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/opportunities');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.oppBoard.forbidden = true;
          else this.oppBoard.error = r.message || r.code || '加载失败';
        } else {
          this.opps = Array.isArray(r) ? r : ((r && r.items) || []);
          // 批量拉责任（卡片主办标签）；失败静默
          this.stageRespBatch.loaded = false;
          this.loadStageRespBatch('opportunity');
        }
        this.oppBoard.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.oppBoard.forbidden = true;
        else this.oppBoard.error = e.message;
        this.oppBoard.loaded = true;
      } finally { this.oppBoard.loading = false; }
    },
    async openOpp(id) {
      this.oppDetail = { open: true, loading: true, error: null, forbidden: false, id, data: null, toStage: '', saving: false, followupText: '', followupSaving: false, requestId: this.newRequestId ? this.newRequestId() : ('opp-' + Date.now()), rowFilter: '' };
      this.oppPeople.open = false; this.oppPeople.done = false; this.oppPeople.draftId = null; this.oppPeople.err = '';
      this.oppConvert = { open: false, loading: true, error: null, projectId: null, projectNumber: null, replayed: false, converting: false, msg: '' };
      this.loadOppConversion(id);
      this.loadOppProfile(id);
      this.loadStageResponsibility('opportunity', id);
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.oppDetail.forbidden = true;
          else this.oppDetail.error = r.message || r.code || '加载失败';
          return;
        }
        this.oppDetail.data = (r && r.opportunity) ? { opportunity: r.opportunity, history: r.history || [] } : r;
        const op = this.oppDetail.data.opportunity || {};
        this.oppDetail.toStage = op.stage || this.stageCodeOf(op) || '';
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.oppDetail.forbidden = true;
        else this.oppDetail.error = e.message;
      } finally { this.oppDetail.loading = false; }
    },
    closeOpp() { if (this.oppDetail.saving || this.oppDetail.followupSaving) return; this.oppDetail.open = false; },
    async changeOppStage() {
      const d = this.oppDetail;
      if (!d.data) return;
      const op = d.data.opportunity || {};
      if (!d.toStage || d.toStage === (op.stage || this.stageCodeOf(op))) { this.showToast('请选择不同的目标阶段'); return; }
      if (d.saving) return;
      d.saving = true;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(d.id) + '/stage', { method: 'POST', body: JSON.stringify({ toStage: d.toStage, requestId: d.requestId }) });
        if (r && r.ok === false) { this.showToast('失败：' + (r.message || r.code)); return; }
        this.showToast('阶段已更新为 ' + (STAGE_CN[d.toStage] || d.toStage));
        d.requestId = this.newRequestId ? this.newRequestId() : ('opp-' + Date.now());
        await this.loadOppBoard();
        await this.openOpp(d.id);
      } catch (e) { this.showToast('失败：' + e.message); }
      finally { d.saving = false; }
    },
    async submitFollowup() {
      const d = this.oppDetail;
      if (!d.data) return;
      const text = (d.followupText || '').trim();
      if (!text) { this.showToast('请填写跟进记录'); return; }
      if (d.followupSaving) return;
      d.followupSaving = true;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(d.id) + '/followup', { method: 'POST', body: JSON.stringify({ text, requestId: this.newRequestId ? this.newRequestId() : ('fu-' + Date.now()) }) });
        if (r && r.ok === false) { this.showToast('失败：' + (r.message || r.code)); return; }
        this.showToast('已添加跟进记录');
        d.followupText = '';
        await this.openOpp(d.id);
      } catch (e) { this.showToast('失败：' + e.message); }
      finally { d.followupSaving = false; }
    },
    oppAmountText(op) {
      if (!op) return '—';
      if (op.amountHidden) return '无权限';
      if (op.amountFen != null) return this.yuan(op.amountFen) + ' 元';
      if (op.amount != null && op.amount !== '') return op.amount;
      return '未填';
    },
    // ===== 商机 profile（七位编号/类别/负责人）四态加载 =====
    async loadOppProfile(id) {
      const s = this.oppProfile;
      s.loading = true; s.error = null; s.forbidden = false; s.loaded = false; s.data = null;
      if (!id) { s.loading = false; s.error = '缺少商机 id'; return; }
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id) + '/profile');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else {
          s.data = r || null;
        }
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else if (/404|NOT_FOUND/.test(String(e.message || ''))) { s.error = '接口未就绪（商机档案接口不可用），请稍后重试'; }
        else s.error = e.message;
      } finally { s.loading = false; s.loaded = true; }
    },
    // 打开人员调整表单（用 profile 当前值预填）
    openOppPeople() {
      const d = this.oppProfileData || {};
      const mo = d.maintenanceOwner || {};
      const dec = d.decisionOwner || {};
      const decId = (dec && typeof dec === 'object') ? (dec.userid || '') : '';
      const decName = (dec && typeof dec === 'object') ? (dec.name || '') : (typeof dec === 'string' ? dec : '');
      const collabs = Array.isArray(d.collaborators) ? d.collaborators : [];
      const p = this.oppPeople;
      p.open = true; p.err = ''; p.draftId = null; p.done = false;
      p.form = {
        maintenanceOwnerUserid: mo.userid || '', maintenanceOwnerName: mo.name || '',
        decisionOwnerUserid: decId, decisionOwnerName: decName,
        collaboratorUserids: collabs.map((c) => (c && (c.userid || c.id)) || '').filter(Boolean).join(','),
        collaboratorNames: collabs.map((c) => (c && (c.name || c.userid)) || '').filter(Boolean).join('、'),
      };
    },
    closeOppPeople() { if (this.oppPeople.saving) return; this.oppPeople.open = false; this.oppPeople.err = ''; },
    // 保存人员调整 → POST assignment-drafts → 得到 draftId（走草稿，不直接生效）
    async saveOppPeopleDraft() {
      const id = this.oppDetail.id;
      const f = this.oppPeople.form;
      if (!id) { this.oppPeople.err = '缺少商机 id'; return; }
      if (this.oppPeople.saving) return;
      const body = {};
      if (f.maintenanceOwnerUserid && f.maintenanceOwnerUserid.trim()) body.maintenanceOwnerUserid = f.maintenanceOwnerUserid.trim();
      if (f.decisionOwnerUserid && f.decisionOwnerUserid.trim()) body.decisionOwnerUserid = f.decisionOwnerUserid.trim();
      const collab = String(f.collaboratorUserids || '').split(',').map((x) => x.trim()).filter(Boolean);
      if (collab.length) body.collaboratorUserids = collab;
      if (!Object.keys(body).length) { this.oppPeople.err = '请至少修改一位负责人或协作人'; return; }
      this.oppPeople.saving = true; this.oppPeople.err = ''; this.oppPeople.done = false;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id) + '/assignment-drafts', { method: 'POST', body: JSON.stringify(body) });
        if (r && r.ok === false) { this.oppPeople.err = r.message || r.code || '生成草稿失败'; return; }
        const draftId = r && (r.draftId || r.id);
        if (!draftId) { this.oppPeople.err = '接口未返回 draftId（人员变更未生成待确认），请稍后重试'; return; }
        this.oppPeople.draftId = draftId;
        this.oppPeople.done = true;
        this.oppPeople.open = false;
        this.showToast('已生成待确认草稿，请到确认中心确认');
        if (!this.changeCenter.loaded) { await this.loadChangeDrafts(); }
      } catch (e) {
        const msg = String(e.message || '');
        if (/404|NOT_FOUND/.test(msg)) this.oppPeople.err = '人员调整草稿接口未就绪（404），暂不能生成待确认';
        else if (/409|STALE/.test(msg)) this.oppPeople.err = '人员已被他人调整（409），请刷新后重试';
        else this.oppPeople.err = '生成草稿失败：' + msg;
      } finally { this.oppPeople.saving = false; }
    },
    // 打开确认中心（从人员草稿提示跳转）
    goConfirmCenter() { this.oppPeople.open = false; this.view = '确认中心'; if (!this.changeCenter.loaded) this.loadChangeDrafts(); },
    // ================= 商业漏斗 =================
    async loadFunnel() {
      this.funnel.loaded = true;
      this.funnel.loading = true;
      await Promise.all([this.loadFunnelSnapshot(), this.loadFunnelCohort()]);
      this.funnel.loading = false;
    },
    async loadFunnelSnapshot() {
      this.funnel.loading = true; this.funnel.snapshotErr = null; this.funnel.snapshotForbidden = false;
      try {
        const r = await this.fetchJSON('/api/analytics/funnel?mode=snapshot');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.funnel.snapshotForbidden = true;
          else this.funnel.snapshotErr = r.message || r.code || '加载失败';
        } else this.funnel.snapshot = r;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.funnel.snapshotForbidden = true;
        else this.funnel.snapshotErr = e.message;
      } finally { this.funnel.loading = false; }
    },
    async loadFunnelCohort() {
      this.funnel.cohortLoading = true; this.funnel.cohortErr = null; this.funnel.cohortForbidden = false;
      const p = new URLSearchParams({ mode: 'cohort' });
      if (this.funnel.createdFrom) p.set('createdFrom', this.funnel.createdFrom);
      if (this.funnel.createdTo) p.set('createdTo', this.funnel.createdTo);
      if (this.funnel.observeDate) p.set('observeDate', this.funnel.observeDate);
      try {
        const r = await this.fetchJSON('/api/analytics/funnel?' + p.toString());
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.funnel.cohortForbidden = true;
          else this.funnel.cohortErr = r.message || r.code || '加载失败';
        } else this.funnel.cohort = r;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.funnel.cohortForbidden = true;
        else this.funnel.cohortErr = e.message;
      } finally { this.funnel.cohortLoading = false; }
    },
    funnelPickRow(stage) { this.funnel.selStage = (this.funnel.selStage === stage ? '' : stage); },
    // ================= 早会待办（V2 §5） =================
    meetingStatusCn(s) {
      return { PENDING_ASSIGN: '待分派', ASSIGNED: '已分派', LINKED: '已分派', CREATED: '已派发', FAILED: '失败可重试' }[s] || (s || '—');
    },
    meetingStatusClass(s) {
      if (s === 'PENDING_ASSIGN') return 't-warn';
      if (s === 'FAILED') return 't-danger';
      if (s === 'CREATED') return 't-ok';
      return 't-info';
    },
    meetingOwnerLabel(it) {
      return (it && it.ownerName) ? it.ownerName : '负责人未明确';
    },
    meetingDueLabel(it) {
      return (it && it.dueDate) ? this.fmtDate(it.dueDate) : '日期未明确';
    },
    async loadMeetings() {
      this.meetings.loading = true; this.meetings.error = null; this.meetings.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/meetings');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.meetings.forbidden = true;
          else this.meetings.error = r.message || r.code || '加载失败';
        } else {
          this.meetings.list = Array.isArray(r) ? r : ((r && r.items) || []);
          this.meetings.total = (r && r.total != null) ? r.total : this.meetings.list.length;
          // 自动选中第一场会议
          if (this.meetings.list.length && !this.meetings.selId) this.openMeeting(this.meetings.list[0].id);
          else if (this.meetings.list.length && this.meetings.selId && !this.meetings.list.some((m) => m.id === this.meetings.selId)) this.openMeeting(this.meetings.list[0].id);
        }
        this.meetings.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.meetings.forbidden = true;
        else this.meetings.error = e.message;
        this.meetings.loaded = true;
      } finally { this.meetings.loading = false; }
    },
    async openMeeting(id) {
      if (!id) return;
      this.meetings.selId = id;
      this.meetings.detailLoading = true; this.meetings.detailError = null; this.meetings.detailForbidden = false;
      this.meetings.detail = null; this.meetings.entryItems = []; this.meetings.assign = {};
      try {
        const r = await this.fetchJSON('/api/meetings/' + encodeURIComponent(id));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.meetings.detailForbidden = true;
          else this.meetings.detailError = r.message || r.code || '加载失败';
          return;
        }
        this.meetings.detail = (r && r.meeting) || null;
        this.meetings.entryItems = (r && r.items) || [];
        this.seedAssignForms();
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.meetings.detailForbidden = true;
        else this.meetings.detailError = e.message;
      } finally { this.meetings.detailLoading = false; }
    },
    seedAssignForms() {
      const next = {};
      (this.meetings.entryItems || []).forEach((it) => {
        next[it.id] = { ownerName: it.ownerName || '', dueDate: (it.dueDate ? String(it.dueDate).slice(0, 10) : ''), saving: false };
      });
      this.meetings.assign = next;
    },
    assignForm(it) {
      if (!this.meetings.assign[it.id]) {
        this.meetings.assign[it.id] = { ownerName: it.ownerName || '', dueDate: (it.dueDate ? String(it.dueDate).slice(0, 10) : ''), saving: false };
      }
      return this.meetings.assign[it.id];
    },
    isSaving(it) { const f = this.meetings.assign[it.id]; return !!(f && f.saving); },
    async assignItem(it, confirm) {
      const f = this.assignForm(it);
      if (confirm) {
        if (!f.ownerName || !String(f.ownerName).trim()) return this.showToast('请先补充负责人');
        if (!f.dueDate) return this.showToast('请先补充截止日期');
      }
      if (f.saving) return;
      f.saving = true;
      try {
        const body = { confirm: !!confirm };
        if (f.ownerName && String(f.ownerName).trim()) body.ownerName = String(f.ownerName).trim();
        if (f.dueDate) body.dueDate = f.dueDate;
        const r = await this.fetchJSON('/api/meeting-items/' + encodeURIComponent(it.id) + '/assign', { method: 'POST', body: JSON.stringify(body) });
        if (r && r.ok === false) { this.showToast('失败：' + (r.message || r.code)); return; }
        this.showToast(confirm ? ('已派发' + (r.taskId ? (' · 任务 ' + r.taskId) : '')) : '已记录（未派发）');
        await this.openMeeting(this.meetings.selId);
        this.myActions.loaded = false; this.loadMyActions();
      } catch (e) { this.showToast('失败：' + e.message); }
      finally { const cur = this.meetings.assign[it.id]; if (cur) cur.saving = false; }
    },
    retryItem(it) { return this.assignItem(it, true); },
    openMeetingForm() {
      this.meetings.formOpen = true; this.meetings.formErr = '';
      this.meetings.form = { bizDate: this.todayStr(), rawText: '', itemsText: '' };
    },
    closeMeetingForm() { if (this.meetings.formSaving) return; this.meetings.formOpen = false; this.meetings.formErr = ''; },
    async submitMeeting() {
      const f = this.meetings.form;
      if (!f.bizDate) { this.meetings.formErr = '请选择日期'; return; }
      if (!f.rawText || !String(f.rawText).trim()) { this.meetings.formErr = '请粘贴纪要正文'; return; }
      if (this.meetings.formSaving) return;
      this.meetings.formSaving = true; this.meetings.formErr = '';
      try {
        const body = { bizDate: f.bizDate, rawText: f.rawText };
        const lines = String(f.itemsText || '').split('\n').map((l) => l.trim()).filter(Boolean);
        if (lines.length) body.items = lines.map((text) => ({ text }));
        const r = await this.fetchJSON('/api/meetings', { method: 'POST', body: JSON.stringify(body) });
        if (r && r.ok === false) { this.meetings.formErr = r.message || ('提交失败：' + (r.code || '未知错误')); return; }
        if (r && r.duplicate) {
          this.showToast('已存在，未重复导入');
        } else {
          this.showToast('已导入早会纪要');
        }
        this.meetings.formOpen = false;
        this.meetings.loaded = false;
        await this.loadMeetings();
        if (r && r.meetingId && !r.duplicate) await this.openMeeting(r.meetingId);
      } catch (e) { this.meetings.formErr = '提交失败：' + e.message; }
      finally { this.meetings.formSaving = false; }
    },
    async loadMyActions() {
      this.myActions.loading = true; this.myActions.error = null; this.myActions.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/my-actions');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.myActions.forbidden = true;
          else this.myActions.error = r.message || r.code || '加载失败';
        } else {
          this.myActions.items = Array.isArray(r) ? r : ((r && r.items) || []);
        }
        this.myActions.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.myActions.forbidden = true;
        else this.myActions.error = e.message;
        this.myActions.loaded = true;
      } finally { this.myActions.loading = false; }
    },
    // ================= 客户看板（销售看板）=================
    stageCn(code) { return STAGE_CN[code] || code || '—'; },    stageCodeOf(o) {
      if (!o) return '';
      if (o.stage && STAGE_CN[o.stage]) return o.stage;
      return STAGE_CODE[o.stageName] || o.stage || '';
    },
    kanbanAmountText(o) {
      if (!o) return '—';
      if (o.amountHidden) return '金额无权限';
      if (o.amountFen != null) return this.yuan(o.amountFen) + ' 元';
      if (o.amount != null && o.amount !== '') return o.amount;
      return '未填';
    },
    async loadKanban() {
      const s = this.kanban;
      s.loading = true; s.error = null; s.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/opportunities');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else {
          s.items = Array.isArray(r) ? r : ((r && r.items) || []);
          this.opps = s.items; // 同步，供详情下拉/阶段名复用
          s.loaded = true;
          // 批量拉责任（卡片主办标签/筛选）；失败静默不影响看板
          this.stageRespBatch.loaded = false;
          this.loadStageRespBatch('opportunity');
        }
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else s.error = e.message;
        s.loaded = true;
      } finally { s.loading = false; }
    },
    // 拖拽：开始
    kanbanDragStart(o, fromStageCode, ev) {
      if (this.kanban.detail.saving) { ev && ev.preventDefault && ev.preventDefault(); return; }
      this.kanban.dragId = o.id;
      this.kanban.dragFrom = this.stageCodeOf(o);
      this.kanban.dragOver = '';
      try { ev && ev.dataTransfer && ev.dataTransfer.setData('text/plain', o.id); ev.dataTransfer.effectAllowed = 'move'; } catch {}
    },
    kanbanDragEnd() { this.kanban.dragOver = ''; /* 保留 dragId 以便回滚判定 */ },
    kanbanDragOver(code, ev) {
      if (!this.kanban.dragId) return;
      ev && ev.preventDefault && ev.preventDefault();
      this.kanban.dragOver = code;
    },
    kanbanDragLeave(code) { if (this.kanban.dragOver === code) this.kanban.dragOver = ''; },
    // 拖拽：放下 → 不直接改阶段，改为「发起交接」表单（提示“拖拽=发起交接，不直接移动”）
    async kanbanDrop(toStageCode) {
      const dragId = this.kanban.dragId;
      const fromStage = this.kanban.dragFrom;
      this.kanban.dragOver = '';
      if (!dragId) return;
      const target = STAGE_CN[toStageCode];
      if (!target) { this.kanban.dragId = null; return; }
      if (toStageCode === fromStage) { this.kanban.dragId = null; return; }
      // 找到被拖动卡片的名称
      const card = (this.kanban.items || []).find((o) => o && o.id === dragId) || (this.opps || []).find((o) => o && o.id === dragId) || {};
      // 先确保责任数据在手（用于表单初始化/权限判断）
      if (!this.stageResp.data || this.stageResp.objectId !== dragId) {
        await this.loadStageResponsibility('opportunity', dragId);
      }
      this.openHandoffForm({ objectType: 'opportunity', objectId: dragId, objectName: card.name || '', sourceStage: fromStage, toStage: toStageCode, fromDrag: true });
      this.kanban.dragId = null;
      this.kanban.dragFrom = '';
    },
    async openKanbanDetail(id) {
      const d = this.kanban.detail;
      this.kanban.detail = { open: true, loading: true, error: null, forbidden: false, id, opportunity: null, history: [], requestId: ('ka-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)), saving: false, lostReason: '', lostNote: '', reviving: false };
      this.oppConvert = { open: false, loading: true, error: null, projectId: null, projectNumber: null, replayed: false, converting: false, msg: '' };
      this.loadOppConversion(id);
      this.loadStageResponsibility('opportunity', id);
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.kanban.detail.forbidden = true;
          else this.kanban.detail.error = r.message || r.code || '加载失败';
          return;
        }
        this.kanban.detail.opportunity = (r && r.opportunity) || null;
        this.kanban.detail.history = (r && r.history) || [];
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) this.kanban.detail.forbidden = true;
        else this.kanban.detail.error = e.message;
      } finally { this.kanban.detail.loading = false; }
    },
    openKanbanHandoff() {
      const opportunity = this.kanbanDetailOp;
      const objectId = opportunity.id || this.kanban.detail.id;
      if (!objectId) return;
      const sourceStage = (this.stageRespData && this.stageRespData.stage)
        || opportunity.stage
        || this.stageCodeOf(opportunity);
      this.kanban.detail.open = false;
      this.openHandoffForm({
        objectType: 'opportunity',
        objectId,
        objectName: opportunity.name || '',
        sourceStage,
      });
    },
    closeKanbanDetail() { if (this.kanban.detail.saving || this.kanban.detail.reviving) return; this.kanban.detail.open = false; },
    async kanbanMarkLost() {
      const d = this.kanban.detail;
      if (!d.opportunity) return;
      if (!d.lostReason) { this.showToast('请选择丢单原因'); return; }
      if (d.saving) return;
      d.saving = true;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(d.id) + '/lost', { method: 'POST', body: JSON.stringify({ reason: d.lostReason, note: d.lostNote || '', lostDate: this.todayStr() }) });
        if (r && r.ok === false) { this.showToast('标记丢单失败：' + (r.message || r.code)); return; }
        this.showToast('已标记丢单');
        await this.loadKanban();
        await this.openKanbanDetail(d.id);
      } catch (e) {
        const msg = String(e.message || '');
        if (msg.includes('BAD_REASON')) this.showToast('丢单原因非法，请重选');
        else this.showToast('标记丢单失败：' + msg);
      } finally { d.saving = false; }
    },
    async kanbanRevive() {
      const d = this.kanban.detail;
      if (!d.opportunity) return;
      if (d.reviving) return;
      d.reviving = true;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(d.id) + '/revive', { method: 'POST', body: JSON.stringify({ note: '看板回捞' }) });
        if (r && r.ok === false) { this.showToast('回捞失败：' + (r.message || r.code)); return; }
        this.showToast('已回捞' + (r.restoreStage ? ('至「' + this.stageCn(r.restoreStage) + '」') : ''));
        await this.loadKanban();
        await this.openKanbanDetail(d.id);
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|NOT_LOST|流失状态/.test(msg)) this.showToast('该商机当前不是流失状态，无法回捞');
        else this.showToast('回捞失败：' + msg);
      } finally { d.reviving = false; }
    },
    // ================= 丢单复盘 =================
    async loadLostReview() {
      const s = this.lostReview;
      s.loading = true; s.error = null; s.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/analytics/lost-review');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else { s.data = r; }
        s.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else s.error = e.message;
        s.loaded = true;
      } finally { s.loading = false; }
    },
    lostAmountText(fen) {
      if (this.lostReviewHidden) return '—';
      if (fen == null) return '—';
      return this.yuan(fen) + ' 元';
    },
    lostRateText() {
      const d = this.lostReview.data;
      if (!d) return '—';
      if (d.noSample || d.closedLostRate == null) return '暂无样本';
      return (Math.round(d.closedLostRate * 1000) / 10) + '%';
    },
    // 对清单中某 LOST 商机补/改原因 → POST lost（幂等：已 LOST 时后端替换事件）
    async lostPatchReason(item) {
      const oppId = item.opportunityId;
      const reason = this.lostReview.patchReason[oppId];
      if (!reason) { this.showToast('请选择原因'); return; }
      if (this.lostReview.rejectingId) return;
      this.lostReview.rejectingId = oppId;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(oppId) + '/lost', { method: 'POST', body: JSON.stringify({ reason, note: '', lostDate: item.lostDate || this.todayStr() }) });
        if (r && r.ok === false) { this.showToast('补原因失败：' + (r.message || r.code)); return; }
        this.showToast('已更新丢单原因');
        await this.loadLostReview();
        await this.loadKanban();
      } catch (e) {
        const msg = String(e.message || '');
        if (msg.includes('BAD_REASON')) this.showToast('原因非法，请重选');
        else this.showToast('补原因失败：' + msg);
      } finally { this.lostReview.rejectingId = ''; }
    },
    async lostRevive(item) {
      const oppId = item.opportunityId;
      if (this.lostReview.reviveId) return;
      this.lostReview.reviveId = oppId;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(oppId) + '/revive', { method: 'POST', body: JSON.stringify({ note: '丢单复盘回捞' }) });
        if (r && r.ok === false) { this.showToast('回捞失败：' + (r.message || r.code)); return; }
        this.showToast('已回捞' + (r.restoreStage ? ('至「' + this.stageCn(r.restoreStage) + '」') : ''));
        await this.loadLostReview();
        await this.loadKanban();
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|NOT_LOST|流失状态/.test(msg)) this.showToast('该商机当前不是流失状态，无法回捞');
        else this.showToast('回捞失败：' + msg);
      } finally { this.lostReview.reviveId = ''; }
    },
    // ================= 销售分析 =================
    async loadSalesAnalytics() {
      this.salesAnalytics.loaded = true;
      await Promise.all([this.loadDealStats(), this.loadSilentWarning(), this.loadForecast()]);
    },
    async loadDealStats() {
      const s = this.salesAnalytics.deal;
      s.loading = true; s.error = null; s.forbidden = false;
      const p = new URLSearchParams();
      if (s.from) p.set('from', s.from);
      if (s.to) p.set('to', s.to);
      try {
        const r = await this.fetchJSON('/api/analytics/deal-stats' + (p.toString() ? ('?' + p.toString()) : ''));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else { s.data = r; }
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else s.error = e.message;
      } finally { s.loading = false; }
    },
    async loadSilentWarning() {
      const s = this.salesAnalytics.silent;
      s.loading = true; s.error = null; s.forbidden = false;
      const p = new URLSearchParams();
      if (s.thresholdDays) p.set('thresholdDays', String(s.thresholdDays));
      try {
        const r = await this.fetchJSON('/api/analytics/silent-warning' + (p.toString() ? ('?' + p.toString()) : ''));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else { s.data = r; }
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else s.error = e.message;
      } finally { s.loading = false; }
    },
    async loadForecast() {
      const s = this.salesAnalytics.forecast;
      s.loading = true; s.error = null; s.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/analytics/forecast');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else { s.data = r; }
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else s.error = e.message;
      } finally { s.loading = false; }
    },
    dealAmountOrDash(fen) {
      const d = this.salesAnalytics.deal.data;
      if (d && d.amountHidden) return '—';
      if (fen == null) return '—';
      return this.yuan(fen) + ' 元';
    },
    forecastAmountOrDash(fen) {
      const d = this.salesAnalytics.forecast.data;
      if (d && d.amountHidden) return '—';
      if (fen == null) return '—';
      return this.yuan(fen) + ' 元';
    },
    // ================= §9 确认中心（变更草稿）=================
    cdRequestId() { return 'cd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10); },
    cdStatusCn(s) {
      return {
        SUCCEEDED: '已完成', UNKNOWN: '结果待核查', READY: '待重新提交', COLLECTING: '草稿', EXPIRED: '已过期', DONE: '已完成',
        PENDING: '待确认', PENDING_CONFIRM: '待确认', CONFIRMED: '已确认', EXECUTING: '执行中',
        EXECUTED: '已执行', PARTIAL: '部分成功', FAILED: '执行失败', REJECTED: '已拒绝',
        CANCELLED: '已取消', STALE: '已失效', DRAFT: '草稿',
      }[s] || (s || '—');
    },
    cdStatusClass(s) {
      if (s === 'SUCCEEDED' || s === 'EXECUTED' || s === 'CONFIRMED') return 't-ok';
      if (s === 'PARTIAL') return 't-warn';
      if (s === 'FAILED' || s === 'REJECTED' || s === 'STALE') return 't-danger';
      if (s === 'CANCELLED') return 't-info';
      return 't-warn';
    },
    cdTargetLabel(d) {
      if (!d) return '—';
      return ({
        opportunity: '商机变更',
        opportunity_intake: '新增商机',
        opportunity_assignment: '商机人员调整',
        project: '项目变更',
        project_intake: '新增项目',
        meeting_item: '会议行动项',
        stage_handoff: '阶段交接',
        task: '任务变更',
        customer: '客户变更',
      })[d.targetType] || '业务变更';
    },
    cdSummaryText(value) {
      const text = String(value || '').trim();
      if (!text) return '待确认业务变更';
      if (this.isCrmTestText(text)) return '系统测试草稿 · 请勿确认';
      return text;
    },
    cdFieldLabel(field) {
      return ({
        businessType: '业务类型', categoryCode: '商机类别', customer: '客户',
        entityId: '客户关联', company: '客户单位', name: '商机名称', requirement: '客户需求',
        amount: '预计金额', amountYuan: '预计金额', closeDate: '预计成交日',
        source: '商机来源', contact: '联系人', region: '区域',
        maintenanceOwnerUserid: '主维护人', decisionOwnerUserid: '决策负责人',
        stage: '业务阶段', toStage: '目标阶段', createTask: '新增任务',
        ownerName: '任务负责人', ownerUserid: '任务负责人', dueDate: '截止日期',
        nextStep: '下一步', nextFollowupAt: '下次跟进', description: '说明',
      })[field] || '其他业务字段';
    },
    draftCategoryLabel(code) {
      return ({
        '01': '工业视觉',
        '02': 'SOP智能化',
        '03': '数据看板',
        '04': 'AGV与物流',
        '05': '智慧园区',
        '06': 'AI视觉',
      })[String(code || '')] || '已识别类别';
    },
    cdIsIdentifierField(field) {
      return ['entityId', 'id', 'targetId'].includes(field)
        || /(?:Userid|userId|_id)$/i.test(String(field || ''));
    },
    cdIsAmountField(field) { return /amount/i.test(String(field || '')); },
    cdIsDateField(field) { return /date/i.test(String(field || '')); },
    cdIsLongTextField(field) {
      return /requirement|description|nextStep|note/i.test(String(field || ''));
    },
    cdFieldOptions(field) {
      if (field === 'businessType') return this.draftBusinessTypes;
      if (field === 'categoryCode') return ['01', '02', '03', '04', '05', '06'];
      if (['stage', 'toStage'].includes(field)) return OPP_STAGES.map((item) => item.code);
      return [];
    },
    cdOptionLabel(field, value) {
      if (field === 'categoryCode') return this.draftCategoryLabel(value);
      if (['stage', 'toStage'].includes(field)) return this.stageCn(value) || value;
      return value;
    },
    cdPersonText(value) {
      const id = String(value || '');
      if (!id) return '未指定';
      const person = (this.draftPage.people || []).find((item) => item.userid === id);
      if (person?.name) return person.dept ? `${person.name}（${person.dept}）` : person.name;
      return '已指定人员';
    },
    cdTaskValue(value) { try { return JSON.parse(value || '{}'); } catch { return {}; } },
    cdValueText(field, value) {
      if (value == null || value === '') return '未填写';
      if (field === 'createTask') { const v = this.cdTaskValue(value); return `${v.text || '会议任务'} · ${v.ownerName || '未定负责人'} · ${v.dueDate || '未定日期'}`; }
      if (field === 'stage') return (OPP_STAGES.find(s => s.code === value) || {}).name || value;
      if (field === 'toStage') return this.stageCn(value) || value;
      if (field === 'entityId') return '已关联客户';
      if (/(?:Userid|userId|_id)$/i.test(String(field || ''))) return this.cdPersonText(value);
      if (field === 'categoryCode') return this.draftCategoryLabel(value);
      if (typeof value === 'object') return '结构化业务信息';
      const text = String(value).trim();
      if (this.isCrmTestText(text)) return '系统测试数据';
      if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(text) || /^lopp-/i.test(text)) return '已关联业务记录';
      return text;
    },
    cdImpactText(item) {
      const field = String((item && item.field) || '');
      if (field === 'createTask') return '确认后会在对应业务下创建一条任务，负责人与截止日期请在确认前核对。';
      if (field === 'stage' || field === 'toStage') return '确认后商机会进入新的业务阶段，后续责任也会按阶段规则衔接。';
      if (this.cdIsIdentifierField(field)) return '确认后只建立或调整系统关联，不会把内部对象编号写入业务备注。';
      if (/customer|company/i.test(field)) return '确认后会将该商机关联到已建档客户，便于后续联系人、走访和商机统一查看。';
      if (this.cdIsAmountField(field)) return '确认后预计金额会更新到商机；金额仅对有权限的人员显示。';
      if (this.cdIsDateField(field)) return '确认后会更新对应日期，用于后续跟进和提醒。';
      return `确认后“${this.cdFieldLabel(field)}”会按本次核对结果更新。`;
    },
    cdEditTask(field, key, value) {
      const v = this.cdTaskValue(this.changeCenter.detail.edits[field]);
      v[key] = value;
      if (key === 'ownerName') v.ownerUserid = null;
      this.changeCenter.detail.edits[field] = JSON.stringify(v);
    },
    // ==========================================================
    // C01 新增商机 · 手机轻表单（草稿补全页 #draft=<id>）
    // ==========================================================
    // —— 人员候选工具 ——
    filterPeople(q) {
      const kw = String(q || '').trim().toLowerCase();
      const list = this.draftPage.people || [];
      const matched = !kw ? list : list.filter((p) =>
        String(p.name || '').toLowerCase().includes(kw) || String(p.dept || '').toLowerCase().includes(kw));
      return matched.slice(0, 20);
    },
    personLabel(userid) {
      if (!userid) return '未指定';
      const p = (this.draftPage.people || []).find((x) => x.userid === userid);
      if (p) return p.dept ? `${p.name}（${p.dept}）` : p.name;
      return userid;
    },
    pickDraftOwner(role, p) {
      if (!p) return;
      if (role === 'maintenance') { this.draftPage.form.maintenanceOwnerUserid = p.userid; this.draftPage.ownerQuery.maintenance = ''; }
      else { this.draftPage.form.decisionOwnerUserid = p.userid; this.draftPage.ownerQuery.decision = ''; }
      this.draftPage.dirty = true;
    },
    clearDraftOwner(role) {
      if (role === 'maintenance') this.draftPage.form.maintenanceOwnerUserid = '';
      else this.draftPage.form.decisionOwnerUserid = '';
      this.draftPage.dirty = true;
    },
    onDraftFieldInput() { this.draftPage.dirty = true; },
    // —— 加载草稿 ——
    async loadDraftPeople() {
      const p = this.draftPage;
      if (p.peopleLoaded || p.peopleLoading) return;
      p.peopleLoading = true;
      try {
        const r = await this.fetchJSON('/api/people');
        p.people = (r && (r.people || r.items)) || [];
      } catch { p.people = []; }
      finally { p.peopleLoaded = true; p.peopleLoading = false; }
    },
    async loadDraftPage(draftId) {
      const p = this.draftPage;
      const id = String(draftId || '').trim();
      if (!id) return;
      this.draftPage = { ...p, open: true, id, loading: true, error: null, forbidden: false, stale: false, notFound: false,
        confirmResult: null, confirmSubmitted: false, requestId: '', step: 1, dirty: false };
      await Promise.all([this.reloadDraftPage(), this.loadDraftPeople()]);
    },
    // 从卡片/列表打开草稿补全页（写 hash 便于分享/刷新，随后打开）
    openDraftPage(draftId) {
      const id = String(draftId || '').trim();
      if (!id) return;
      try { if (!new RegExp('draft=' + id).test(location.hash)) history.pushState(null, '', '#draft=' + encodeURIComponent(id)); } catch { /* ignore */ }
      this.loadDraftPage(id);
    },
    async reloadDraftPage() {
      const p = this.draftPage;
      if (!p.id) return;
      p.loading = !!p.view ? p.loading : true; p.error = null; p.forbidden = false; p.notFound = false;
      try {
        const r = await this.fetchJSON('/api/opportunity-intakes/' + encodeURIComponent(p.id));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') p.forbidden = true;
          else if (r.code === 'NOT_FOUND') p.notFound = true;
          else p.error = r.message || r.code || '加载失败';
          return;
        }
        // 视图统一解析：优先 r.view；否则若 r 本身像视图（含 customer/businessType）则直接用
        const looksLikeView = (o) => o && typeof o === 'object' && ('customer' in o || 'businessType' in o || 'amountYuan' in o);
        let src = null;
        if (looksLikeView(r && r.view)) src = r.view;
        else if (looksLikeView(r)) src = r;
        if (src) p.view = src;
        p.revision = (r && r.revision != null) ? r.revision : (r && r.draft && r.draft.revision);
        p.status = (r && r.draftStatus) || (r && r.draft && r.draft.status) || p.status;
        p.missing = Array.isArray(r && r.missing) ? r.missing : [];
        p.pending = !!(r && r.pending);
        if (Array.isArray(r && r.people) && r.people.length) p.people = r.people;
        // 预填表单（已识别字段可改）
        const v = p.view || {};
        p.form = {
          customer: v.customer || '',
          entityId: v.entityId || '',
          businessType: v.businessType || '',
          contact: v.contact || '',
          source: v.source || '',
          amountYuan: (v.amountYuan == null || v.amountYuan === '') ? '' : String(v.amountYuan),
          closeDate: v.closeDate ? String(v.closeDate).slice(0, 10) : '',
          requirement: v.requirement || '',
          region: v.region || '',
          maintenanceOwnerUserid: v.maintenanceOwnerUserid || '',
          decisionOwnerUserid: v.decisionOwnerUserid || '',
        };
        p.dirty = false;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) p.forbidden = true;
        else if (/404|NOT_FOUND/.test(e.message)) p.notFound = true;
        else p.error = e.message;
      } finally { p.loading = false; }
    },
    // —— 步骤1：保存草稿（PATCH），成功进步骤2 ——
    async saveDraftAndNext() {
      const p = this.draftPage;
      if (p.saving || p.confirming) return;
      // 有未保存内容 → PATCH；否则直接进步骤2
      const body = {
        customer: p.form.customer, entityId: p.form.entityId || null, businessType: p.form.businessType,
        contact: p.form.contact, source: p.form.source,
        amountYuan: p.form.amountYuan === '' ? null : Number(p.form.amountYuan),
        closeDate: p.form.closeDate || null, requirement: p.form.requirement, region: p.form.region,
        maintenanceOwnerUserid: p.form.maintenanceOwnerUserid || null,
        decisionOwnerUserid: p.form.decisionOwnerUserid || null,
      };
      p.saving = true; p.stale = false; p.error = null;
      try {
        const r = await this.fetchJSON('/api/opportunity-intakes/' + encodeURIComponent(p.id), {
          method: 'PATCH', body: JSON.stringify(body),
        });
        if (r && r.ok === false) {
          if (r.code === 'STALE_REVISION') {
            p.stale = true;
            this.showToast('该项已有更新，请查看最新版本');
            await this.reloadDraftPage();
            return;
          }
          if (r.code === 'OWNER_UNVERIFIED') { this.showToast('所选人员未通过认证，请重新选择'); return; }
          this.showToast('保存失败：' + (r.message || r.code));
          return;
        }
        if (r.view) p.view = r.view;
        if (r.revision != null) p.revision = r.revision;
        if (Array.isArray(r.missing)) p.missing = r.missing;
        p.pending = !!r.pending;
        p.dirty = false;
        p.step = 2;
        this.showToast('已保存，版本 r' + (r.revision != null ? r.revision : '?'));
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE_REVISION|STALE/.test(msg)) {
          p.stale = true; this.showToast('该项已有更新，请查看最新版本'); await this.reloadDraftPage();
        } else this.showToast('保存失败：' + msg);
      } finally { p.saving = false; }
    },
    goDraftStep1() { this.draftPage.step = 1; },
    // —— 步骤2：确认建档（POST confirm，幂等 requestId）——
    async confirmDraftPage() {
      const p = this.draftPage;
      if (p.confirming || p.confirmSubmitted) return; // 提交中/已提交 → 不重复
      if (p.dirty) { this.showToast('有未保存的修改，请先保存'); return; }
      p.confirming = true; p.stale = false;
      if (!p.requestId) p.requestId = 'intake-web:' + p.id + ':' + Date.now();
      try {
        const r = await this.fetchJSON('/api/opportunity-intakes/' + encodeURIComponent(p.id) + '/confirm', {
          method: 'POST', body: JSON.stringify({ revision: p.revision, requestId: p.requestId }),
        });
        if (r && r.ok === false) {
          if (r.code === 'STALE_REVISION') {
            p.stale = true;
            this.showToast('该项已有更新，请查看最新版本');
            await this.reloadDraftPage();
            return;
          }
          // 失败保留草稿 + 可重试（换新 requestId 才可重试，但同号幂等由后端保证）
          this.showToast('确认失败：' + (r.message || r.code || '请重试'));
          return;
        }
        p.confirmSubmitted = true;
        p.confirmResult = {
          number: r.number, twentyId: r.twentyId || null, replayed: !!r.replayed,
          amountYuan: p.form.amountYuan,
          maintenanceOwnerUserid: p.form.maintenanceOwnerUserid,
        };
        this.showToast('已建档，编号 ' + (r.number || '—'));
        // 刷新确认中心列表（旧卡随 revision 失效）
        if (this.changeCenter.loaded) this.loadChangeDrafts().catch(() => {});
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE_REVISION|STALE/.test(msg)) { p.stale = true; this.showToast('该项已有更新，请查看最新版本'); await this.reloadDraftPage(); }
        else this.showToast('确认失败：' + msg + '（不再重复提交，可稍后重试）');
      } finally { p.confirming = false; }
    },
    // 建档成功后「查看商机」→ 进入商机详情
    viewDraftOpportunity() {
      const p = this.draftPage;
      const id = (p.confirmResult && (p.confirmResult.twentyId)) || (p.view && p.view.entityId) || null;
      this.closeDraftPage(true);
      if (id) { if (this.openOppDetail) this.openOppDetail(id); else this.view = '商机管理'; }
      else this.view = '商机管理';
    },
    closeDraftPage(force) {
      const p = this.draftPage;
      if (!force && p.dirty && (p.saving || p.confirming) === false) {
        if (!window.confirm('有未保存的修改，确定离开？')) return;
      }
      this.draftPage = { ...p, open: false, dirty: false };
      // 清理 hash（回到确认中心）
      try { if (/draft=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search); } catch { }
    },
    // 从 hash 解析 #draft=<id> 并打开（像 #view）
    openDraftFromHash() {
      let id = '';
      try { const m = String(location.hash || '').match(/draft=([^&]+)/); if (m) id = decodeURIComponent(m[1]); } catch { id = ''; }
      if (!id) return false;
      this.view = '确认中心';
      this.loadDraftPage(id);
      return true;
    },
    async loadChangeDrafts() {
      const c = this.changeCenter;
      c.loading = true; c.error = null; c.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/change-drafts');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') c.forbidden = true;
          else c.error = r.message || r.code || '加载失败';
        } else {
          c.list = {
            toConfirm: (r && r.toConfirm) || [],
            mine: (r && r.mine) || [],
            executed: (r && r.executed) || [],
          };
        }
        c.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) c.forbidden = true;
        else c.error = e.message;
        c.loaded = true;
      } finally { c.loading = false; }
    },
    async openChangeDraft(id) {
      const d = this.changeCenter.detail;
      this.changeCenter.detail = {
        open: true, loading: true, error: null, forbidden: false, stale: false,
        id, draft: null, saving: false, confirming: false, edits: {}, requestId: this.cdRequestId(), rejectReason: '', confirmResult: null,
      };
      await this.reloadChangeDraft();
    },
    async resubmitChangeDraft() {
      const d = this.changeCenter.detail;
      if (!d.draft || d.saving) return;
      const confirmers = [];
      for (const t of d.draft.confirmTasks || []) {
        const c = { userid: t.required_userid || undefined, role: t.required_role || undefined };
        if (!confirmers.some(x => x.userid === c.userid && x.role === c.role)) confirmers.push(c);
      }
      if (!confirmers.length) { this.showToast('缺少确认人，请联系发起人重新提交'); return; }
      d.saving = true;
      try {
        await this.fetchJSON('/api/change-drafts/' + encodeURIComponent(d.id) + '/submit', { method: 'POST', body: JSON.stringify({ confirmers }) });
        await this.reloadChangeDraft(); await this.loadChangeDrafts();
        this.showToast('已重新提交，请核对最新版本后确认');
      } catch (e) { this.showToast(e.message); } finally { d.saving = false; }
    },
    async reloadChangeDraft() {
      const d = this.changeCenter.detail;
      if (!d.id) return;
      d.loading = true; d.error = null; d.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/change-drafts/' + encodeURIComponent(d.id));
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') d.forbidden = true;
          else d.error = r.message || r.code || '加载失败';
          return;
        }
        d.draft = r && r.draft ? { ...r.draft, items: r.items || [], confirmTasks: r.confirmTasks || [], hasConfirm: r.hasConfirm, hiddenFields: r.hiddenFields || [] } : r || null;
        // 初始化可编辑字段的新值 = 当前 items 的 newValue
        const edits = {};
        (d.draft && d.draft.items || []).forEach((it) => { edits[it.field] = (it.newValue == null ? '' : it.newValue); });
        d.edits = edits;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) d.forbidden = true;
        else d.error = e.message;
      } finally { d.loading = false; }
    },
    closeChangeDraft() {
      const d = this.changeCenter.detail;
      if (d.saving || d.confirming) return;
      d.open = false;
      this.changeCenter.detail = { open: false, loading: false, error: null, forbidden: false, stale: false, id: null, draft: null, saving: false, confirming: false, edits: {}, requestId: '', rejectReason: '', confirmResult: null };
    },
    // 保存修改（PATCH）：只提交与原 newValue 不同的字段
    async saveChangeDraft() {
      const d = this.changeCenter.detail;
      if (!d.draft) return;
      if (d.saving) return;
      const patch = [];
      (d.draft.items || []).forEach((it) => {
        const cur = d.edits[it.field];
        const curStr = cur == null ? '' : String(cur);
        const oldStr = it.newValue == null ? '' : String(it.newValue);
        if (curStr !== oldStr) patch.push({ field: it.field, newValue: cur });
      });
      if (!patch.length) { this.showToast('未检测到字段修改'); return; }
      d.saving = true;
      try {
        const r = await this.fetchJSON('/api/change-drafts/' + encodeURIComponent(d.id), {
          method: 'PATCH', body: JSON.stringify({ expectedRevision: d.draft.revision, patch, requestId: d.requestId }),
        });
        if (r && r.ok === false) { this.showToast('保存失败：' + (r.message || r.code)); return; }
        this.showToast('已保存修改，版本更新至 r' + (r && r.revision != null ? r.revision : '?') + '（旧确认已失效，请重新确认）');
        d.requestId = this.cdRequestId();
        await this.reloadChangeDraft();
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE_REVISION|STALE/.test(msg)) {
          d.stale = true;
          this.showToast('草稿已被修改，请刷新后重新确认');
          await this.reloadChangeDraft();
        } else this.showToast('保存失败：' + msg);
      } finally { d.saving = false; }
    },
    // 确认执行（POST confirm）：如实展示 EXECUTED / PARTIAL / FAILED
    async confirmChangeDraft() {
      const d = this.changeCenter.detail;
      if (!d.draft) return;
      if (d.confirming) return;
      d.confirming = true; d.stale = false; d.confirmResult = null;
      try {
        const r = await this.fetchJSON('/api/change-drafts/' + encodeURIComponent(d.id) + '/confirm', {
          method: 'POST', body: JSON.stringify({ revision: d.draft.revision, expectedPayloadHash: d.draft.payloadHash, requestId: d.requestId }),
        });
        if (r && r.ok === false) {
          if (r.code === 'STALE_REVISION') {
            d.stale = true;
            this.showToast('草稿已被修改，请刷新后重新确认');
            await this.reloadChangeDraft();
            return;
          }
          this.showToast('确认失败：' + (r.message || r.code));
          return;
        }
        const status = (r && r.status) || d.draft.status;
        const execution = r && (r.execution || { results: r.results || [] });
        const partial = status === 'PARTIAL';
        d.confirmResult = { status, st: this.cdStatusCn(status), cls: this.cdStatusClass(status), execution, partial };
        if (status === 'PARTIAL') {
          this.showToast('部分成功，见未完成项');
        } else if (status === 'SUCCEEDED' || status === 'EXECUTED' || status === 'CONFIRMED') {
          this.showToast('已确认执行');
        } else if (status === 'FAILED') {
          this.showToast('执行失败：见失败项原因');
        } else {
          this.showToast('已提交确认（状态：' + this.cdStatusCn(status) + '）');
        }
        d.requestId = this.cdRequestId();
        await this.reloadChangeDraft();
        await this.loadChangeDrafts();
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE_REVISION|STALE/.test(msg)) {
          d.stale = true;
          this.showToast('草稿已被修改，请刷新后重新确认');
          await this.reloadChangeDraft();
        } else this.showToast('确认失败：' + msg);
      } finally { d.confirming = false; }
    },
    // 执行结果里取失败项（兼容 execution.items / execution.results）
    cdExecItems(execution) {
      if (!execution) return [];
      if (Array.isArray(execution.items)) return execution.items;
      if (Array.isArray(execution.results)) return execution.results;
      return [];
    },
    async rejectChangeDraft() {
      const d = this.changeCenter.detail;
      if (!d.draft) return;
      const reason = (d.rejectReason || '').trim();
      if (!reason) { this.showToast('请填写拒绝原因'); return; }
      if (d.saving) return;
      d.saving = true;
      try {
        const r = await this.fetchJSON('/api/change-drafts/' + encodeURIComponent(d.id) + '/reject', {
          method: 'POST', body: JSON.stringify({ reason }),
        });
        if (r && r.ok === false) { this.showToast('拒绝失败：' + (r.message || r.code)); return; }
        this.showToast('已拒绝该草稿');
        d.open = false;
        await this.loadChangeDrafts();
      } catch (e) { this.showToast('拒绝失败：' + e.message); }
      finally { d.saving = false; }
    },
    async cancelChangeDraft() {
      const d = this.changeCenter.detail;
      if (!d.draft) return;
      if (d.saving) return;
      d.saving = true;
      try {
        const r = await this.fetchJSON('/api/change-drafts/' + encodeURIComponent(d.id) + '/cancel', {
          method: 'POST', body: JSON.stringify({}),
        });
        if (r && r.ok === false) { this.showToast('取消失败：' + (r.message || r.code)); return; }
        this.showToast('已取消该草稿');
        d.open = false;
        await this.loadChangeDrafts();
      } catch (e) { this.showToast('取消失败：' + e.message); }
      finally { d.saving = false; }
    },
    // ================= §六 扁平维护列表 =================
    maintSwitchTab(tab) {
      this.oppMaint.tab = tab;
      if (tab === '维护列表' && !this.oppMaint.loaded) this.loadOppMaint();
      if (tab === '维护列表' && this.oppMaint.loaded && !Object.keys(this.oppMaint.profileMap).length && !this.oppMaint.enrichLoading) this.enrichMaintDetails();
    },
    async loadOppMaint() {
      const s = this.oppMaint;
      s.loading = true; s.error = null; s.forbidden = false;
      if (!this.oppFieldDefs.loaded && !this.oppFieldDefs.loading) this.loadOppFieldDefs();
      if (!this.changeCenter.loaded) this.loadChangeDrafts().catch(() => {});
      try {
        const r = await this.fetchJSON('/api/opportunities');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else {
          this.opps = Array.isArray(r) ? r : ((r && r.items) || []);
          s.amountHidden = !!(this.opps.find && this.opps.find((o) => o && o.amountHidden));
        }
        s.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else s.error = e.message;
        s.loaded = true;
      } finally { s.loading = false; }
      if (s.loaded && !s.forbidden && !s.error) this.enrichMaintDetails();
    },
    // 详情补全：为每行并行拉 profile（编号/人员/类别），单项失败只记录不阻塞
    async enrichMaintDetails() {
      const s = this.oppMaint;
      if (s.enrichLoading) return;
      s.enrichLoading = true;
      const ids = (this.opps || []).map((o) => o && o.id).filter(Boolean);
      await Promise.all(ids.map(async (id) => {
        if (s.profileMap[id] || s.profileErr[id]) return;
        try {
          const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id) + '/profile');
          if (r && r.ok === false) { s.profileErr[id] = (r.code === 'FORBIDDEN' ? '无权限' : (r.message || r.code || '加载失败')); return; }
          s.profileMap[id] = r || {};
        } catch (e) {
          s.profileErr[id] = /404|NOT_FOUND/.test(String(e.message || '')) ? '档案接口未就绪' : (e.message || '加载失败');
        }
      }));
      s.enrichLoading = false;
    },
    maintAmountText(r) {
      if (!r) return '—';
      if (r.amountHidden) return '—';
      if (r.amountFen != null) return this.yuan(r.amountFen) + ' 元';
      return '—';
    },
    maintFollowText(r) {
      if (!r || !r.nextFollowAt) return '—';
      const d = new Date(r.nextFollowAt);
      if (isNaN(d.getTime())) return String(r.nextFollowAt).slice(0, 10);
      return this.fmtDate(r.nextFollowAt);
    },
    maintIsOverdue(r) {
      if (!r || !r.nextFollowAt) return false;
      const t = new Date(r.nextFollowAt).getTime();
      return !isNaN(t) && t < Date.now();
    },
    maintFilterLabel(f) {
      return ({ all: '全部', mine: '我维护', collab: '我协作', confirm: '待我确认', overdue: '逾期未跟进', unassigned: '未分配' })[f] || f;
    },
    // 从维护列表打开字段编辑面板
    openOppFieldPanel(id) {
      const p = this.oppFieldPanel;
      this.oppFieldPanel = {
        open: true, loading: true, error: null, forbidden: false, notReady: false,
        id, values: {}, editable: [], missingAtStage: [], stage: '',
        edit: {}, draftId: null, revision: null, proposed: [],
        confirming: false, conflict: false, requestId: 'ofp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        fields: this.oppFieldDefs.fields || [],
      };
      if (!this.oppFieldDefs.loaded && !this.oppFieldDefs.loading) this.loadOppFieldDefs();
      this.loadOppFields(id);
    },
    closeOppFieldPanel() {
      const p = this.oppFieldPanel;
      if (p.confirming) return;
      this.oppFieldPanel = {
        open: false, loading: false, error: null, forbidden: false, notReady: false,
        id: null, values: {}, editable: [], missingAtStage: [], stage: '',
        edit: {}, draftId: null, revision: null, proposed: [],
        confirming: false, conflict: false, requestId: '', fields: [],
      };
    },
    async loadOppFieldDefs() {
      const s = this.oppFieldDefs;
      s.loading = true; s.error = null; s.forbidden = false;
      try {
        const r = await this.fetchJSON('/api/opportunity-fields');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') s.forbidden = true;
          else s.error = r.message || r.code || '加载失败';
        } else {
          s.fields = (r && r.fields) || [];
          if (this.oppFieldPanel.open) this.oppFieldPanel.fields = s.fields;
        }
        s.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (/403|FORBIDDEN|权限/.test(e.message)) s.forbidden = true;
        else if (/404|NOT_FOUND/.test(String(e.message || ''))) s.error = '字段接口未就绪（404），暂不能加载字段定义';
        else s.error = e.message;
        s.loaded = true;
      } finally { s.loading = false; }
    },
    async loadOppFields(id) {
      const p = this.oppFieldPanel;
      if (!id) { p.loading = false; p.error = '缺少商机 id'; return; }
      p.loading = true; p.error = null; p.forbidden = false; p.notReady = false;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id) + '/fields');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') p.forbidden = true;
          else p.error = r.message || r.code || '加载失败';
          return;
        }
        p.values = (r && r.values) || {};
        p.editable = Array.isArray(r && r.editable) ? r.editable : [];
        p.missingAtStage = (r && r.missingAtStage) || [];
        p.stage = (r && r.stage) || '';
        p.edit = {};
        p.draftId = null; p.revision = null; p.proposed = []; p.conflict = false;
      } catch (e) {
        if (e.message === '未登录') return;
        const msg = String(e.message || '');
        if (/403|FORBIDDEN|权限/.test(msg)) p.forbidden = true;
        else if (/404|NOT_FOUND/.test(msg)) { p.notReady = true; p.error = '字段接口未就绪（404），暂不能编辑；请稍后重试'; }
        else p.error = msg;
      } finally { p.loading = false; }
    },
    oppFieldSetEdit(key, val) {
      const p = this.oppFieldPanel;
      p.edit = { ...p.edit, [key]: val };
    },
    // 核对并保存 → POST proposals → 得到 draftId + 差异
    async submitOppFieldProposal() {
      const p = this.oppFieldPanel;
      if (!p.id) return;
      const diff = this.oppFieldDiff;
      if (!diff.length) { this.showToast('未检测到字段改动'); return; }
      const changes = diff.map((d) => {
        let v = d.newValue;
        const fd = (p.fields || []).find((x) => x.key === d.key);
        if (fd && fd.type === 'amount' && v !== '' && v != null) {
          const n = Number(v);
          if (!isNaN(n)) v = n;
        }
        return { key: d.key, newValue: v };
      });
      if (p.confirming) return;
      p.confirming = true; p.conflict = false;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(p.id) + '/proposals', {
          method: 'POST', body: JSON.stringify({ changes }),
        });
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') { p.forbidden = true; this.showToast('无权限提交提案（403）'); return; }
          if (/STALE|409|CONFLICT/.test(String(r.code || ''))) { p.conflict = true; this.showToast('商机已被修改（409），请刷新后重来'); return; }
          this.showToast('提交提案失败：' + (r.message || r.code));
          return;
        }
        p.draftId = r && (r.draftId || r.id) || null;
        p.revision = r && (r.revision != null) ? r.revision : null;
        p.proposed = (r && r.proposed) || changes;
        if (!p.draftId) { this.showToast('接口未返回 draftId（建议未生成），请稍后重试'); return; }
        this.showToast('已生成建议，尚未生效，请核对差异后“确认执行”');
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE|CONFLICT/.test(msg)) { p.conflict = true; this.showToast('商机已被修改（409），请刷新后重来'); }
        else if (/403|FORBIDDEN|权限/.test(msg)) { p.forbidden = true; this.showToast('无权限提交提案（403）'); }
        else this.showToast('提交提案失败：' + msg);
      } finally { p.confirming = false; }
    },
    // 确认执行 → POST proposals/:draftId/confirm → 成功刷新权威值
    async confirmOppFieldProposal() {
      const p = this.oppFieldPanel;
      if (!p.id || !p.draftId) return;
      if (p.confirming) return;
      p.confirming = true; p.conflict = false;
      const rid = p.requestId || ('ofp-' + Date.now());
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(p.id) + '/proposals/' + encodeURIComponent(p.draftId) + '/confirm', {
          method: 'POST', body: JSON.stringify({ revision: p.revision, requestId: rid }),
        });
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') { p.forbidden = true; this.showToast('无权限确认执行（403）'); return; }
          if (/STALE|409|CONFLICT/.test(String(r.code || ''))) { p.conflict = true; this.showToast('版本冲突（409），请刷新后重来'); return; }
          this.showToast('确认失败：' + (r.message || r.code));
          return;
        }
        const status = (r && r.status) || 'EXECUTED';
        if (status === 'PARTIAL') this.showToast('部分成功，请刷新核对权威值');
        else if (status === 'FAILED') this.showToast('执行失败：' + status);
        else this.showToast('已确认执行，正在刷新权威值…');
        p.draftId = null; p.revision = null; p.proposed = []; p.requestId = 'ofp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        // 刷新权威值：字段、行 profile、列表
        await this.loadOppFields(p.id);
        await this.refreshMaintRow(p.id);
        if (this.changeCenter.loaded) this.loadChangeDrafts().catch(() => {});
      } catch (e) {
        const msg = String(e.message || '');
        if (/409|STALE|CONFLICT/.test(msg)) { p.conflict = true; this.showToast('版本冲突（409），请刷新后重来'); }
        else if (/403|FORBIDDEN|权限/.test(msg)) { p.forbidden = true; this.showToast('无权限确认执行（403）'); }
        else this.showToast('确认失败：' + msg);
      } finally { p.confirming = false; }
    },
    // 单行 profile 重拉（确认成功后刷新正式值，不误伤其他行）
    async refreshMaintRow(id) {
      if (!id) return;
      const s = this.oppMaint;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id) + '/profile');
        if (r && r.ok === false) { delete s.profileMap[id]; return; }
        s.profileMap = { ...s.profileMap, [id]: r || {} };
      } catch (e) { delete s.profileMap[id]; }
      try {
        const r2 = await this.fetchJSON('/api/opportunities');
        if (r2 && r2.ok !== false) this.opps = Array.isArray(r2) ? r2 : ((r2 && r2.items) || []);
      } catch (e) { /* 静默：行内已刷新 profile，列表稍后刷新即可 */ }
    },
    // ================= §10 助手今日工作 =================
    async loadAssistantToday() {
      const a = this.assistant;
      a.loading = true; a.error = null; a.forbidden = false; a.disabled = false;
      try {
        const r = await this.fetchJSON('/api/assistant/today');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') a.forbidden = true;
          else if (r.code === 'FEATURE_DISABLED') a.disabled = true;
          else a.error = r.message || r.code || '加载失败';
        } else a.today = r || null;
        a.loaded = true;
      } catch (e) {
        if (e.message === '未登录') return;
        if (e.code === 'FEATURE_DISABLED' || e.status === 410) a.disabled = true;
        else if (e.status === 403 || /403|FORBIDDEN|权限/.test(e.message)) a.forbidden = true;
        else if (e.status === 503) a.error = '任务数据暂不可用，请稍后再试';
        else a.error = '今日工作暂不可用';
        a.loaded = true;
      } finally { a.loading = false; }
    },
    assistantTaskCount() { return (this.assistant.today && Array.isArray(this.assistant.today.tasks)) ? this.assistant.today.tasks.length : 0; },
    assistantPendingCount() { return (this.assistant.today && Array.isArray(this.assistant.today.pendingChanges)) ? this.assistant.today.pendingChanges.length : 0; },
    // F06：今日待办数字取聚合的「今日到期」计数，而非数组长度（避免逾期混入/口径错位）
    assistantDueTodayCount() {
      const c = this.assistant.today && this.assistant.today.counts;
      if (c && Number.isFinite(c.dueToday)) return c.dueToday;
      return this.assistantTaskCount();
    },
    assistantOverdueCount() {
      const c = this.assistant.today && this.assistant.today.counts;
      return (c && Number.isFinite(c.overdue)) ? c.overdue : 0;
    },
    assistantPartial() { return !!(this.assistant.today && this.assistant.today.partial); },
    // F05：把助手结构化结果合成为可渲染视图模型（纯函数，见 web/assistantRender.js）
    buildAssistantView(input) { return buildAssistantViewVM(input); },
    assistantView() {
      const v = this.assistant.turnReplyView;
      if (!v) return null;
      return v;
    },
    webAssistantRunIsCurrent(context) {
      const state = this.webAssistant;
      return Boolean(
        state
        && Number(state.authEpoch || 0) === context.authEpoch
        && this.activeWebAssistantActorUid() === context.actorUid
        && state.conversationActorUid === context.actorUid
        && state.conversationId === context.conversationId
      );
    },
    webAssistantBusy() {
      return Boolean(
        this.webAssistant.sending
        || String(this.webAssistant.activeRun?.id || '').trim()
      );
    },
    appendRestoredWebAssistantUser(run) {
      const state = this.webAssistant;
      const runId = String(run?.id || '').trim();
      const text = String(run?.inputText || '').trim();
      if (!runId || !text) return;
      const messageId = String(run?.inputMessageId || '').trim();
      const existing = state.messages.find((message) => (
        message.role === 'user'
        && (
          message.runId === runId
          || (messageId && message.messageId === messageId)
        )
      ));
      if (existing) {
        if (!existing.runId) existing.runId = runId;
        return;
      }
      state.messages.push({
        id: this.newWebAssistantId('restored-user'),
        role: 'user',
        text,
        time: this.assistantClock(run.createdAt),
        runId,
        ...(messageId ? { messageId } : {}),
      });
    },
    appendRestoredWebAssistantReply(reply, run) {
      const state = this.webAssistant;
      const runId = String(run?.id || '').trim();
      if (!runId) return;
      const view = this.buildAssistantView(reply);
      if (!view) return;
      const existing = state.messages.find((message) => (
        message.role === 'assistant' && message.runId === runId
      ));
      if (existing) {
        existing.view = view;
        existing.time = this.assistantClock(run.updatedAt || run.createdAt);
        return;
      }
      state.messages.push({
        id: this.newWebAssistantId('restored-reply'),
        role: 'assistant',
        view,
        time: this.assistantClock(run.updatedAt || run.createdAt),
        runId,
      });
    },
    resumeRestoredWebAssistantRun(run, context) {
      const state = this.webAssistant;
      const runId = String(run?.id || '').trim();
      if (!runId || state.polling || !this.webAssistantRunIsCurrent(context)) return;
      state.recoveredRunId = runId;
      this.appendRestoredWebAssistantUser(run);
      state.sending = true;
      state.error = '';
      state.retry = null;
      state.polling = true;
      this.updateWebAssistantRun({ id: runId, status: run.status || 'PROCESSING' });
      Promise.resolve(this.resolveWebAssistantRun(
        { status: 'processing', runId },
        context.controller?.signal,
      ))
        .then(async (reply) => {
          if (!this.webAssistantRunIsCurrent(context)) return;
          if (reply?.status === 'processing') {
            state.error = '任务仍在处理中，可停止运行，或稍后刷新页面继续查看。';
            state.sending = false;
            return;
          }
          this.appendRestoredWebAssistantReply(reply, {
            ...run,
            updatedAt: new Date().toISOString(),
          });
          this.scrollWebAssistant();
          if (reply?.status === 'retryable_error') {
            state.retry = {
              text: String(run.inputText || '').trim(),
              messageId: '',
              confirmationId: '',
              confirmationAction: '',
            };
          } else {
            state.retry = null;
          }
          if (reply?.status === 'completed') {
            await this.refreshAfterWebAssistantWrite(
              String(run.inputText || state.lastIntentText || '').trim(),
              reply,
            );
          }
          state.activeRun = { id: '', status: '', cancelling: false };
          state.sending = false;
        })
        .catch((error) => {
          if (
            error?.name === 'AbortError'
            || error?.code === 'STALE_AUTH_REQUEST'
            || !this.webAssistantRunIsCurrent(context)
          ) return;
          state.error = '运行状态同步失败：' + (error?.message || '请稍后刷新页面');
          state.sending = false;
        })
        .finally(() => {
          if (!this.webAssistantRunIsCurrent(context)) return;
          state.polling = false;
          if (!state.activeRun?.id) state.sending = false;
          if (!state.sending && webAssistantAbortController === context.controller) {
            webAssistantAbortController = null;
          }
        });
    },
    async restoreWebAssistantRun() {
      const state = this.webAssistant;
      const actorUid = this.activeWebAssistantActorUid();
      const conversationId = this.ensureWebAssistantConversation();
      if (!actorUid || !conversationId || state.sending || state.restoring) return;

      const authEpoch = Number(state.authEpoch || 0);
      const context = {
        authEpoch,
        actorUid,
        conversationId,
        controller: typeof AbortController === 'function' ? new AbortController() : null,
      };
      const fetchJSONForActor = async (path, opts) => {
        const response = await this.fetchJSON(path, opts);
        if (String(response?.actorUserid || '').trim() !== actorUid) {
          this.handleAuthenticationLost();
          throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
        }
        return response;
      };

      state.restoring = true;
      webAssistantAbortController = context.controller;
      try {
        const run = await findLatestAssistantRunVM(
          conversationId,
          context.controller?.signal,
          fetchJSONForActor,
        );
        if (!run || !this.webAssistantRunIsCurrent(context)) return;
        if (['QUEUED', 'PROCESSING'].includes(String(run.status || '').toUpperCase())) {
          this.resumeRestoredWebAssistantRun(run, context);
          return;
        }
        this.appendRestoredWebAssistantUser(run);
        const reply = replyFromAssistantRunVM(run);
        this.appendRestoredWebAssistantReply(reply, run);
        state.recoveredRunId = String(run.id || '');
        state.activeRun = { id: '', status: '', cancelling: false };
        state.error = '';
        state.retry = reply?.status === 'retryable_error'
          ? {
            text: String(run.inputText || '').trim(),
            messageId: '',
            confirmationId: '',
            confirmationAction: '',
          }
          : null;
        if (reply?.status === 'completed') {
          await this.refreshAfterWebAssistantWrite(
            String(run.inputText || '').trim(),
            reply,
          );
        }
        this.scrollWebAssistant();
      } catch (error) {
        if (
          error?.name === 'AbortError'
          || error?.code === 'STALE_AUTH_REQUEST'
          || !this.webAssistantRunIsCurrent(context)
        ) return;
        state.error = '最近一次运行恢复失败：' + (error?.message || '请稍后刷新页面');
      } finally {
        if (this.webAssistantRunIsCurrent(context)) {
          state.restoring = false;
          if (!state.sending && webAssistantAbortController === context.controller) {
            webAssistantAbortController = null;
          }
        }
      }
    },
    updateWebAssistantRun(run) {
      const state = this.webAssistant;
      if (!run) return;
      const current = state.activeRun || { id: '', status: '', cancelling: false };
      const id = String(run.id || run.runId || '').trim();
      const status = String(run.status || '').trim().toUpperCase();
      if (!status) return;
      if (current.id && id && current.id !== id) return;
      // CANCELLED is final for the UI. A late model response must not repaint it.
      if (current.status === 'CANCELLED' && status !== 'CANCELLED') return;
      state.activeRun = {
        id: id || current.id,
        status,
        cancelling: status === 'CANCELLED' ? false : Boolean(current.cancelling),
      };
      this.scrollWebAssistant();
    },
    finalizeCancelledWebAssistantRun(run) {
      const state = this.webAssistant;
      const runId = String(run?.id || '').trim();
      if (!runId) return;
      const source = state.messages.find((message) => (
        message.role === 'user' && message.runId === runId
      ));
      const reply = replyFromAssistantRunVM({
        ...run,
        id: runId,
        status: 'CANCELLED',
      });
      this.appendRestoredWebAssistantReply(reply, {
        ...run,
        id: runId,
        inputText: String(source?.text || state.lastIntentText || '').trim(),
        updatedAt: run?.updatedAt || new Date().toISOString(),
      });
      state.retry = null;
      state.error = '';
      state.sending = false;
      state.activeRun = { id: '', status: '', cancelling: false };
      this.scrollWebAssistant();
    },
    async resolveWebAssistantRun(reply, signal) {
      const state = this.webAssistant;
      const authEpoch = Number(state.authEpoch || 0);
      const actorUid = this.activeWebAssistantActorUid();
      const conversationActorUid = state.conversationActorUid;
      const fetchJSONForActor = async (path, opts) => {
        const response = await this.fetchJSON(path, opts);
        if (String(response?.actorUserid || '').trim() !== actorUid) {
          this.handleAuthenticationLost();
          throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
        }
        return response;
      };
      return resolveAssistantRunVM(
        reply,
        signal,
        fetchJSONForActor,
        (run) => {
          if (
            Number(state.authEpoch || 0) !== authEpoch
            || this.activeWebAssistantActorUid() !== actorUid
            || state.conversationActorUid !== conversationActorUid
          ) return;
          this.updateWebAssistantRun(run);
        },
        state.conversationId,
      );
    },
    async cancelWebAssistantRun() {
      const state = this.webAssistant;
      const run = state.activeRun || {};
      if (!run.id || run.cancelling || run.status === 'CANCELLED') return;
      const authEpoch = Number(state.authEpoch || 0);
      const actorUid = this.activeWebAssistantActorUid();
      run.cancelling = true;
      state.error = '';
      try {
        const cancelled = await cancelAssistantRunVM(
          run.id,
          webAssistantAbortController?.signal,
          async (path, opts) => {
            const response = await this.fetchJSON(path, opts);
            if (String(response?.actorUserid || '').trim() !== actorUid) {
              this.handleAuthenticationLost();
              throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
            }
            return response;
          },
          state.conversationId,
        );
        if (
          Number(state.authEpoch || 0) !== authEpoch
          || this.activeWebAssistantActorUid() !== actorUid
        ) return;
        this.updateWebAssistantRun({
          ...cancelled,
          id: cancelled.id || run.id,
          status: cancelled.status || 'CANCELLED',
        });
        state.retry = null;
        if (!state.polling) {
          this.finalizeCancelledWebAssistantRun({
            ...cancelled,
            id: cancelled.id || run.id,
          });
        }
      } catch (e) {
        if (
          e?.name === 'AbortError'
          || e?.code === 'STALE_AUTH_REQUEST'
          || Number(state.authEpoch || 0) !== authEpoch
          || this.activeWebAssistantActorUid() !== actorUid
        ) return;
        const terminalRun = e.run || e.payload?.run;
        if (e.code === 'RUN_ALREADY_TERMINAL' && terminalRun) {
          this.updateWebAssistantRun(terminalRun);
        } else {
          state.error = '停止运行失败：' + (e.message || '请稍后重试');
        }
      } finally {
        if (
          Number(state.authEpoch || 0) === authEpoch
          && this.activeWebAssistantActorUid() === actorUid
          && state.activeRun?.id === run.id
          && state.activeRun.status !== 'CANCELLED'
        ) {
          state.activeRun.cancelling = false;
        }
      }
    },
    async sendAssistantTurn(textOverride, confirmation = null) {
      const a = this.assistant;
      const actorUid = this.activeWebAssistantActorUid();
      if (!actorUid) {
        a.turnErr = '登录身份已变化，请重新登录';
        return;
      }
      const text = String(textOverride == null ? a.turnText : textOverride).trim();
      if (!text) { a.turnErr = '请输入内容'; return; }
      if (a.turnSending) return;
      a.turnSending = true; a.turnErr = ''; a.turnReply = ''; a.turnReplyView = null;
      try {
        const conversationId = this.ensureWebAssistantConversation();
        const messageId = this.newWebAssistantId('msg');
        const confirmationId = confirmation?.confirmationId || '';
        const confirmationAction = confirmation?.confirmationAction || '';
        const confirmationRevision = Number(confirmation?.confirmationRevision);
        const confirmationRunId = String(confirmation?.confirmationRunId || '').trim();
        const r = await this.fetchJSON('/api/assistant/turn', {
          method: 'POST',
          body: JSON.stringify({
            text,
            conversationId,
            messageId,
            actorUserId: actorUid,
            ...(confirmationId ? {
              confirmationId,
              confirmationAction,
              ...(Number.isInteger(confirmationRevision) && confirmationRevision >= 0
                ? { confirmationRevision }
                : {}),
              ...(confirmationRunId ? { confirmationRunId } : {}),
            } : {}),
          }),
        });
        if (String(r?.actorUserid || '').trim() !== actorUid) {
          this.handleAuthenticationLost();
          throw Object.assign(new Error('登录身份已变化'), { code: 'STALE_AUTH_REQUEST' });
        }
        if (!r || r.ok === false) { a.turnErr = (r && (r.message || r.code)) || '助手暂不可用'; return; }
        // 后端返回 {ok, reply: BotResponse}；直接存结构化结果（不再字符串化）
        a.turnReply = await this.resolveWebAssistantRun(
          r.reply != null ? r.reply : null,
          webAssistantAbortController?.signal,
        );
        a.turnReplyView = this.buildAssistantView(a.turnReply);
        if (textOverride == null) a.turnText = '';
      } catch (e) {
        if (e?.code === 'ACTOR_OVERRIDE_FORBIDDEN') {
          this.handleAuthenticationLost();
          return;
        }
        if (e?.code !== 'STALE_AUTH_REQUEST') a.turnErr = '发送失败：' + e.message;
      }
      finally { a.turnSending = false; }
    },
    runHomeAssistantAction(view, action) {
      if (!action) return;
      if (
        action.action === 'confirm_draft'
        || action.action === 'agent_confirm'
        || action.action === 'cancel_draft'
        || (
          action.action === 'cancel'
          && view?.status === 'awaiting_confirmation'
        )
      ) {
        const confirmationAction = (
          action.action === 'cancel_draft'
          || action.action === 'cancel'
        ) ? 'cancel' : 'confirm';
        const confirmation = this.webAssistantConfirmationRequest(
          { view },
          confirmationAction,
        );
        if (confirmation.error) {
          this.assistant.turnErr = confirmation.error;
          return;
        }
        return this.sendAssistantTurn(
          confirmationAction === 'confirm' ? '确认' : '取消',
          confirmation,
        );
      }
      return this.runAssistantAction(action);
    },
    // ================= 全站小新助手：会话隔离、多轮上下文与 HITL =================
    newWebAssistantId(prefix) {
      let random = '';
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          random = crypto.randomUUID().replace(/-/g, '');
        }
      } catch { /* use timestamp fallback below */ }
      if (!random) random = Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
      return `${prefix || 'id'}-${random}`;
    },
    ensureWebAssistantConversation(forceNew) {
      const uid = this.activeWebAssistantActorUid();
      if (!uid) return '';
      if (this.webAssistant.conversationActorUid !== uid) this.adoptWebAssistantActor(uid);
      if (
        this.webAssistant.conversationId
        && this.webAssistant.conversationActorUid === uid
        && !forceNew
      ) return this.webAssistant.conversationId;
      const key = `xiaoxin.web.conversation.${uid}`;
      let saved = '';
      if (!forceNew) {
        try { saved = sessionStorage.getItem(key) || ''; } catch { /* storage may be disabled */ }
      }
      const conversationId = saved || this.newWebAssistantId('conv');
      this.webAssistant.conversationId = conversationId;
      try { sessionStorage.setItem(key, conversationId); } catch { /* storage may be disabled */ }
      return conversationId;
    },
    openWebAssistant() {
      if (!this.loggedIn) return;
      this.ensureWebAssistantConversation();
      this.webAssistant.open = true;
      void this.restoreWebAssistantRun();
      try { document.body.classList.add('xiaoxin-open'); } catch { /* document is absent in unit tests */ }
      this.scrollWebAssistant();
      this.$nextTick(() => {
        try { this.$refs.assistantInput?.focus(); } catch { /* optional focus */ }
      });
    },
    closeWebAssistant() {
      this.webAssistant.open = false;
      try { document.body.classList.remove('xiaoxin-open'); } catch { /* document is absent in unit tests */ }
    },
    onWebAssistantEscape(event) {
      if (event?.key === 'Escape' && this.webAssistant.open) this.closeWebAssistant();
    },
    resetWebAssistant() {
      const uid = this.activeWebAssistantActorUid();
      try { webAssistantAbortController?.abort(); } catch { /* already stopped */ }
      webAssistantAbortController = null;
      this.webAssistant.authEpoch = Number(this.webAssistant.authEpoch || 0) + 1;
      this.webAssistant.conversationId = '';
      this.webAssistant.restoring = false;
      this.webAssistant.recoveredRunId = '';
      this.webAssistant.polling = false;
      this.webAssistant.messages = [];
      this.webAssistant.text = '';
      this.webAssistant.error = '';
      this.webAssistant.retry = null;
      this.webAssistant.lastIntentText = '';
      this.webAssistant.sending = false;
      this.webAssistant.activeRun = { id: '', status: '', cancelling: false };
      this.webAssistant.conversationActorUid = uid;
      this.ensureWebAssistantConversation(true);
      this.$nextTick(() => {
        try { this.$refs.assistantInput?.focus(); } catch { /* optional focus */ }
      });
    },
    startWebAssistantPrompt(text) {
      this.openWebAssistant();
      this.sendWebAssistantTurn(text);
    },
    scrollWebAssistant() {
      this.$nextTick(() => {
        const thread = this.$refs.assistantThread;
        if (thread) thread.scrollTop = thread.scrollHeight;
      });
    },
    assistantClock(value) {
      try {
        const date = value ? new Date(value) : new Date();
        return (Number.isNaN(date.getTime()) ? new Date() : date)
          .toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      } catch { return ''; }
    },
    async sendWebAssistantTurn(textOverride, retryMessageId, confirmation = null) {
      const state = this.webAssistant;
      if (this.webAssistantBusy()) return;
      const actorUid = this.activeWebAssistantActorUid();
      if (!actorUid || state.conversationActorUid !== actorUid) {
        state.error = '登录身份已变化，请重新打开小新助手';
        return;
      }
      const authEpoch = Number(state.authEpoch || 0);
      const isCurrentRequest = () => (
        Number(state.authEpoch || 0) === authEpoch
        && this.activeWebAssistantActorUid() === actorUid
        && state.conversationActorUid === actorUid
      );
      const text = String(textOverride == null ? state.text : textOverride).trim();
      if (!text) {
        state.error = '请输入要查询或办理的内容';
        return;
      }
      const conversationId = this.ensureWebAssistantConversation();
      const messageId = retryMessageId || this.newWebAssistantId('msg');
      const confirmationId = confirmation?.confirmationId || '';
      const confirmationAction = confirmation?.confirmationAction || '';
      const confirmationRevision = Number(confirmation?.confirmationRevision);
      const confirmationRunId = String(confirmation?.confirmationRunId || '').trim();
      if (textOverride == null) state.text = '';
      if (!/^(确认|确认添加|确认提交|取消|算了|不建了|先不建)$/.test(text)) {
        state.lastIntentText = text;
      }
      const sourceUserMessage = retryMessageId
        ? state.messages.find((message) => (
          message.role === 'user' && message.messageId === retryMessageId
        )) || [...state.messages].reverse().find((message) => (
          message.role === 'user' && !message.runId && message.text === text
        ))
        : {
          id: this.newWebAssistantId('local'),
          role: 'user',
          text,
          time: this.assistantClock(),
          messageId,
        };
      if (!retryMessageId) {
        state.messages.push(sourceUserMessage);
      }
      state.sending = true;
      state.error = '';
      state.retry = null;
      state.activeRun = { id: '', status: '', cancelling: false };
      this.scrollWebAssistant();
      try { webAssistantAbortController?.abort(); } catch { /* previous request may already be complete */ }
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      webAssistantAbortController = controller;
      try {
        const r = await this.fetchJSON('/api/assistant/turn', {
          method: 'POST',
          body: JSON.stringify({
            text,
            conversationId,
            messageId,
            actorUserId: actorUid,
            ...(confirmationId ? {
              confirmationId,
              confirmationAction,
              ...(Number.isInteger(confirmationRevision) && confirmationRevision >= 0
                ? { confirmationRevision }
                : {}),
              ...(confirmationRunId ? { confirmationRunId } : {}),
            } : {}),
          }),
          signal: controller?.signal,
        });
        if (!isCurrentRequest()) return;
        if (!r || r.ok === false || !r.reply) {
          throw new Error((r && (r.message || r.code)) || '助手暂不可用');
        }
        const runId = String(r.reply.runId || r.meta?.runId || '').trim();
        if (runId) {
          state.recoveredRunId = runId;
          if (sourceUserMessage) sourceUserMessage.runId = runId;
        }
        if (r.reply.status === 'processing' && runId) {
          this.updateWebAssistantRun({
            id: runId,
            status: 'PROCESSING',
          });
        }
        state.polling = true;
        let reply;
        try {
          reply = await this.resolveWebAssistantRun(r.reply, controller?.signal);
        } finally {
          state.polling = false;
        }
        if (!isCurrentRequest()) return;
        const view = this.buildAssistantView(reply);
        state.messages.push({
          id: this.newWebAssistantId('reply'),
          role: 'assistant',
          view,
          time: this.assistantClock(),
          traceId: r.meta?.traceId || '',
          runId,
        });
        if (reply.status !== 'processing') {
          state.activeRun = { id: '', status: '', cancelling: false };
        }
        if (reply.status === 'retryable_error') {
          state.retry = {
            text,
            messageId: '',
            confirmationId,
            confirmationAction,
            confirmationRevision,
            confirmationRunId,
          };
        }
        if (reply.status === 'completed') {
          await this.refreshAfterWebAssistantWrite(state.lastIntentText, reply);
        }
      } catch (e) {
        if (
          e?.name === 'AbortError'
          || !isCurrentRequest()
        ) return;
        if (e?.code === 'ACTOR_OVERRIDE_FORBIDDEN') {
          this.handleAuthenticationLost();
          return;
        }
        state.error = '小新暂时没有完成这次请求：' + e.message;
        state.retry = state.activeRun?.id
          ? null
          : {
            text,
            messageId,
            confirmationId,
            confirmationAction,
            confirmationRevision,
            confirmationRunId,
          };
      } finally {
        state.polling = false;
        if (webAssistantAbortController === controller) webAssistantAbortController = null;
        if (
          isCurrentRequest()
        ) {
          state.sending = false;
          this.scrollWebAssistant();
        }
      }
    },
    retryWebAssistant() {
      const retry = this.webAssistant.retry;
      if (!retry) return;
      const confirmation = retry.confirmationId
        ? {
          confirmationId: retry.confirmationId,
          confirmationAction: retry.confirmationAction,
          confirmationRevision: retry.confirmationRevision,
          confirmationRunId: retry.confirmationRunId,
        }
        : null;
      this.sendWebAssistantTurn(retry.text, retry.messageId, confirmation);
    },
    assistantStatusLabel(status) {
      return ({
        awaiting_confirmation: '待确认',
        awaiting_input: '待补充',
        processing: '处理中',
        cancelled: '已取消',
        retryable_error: '可重试',
        conflict: '请求冲突',
        denied: '无权限',
        error: '未完成',
      })[status] || '提示';
    },
    assistantNeedsConfirmation(msg) {
      const actions = msg?.view && Array.isArray(msg.view.actions) ? msg.view.actions : [];
      return !!(
        msg
        && msg.view
        && msg.view.status === 'awaiting_confirmation'
        && msg.view.kind === 'confirmation'
        && actions.some((action) => (
          (
            action?.action === 'agent_confirm'
            || action?.action === 'confirm_draft'
            || action?.action === 'cancel_draft'
          )
          && String(action.objectId || action.confirmationId || '').trim()
        ))
      );
    },
    webAssistantConfirmationRequest(msg, confirmationAction) {
      const actions = msg?.view && Array.isArray(msg.view.actions) ? msg.view.actions : [];
      const wanted = confirmationAction === 'cancel'
        ? ['cancel_draft', 'agent_confirm', 'cancel']
        : ['confirm_draft', 'agent_confirm'];
      const action = wanted
        .map((type) => actions.find((candidate) => candidate?.action === type))
        .find(Boolean);
      const confirmationId = String(
        action?.draftId
        || action?.objectId
        || action?.confirmationId
        || '',
      ).trim();
      if (!action || !confirmationId) {
        return { error: '这张确认卡已失效，请重新发起操作' };
      }
      const dshDraft = (
        action.action === 'confirm_draft'
        || action.action === 'cancel_draft'
      );
      if (!dshDraft) {
        return { confirmationId, confirmationAction };
      }
      const confirmationRevision = Number(action.expectedRevision);
      const confirmationRunId = String(action.runId || '').trim();
      if (
        !Number.isInteger(confirmationRevision)
        || confirmationRevision < 0
        || !confirmationRunId
      ) {
        return { error: '这张草稿卡版本信息不完整，请重新查看草稿后再确认' };
      }
      return {
        confirmationId,
        confirmationAction,
        confirmationRevision,
        confirmationRunId,
      };
    },
    sendWebAssistantConfirmation(msg, confirmationAction) {
      const confirmation = this.webAssistantConfirmationRequest(msg, confirmationAction);
      if (confirmation.error) {
        this.webAssistant.error = confirmation.error;
        return;
      }
      const text = confirmationAction === 'cancel' ? '取消' : '确认';
      return this.sendWebAssistantTurn(text, null, confirmation);
    },
    webAssistantActions(msg) {
      const actions = msg && msg.view && Array.isArray(msg.view.actions) ? msg.view.actions : [];
      return actions.filter((action) => ![
        'agent_confirm',
        'confirm_draft',
        'cancel',
        'cancel_draft',
      ].includes(action.action));
    },
    runWebAssistantAction(msg, action) {
      if (!action) return;
      if (action.action === 'agent_confirm') return this.sendWebAssistantConfirmation(msg, 'confirm');
      if (action.action === 'confirm_draft') return this.sendWebAssistantConfirmation(msg, 'confirm');
      if (action.action === 'cancel' && this.assistantNeedsConfirmation(msg)) {
        return this.sendWebAssistantConfirmation(msg, 'cancel');
      }
      if (action.action === 'cancel_draft') return this.sendWebAssistantConfirmation(msg, 'cancel');
      return this.runAssistantAction(action);
    },
    async refreshAfterWebAssistantWrite(intentText, reply) {
      const text = `${intentText || ''}\n${reply?.title || ''}\n${reply?.summary || ''}`;
      if (!/(新增|新建|创建|导入|修改|更新|推进|确认执行|登记)/.test(text)) return;
      if (/(客户|公司)/.test(text)) {
        this.cust.loaded = false;
        this.crmUnits.loaded = false;
        if (this.view === '客户档案') {
          await this.loadCustomers();
          await this.loadCrmInteractions().catch(() => null);
        }
      }
      if (/商机/.test(text)) {
        this.oppBoard.loaded = false;
        this.kanban.loaded = false;
        if (this.view === '线索管理') await this.loadOppBoard();
        if (this.view === '商机跟进') await this.loadOppBoard();
        if (this.view === '客户看板') await this.loadKanban();
      }
      if (/合同/.test(text)) {
        this.contractDesk.loaded = false;
        if (this.view === '合同管理') await this.loadContractDesk();
      }
      if (/项目编号/.test(text)) await this.loadProjectNumbers().catch(() => null);
      if (/项目/.test(text) && !/项目编号/.test(text)) {
        const current = this.view;
        await this.load();
        if (current && this.nav.includes(current)) this.view = current;
      }
    },
    async refreshVisibleBusinessData() {
      if (!this.loggedIn || this.loading) return;
      const now = Date.now();
      if (now - Number(this.lastBusinessRefreshAt || 0) < 5000) return;
      this.lastBusinessRefreshAt = now;
      try {
        if (this.view === '客户档案' && this.nav.includes('客户档案')) await this.loadCustomers();
        if (this.view === '线索管理' && this.nav.includes('线索管理')) await this.loadOppBoard();
        if (this.view === '商机跟进' && this.nav.includes('商机跟进')) await this.loadOppBoard();
        if (this.view === '客户看板' && this.nav.includes('客户看板')) await this.loadKanban();
        if (this.view === '合同管理' && this.nav.includes('合同管理')) await this.loadContractDesk();
        if (this.view === '项目编号' && this.nav.includes('项目编号')) await this.loadProjectNumbers();
        if (this.view === '确认中心' && this.nav.includes('确认中心')) await this.loadChangeDrafts();
      } catch { /* 后台刷新失败时保留当前页面，不打断用户 */ }
    },
    onDocumentVisibilityChange() {
      if (document.visibilityState === 'visible') this.refreshVisibleBusinessData();
    },
    // 共同动作服务：助手卡片按钮统一分发到既有接口或对象页（与企微同一业务事实/授权）
    async runAssistantAction(act) {
      if (!act) return;
      // ① 显式跳转（后端已生成站内/HTTPS deepLink）优先
      if (act.href) { try { window.location.href = act.href; } catch { /* ignore */ } return; }
      const type = act.action || '';
      const ot = act.objectType || '';
      const oid = act.objectId || '';
      try {
        // ② open_* → 打开对象详情（网页内生办理路径）
        if (/^open_/.test(type) || ot) {
          if (ot === 'task' || type === 'open_task') {
            if (oid && oid !== '__all__') return await this.openTask({ task_id: oid });
            this.view = '我的任务'; return;
          }
          if (ot === 'project' || type === 'open_project') { if (oid) return await this.openProject(oid); this.view = '项目全景'; return; }
          if (ot === 'opportunity' || type === 'open_opportunity') { if (oid) return await this.openOpp(oid); this.view = '商机管理'; return; }
          if (ot === 'artifact' || type === 'open_file') {
            if (!oid) return this.showToast('文件标识缺失，请重新生成');
            window.location.assign('/api/files/' + encodeURIComponent(oid) + '/download');
            return;
          }
          this.view = '确认中心'; return;
        }
        // ③ 补全/修改商机草稿 → 手机轻表单（#draft=id），与企微同一草稿同一 requestId 幂等
        if (type === 'fill_draft' || type === 'edit_draft') {
          if (act.objectId) return this.openDraftPage(act.objectId);
          if (act.token) return this.showToast('请在企微点击「补全信息」卡补齐信息');
          return;
        }
        // ④ 确认类动作 → 确认中心（草稿确认/交接接收），复用后端同一确认接口
        if (type === 'confirm_draft' || type === 'receive_handoff' || type === 'approve_handoff' || type === 'confirm_import') {
          this.view = '确认中心'; if (!this.changeCenter.loaded) await this.loadChangeDrafts(); return;
        }
        // ⑤ 兜底：不显示原始 token，引导到工作台
        this.showToast('请在对应业务页办理');
      } catch (e) { this.showToast('操作失败：' + e.message); }
    },
    // ================= §13 商机转项目 =================
    async loadOppConversion(id) {
      const c = this.oppConvert;
      c.loading = true; c.error = null;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id) + '/conversion');
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') { c.error = '无权限查看该商机关联项目'; return; }
          if (r.code === 'NOT_FOUND') { c.projectId = null; c.projectNumber = null; return; }
          c.error = r.message || r.code || '加载失败';
        } else if (r && r.conversion) {
          c.projectId = r.conversion.projectId || null;
          c.projectNumber = r.conversion.projectNumber || null;
        } else {
          c.projectId = null; c.projectNumber = null;
        }
      } catch (e) {
        if (e.message === '未登录') return;
        // 404 = 未关联，视为无关联而非错误
        if (/404|NOT_FOUND/.test(String(e.message || ''))) { c.projectId = null; c.projectNumber = null; }
        else c.error = e.message;
      } finally { c.loading = false; }
    },
    async convertOpportunity(id) {
      const c = this.oppConvert;
      if (!id) return;
      if (c.converting) return;
      c.converting = true; c.msg = ''; c.error = null; c.open = false;
      try {
        const r = await this.fetchJSON('/api/opportunities/' + encodeURIComponent(id) + '/convert', {
          method: 'POST', body: JSON.stringify({ owners: {} }),
        });
        if (r && r.ok === false) {
          if (r.code === 'FORBIDDEN') this.showToast('无权限将商机转为项目（403）');
          else if (r.code === 'NOT_FOUND') this.showToast('商机不存在（404）');
          else if (r.code === 'BAD_GATEWAY' || r.code === 'UPSTREAM' || r.code === '502') this.showToast('下发项目失败（502），请稍后重试');
          else this.showToast('转为项目失败：' + (r.message || r.code));
          return;
        }
        const replayed = !!(r && r.replayed);
        c.projectId = (r && r.projectId) || null;
        c.projectNumber = (r && r.projectNumber) || null;
        c.replayed = replayed;
        if (replayed) {
          c.msg = '该商机已转过项目：编号 ' + (c.projectNumber || c.projectId || '—');
          this.showToast(c.msg);
        } else {
          c.msg = '已转为项目 ' + (c.projectNumber || '') + (c.projectId ? ('（' + c.projectId + '）') : '');
          this.showToast('已转为项目' + (c.projectNumber ? (' · ' + c.projectNumber) : ''));
        }
        // 写回：刷新商机看板与详情
        if (this.kanban && this.kanban.loaded) await this.loadKanban();
      } catch (e) {
        const msg = String(e.message || '');
        if (/403|权限|FORBIDDEN/.test(msg)) this.showToast('无权限将商机转为项目（403）');
        else if (/404|NOT_FOUND/.test(msg)) this.showToast('商机不存在（404）');
        else if (/502|BAD_GATEWAY|UPSTREAM/.test(msg)) this.showToast('下发项目失败（502），请稍后重试');
        else this.showToast('转为项目失败：' + msg);
      } finally { c.converting = false; }
    },
  },
  async mounted() {
    window.addEventListener('keydown', this.onWebAssistantEscape);
    window.addEventListener('focus', this.refreshVisibleBusinessData);
    document.addEventListener('visibilitychange', this.onDocumentVisibilityChange);
    // 先取账号列表，再用匿名 /api/session 判断登录态：
    // 已登录才 load()，未登录直接停在登录页，避免首屏请求受保护接口产生 401。
    await this.loadLogin();
    let sess = null;
    try { sess = await (await fetch('/api/session', { credentials: 'same-origin' })).json(); } catch { sess = null; }
    if (sess && sess.loggedIn) {
      this.loaded = true; await this.load();
      // 支持 #draft=<id> 直达草稿补全页（首屏解析，像 #view）
      let draftOpened = false;
      try { draftOpened = this.openDraftFromHash(); } catch { draftOpened = false; }
      // 支持 #view=页面 直达/巡检（如 #view=客户档案）
      if (!draftOpened) {
        try { const m = String(location.hash || '').match(/view=([^&]+)/); if (m) { const v = decodeURIComponent(m[1]); if (this.nav.includes(v)) this.view = v; } } catch { }
      }
      // 运行期 hash 变化：#draft=<id> 实时打开
      window.addEventListener('hashchange', () => { try { this.openDraftFromHash(); } catch { /* ignore */ } });
    }
    else { this.loggedIn = false; this.loading = false; }
  },
  beforeUnmount() {
    window.removeEventListener('keydown', this.onWebAssistantEscape);
    window.removeEventListener('focus', this.refreshVisibleBusinessData);
    document.removeEventListener('visibilitychange', this.onDocumentVisibilityChange);
    try { document.body.classList.remove('xiaoxin-open'); } catch { /* document is absent in unit tests */ }
  },
}).mount('#app');
