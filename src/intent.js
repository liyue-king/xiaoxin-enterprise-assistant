/**
 * 小新 · 意图理解层
 *
 * 职责：把自然语言 → 结构化指令
 *
 * 设计要点：
 *   1. LLM 只做「理解」，不做「执行」—— 它碰不到数据
 *   2. 输出必须是严格的 JSON，解析失败就降级到规则
 *   3. Provider 可替换：DeepSeek / WorkBuddy / 本地模型
 *
 * 安全边界：
 *   LLM 看到的是「用户说了什么」，不是「数据库里有什么」。
 *   数据只在执行阶段由本系统读取并裁剪，LLM 全程不接触业务数据。
 */
import { config } from './config.js';
import { createLogger } from './logger.js';

const log = createLogger(config.app.logLevel);

/** 支持的意图 */
export const INTENTS = {
  LIST_OPPORTUNITIES: 'list_opportunities',
  LIST_PROJECTS: 'list_projects',
  LIST_STALLED: 'list_stalled',
  LIST_TASKS: 'list_tasks',
  MARK_FOLLOWED: 'mark_followed',
  CHANGE_STAGE: 'change_stage',
  ADD_NOTE: 'add_note',
  CREATE_PROJECT: 'create_project',
  ADVANCE_STAGE: 'advance_stage',
  ORG_INFO: 'org_info',
  KB_SEARCH: 'kb_search',
  LIST_OVERDUE: 'list_overdue',
  SUBMIT_PROPOSAL: 'submit_proposal',
  REVIEW_DECIDE: 'review_decide',
  DAILY_REPORT: 'daily_report',
  PROJECT_PROGRESS: 'project_progress',
  KB_SUBMIT: 'kb_submit',
  KB_REVIEW_LIST: 'kb_review_list',
  KB_APPROVE: 'kb_approve',
  KB_REJECT: 'kb_reject',
  RULE_SUGGEST: 'rule_suggest',
  RULE_LIST: 'rule_list',
  RULE_ADOPT: 'rule_adopt',
  RULE_REJECT: 'rule_reject',
  RULE_TEMP: 'rule_temp',
  RULE_FREEZE: 'rule_freeze',
  NOTIFY_POLICY: 'notify_policy',
  FINANCE_RECORD: 'finance_record',
  FINANCE_INVOICE: 'finance_invoice',
  FINANCE_RECEIVE: 'finance_receive',
  FINANCE_LEDGER: 'finance_ledger',
  FINANCE_QUEUE: 'finance_queue',
  DASHBOARD: 'dashboard',
  OPP_CREATE: 'opp_create',
  OPP_FOLLOW: 'opp_follow',
  OPP_UPDATE: 'opp_update',
  HANDOFF: 'handoff',
  GROUP_SUMMARY: 'group_summary',
  MEETING_MINUTES: 'meeting_minutes',
  CONTRACT_GATE: 'contract_gate',
  TASK_ACCEPTANCE: 'task_acceptance',
  REMIND_LIST: 'remind_list',
  HELP: 'help',
  UNKNOWN: 'unknown',
};

const SYSTEM_PROMPT = `你是企业 CRM 助手的意图解析器。把用户的话转成 JSON 指令。

可用意图：
- list_opportunities  查商机列表
- list_projects       查项目列表
- list_stalled        查停滞/未跟进的商机
- list_tasks          查我的任务/待办
- mark_followed       标记某商机已跟进（需要 keyword）
- change_stage        改变商机或项目阶段（需要 keyword + stage）
- add_note            给项目追加记录（需要 keyword + note）
- create_project      新建项目/立项（需要 customer/businessType/workshop/requirement/source/deliveryDate）
- advance_stage       推进项目到下一阶段并自动派单（需要 keyword）
- org_info            询问岗位职责、组织架构、权限矩阵、命名规则、流程制度（keyword 可填岗位名或主题）
- kb_search           检索知识库（历史案例/技术资料/公司制度，keyword 为检索词）
- help                询问能做什么
- unknown             无法理解

阶段可选值（原样返回中文）：
商机：线索、初步对接、需求确认、方案阶段、商务谈判、合同签订、项目关闭、丢失
项目：信息收集、方案编制、报价审核、商务谈判、交付中、已关闭

严格只输出 JSON，不要 markdown 代码块，不要解释：
{"intent":"...","keyword":"...","stage":"...","note":"...","customer":"...","businessType":"...","workshop":"...","requirement":"...","source":"...","deliveryDate":"..."}

没有的字段就省略。keyword 是客户名或项目名的关键片段。

示例：
用户：老张手上那几个案子怎么样了
输出：{"intent":"list_opportunities"}

用户：德力那边我问过了
输出：{"intent":"mark_followed","keyword":"德力"}

用户：白云汽配那个项目推进到报价了
输出：{"intent":"change_stage","keyword":"白云汽配","stage":"报价审核"}

用户：恒精密客户说想加两台相机
输出：{"intent":"add_note","keyword":"恒精密","note":"客户说想加两台相机"}

用户：示例客户C
输出：{"intent":"list_projects","keyword":"示例客户C"}

用户：示例客户J那个项目
输出：{"intent":"list_projects","keyword":"示例客户J"}`;

/**
 * 调 LLM 解析意图
 * @returns {Promise<{intent:string, keyword?:string, stage?:string, note?:string}|null>}
 */
export async function parseIntent(text) {
  const { llm } = config;
  if (!llm.apiKey) {
    log.debug('未配置 LLM，跳过意图解析');
    return null;
  }

  const body = {
    model: llm.model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: text },
    ],
    temperature: 0,
    max_tokens: 200,
    response_format: { type: 'json_object' },
  };

  try {
    const res = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${llm.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(llm.timeoutMs),
    });

    if (!res.ok) {
      const err = await res.text();
      log.warn(`LLM 返回 ${res.status}: ${err.slice(0, 200)}`);
      return null;
    }

    const json = await res.json();
    const raw = json.choices?.[0]?.message?.content ?? '';

    // 容错：去掉可能的 markdown 包裹
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    const parsed = JSON.parse(cleaned);

    if (!parsed.intent) return null;
    log.debug(`LLM 解析: ${text} -> ${JSON.stringify(parsed)}`);
    return parsed;
  } catch (err) {
    log.warn(`LLM 解析失败，降级到规则: ${err.message}`);
    return null;
  }
}

/** 健康检查：LLM 是否可用 */
export async function checkLlm() {
  const { llm } = config;
  if (!llm.apiKey) return { ok: false, reason: '未配置 API Key' };
  try {
    const res = await fetch(`${llm.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${llm.apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}
