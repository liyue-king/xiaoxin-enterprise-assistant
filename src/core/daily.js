/**
 * Xiaoxin · 日报联动项目进度（对应《完整实施方案》§4.4、能力 R09）
 *
 * 流程：员工提交日报 → 结构化提取（项目/任务/完成事实/阻塞/下一步/证据）
 *       → 关联真实项目 → 预览确认（默认）或管理员批准规则自动归档 → 归档并更新进度。
 *
 * 铁律（§4.4）：
 *   · 「计划完成」与「已经完成」严格分开，不把计划当完成
 *   · 进度百分比来自可核验子任务权重或人工确认，不从语气猜
 *   · 关联不明（多项目/同名）必须要求选择，不硬绑
 *   · 阶段完成、合同签订、报价审批等仍需授权动作，日报不替人审批
 *
 * 存储用 JSON 文件（data/reports.json），字段对齐 §8.4 progress_reports。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { createLogger } from '../logger.js';
import { ensureCollab, nowSql } from './collab/schema.js';
import { check as gateCheck, IMPLEMENT_ACTIONS } from './collab/implementationGate.js';

const _collab = { ensureCollab, nowSql };

/** 日报推进实施阶段的合同实施门禁（任务书 §6/§7）。返回 gate 结果。 */
function dailyImplementationGate(user, projectId) {
  return gateCheck(user, projectId, IMPLEMENT_ACTIONS.DAILY_ADVANCE, {});
}

const log = createLogger(config.app.logLevel);
const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', 'data');
const TEST_MODE = Boolean(process.env.NODE_TEST_CONTEXT);
const STORE_PATH = TEST_MODE
  ? join(DATA_DIR, `reports.test.${process.pid}.json`)
  : join(DATA_DIR, 'reports.json');

let state = { reports: [] };
let loaded = false;
function load() {
  if (loaded) return;
  try {
    if (existsSync(STORE_PATH)) state = JSON.parse(readFileSync(STORE_PATH, 'utf8'));
    state.reports ||= [];
  } catch {
    state = { reports: [] };
  }
  loaded = true;
}
function persist() {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STORE_PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}
export function __resetDailyForTest() {
  state = { reports: [] };
  loaded = true;
  try {
    if (existsSync(STORE_PATH)) writeFileSync(STORE_PATH, '{"reports":[]}', 'utf8');
  } catch {
    /* ignore */
  }
}

/** 今日 YYYY-MM-DD（上海时区） */
export function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

const EXTRACT_PROMPT = `你是企业日报提取助手。把员工的日报整理成结构化 JSON。
只输出 JSON，不要 markdown：
{"project":"项目关键字或空","done":[{"what":"已完成的事实"}],"doing":[{"what":"进行中的事"}],"blockers":[{"what":"阻塞或风险"}],"plan":[{"what":"明日计划（未完成）"}],"needHelp":"需要的协助或空"}
规则：
1. 「计划/明天要做」放进 plan，绝不放进 done（计划≠完成）
2. 只有明确"已完成/已提交/已通过"才进 done
3. 不编造；没提到的字段给空数组/空串
4. 最多各 10 条`;

/**
 * 结构化提取（LLM）。无 LLM 返回 null，由上层走人工结构化输入。
 */
export async function extractDaily(text) {
  const { llm } = config;
  if (!llm.apiKey) return null;
  try {
    const res = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llm.apiKey}` },
      body: JSON.stringify({
        model: llm.model,
        messages: [
          { role: 'system', content: EXTRACT_PROMPT },
          { role: 'user', content: text },
        ],
        temperature: 0,
        max_tokens: 800,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(llm.timeoutMs),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const raw = json.choices?.[0]?.message?.content ?? '';
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    const parsed = JSON.parse(cleaned);
    return normalizeDaily(parsed);
  } catch (err) {
    log.warn(`日报提取失败：${err.message}`);
    return null;
  }
}

/** 规定化：确保字段是数组/字符串 */
export function normalizeDaily(d) {
  const arr = (x) => (Array.isArray(x) ? x.filter((i) => i && String(i.what ?? i).trim()) : []);
  return {
    project: String(d?.project || '').trim(),
    done: arr(d?.done),
    doing: arr(d?.doing),
    blockers: arr(d?.blockers),
    plan: arr(d?.plan),
    needHelp: String(d?.needHelp || '').trim(),
  };
}

/**
 * 关联项目：按关键字在真实项目里匹配。
 * @returns { kind:'unique'|'ambiguous'|'none', project?, candidates? }
 */
export function matchProject(keyword, projects) {
  if (!keyword) return { kind: 'none' };
  const k = String(keyword).toLowerCase();
  const hits = (projects || []).filter(
    (p) =>
      String(p.name || '').toLowerCase().includes(k) ||
      String(p.projectNumber || '').toLowerCase().includes(k) ||
      String(p.company?.name || '').toLowerCase().includes(k),
  );
  if (hits.length === 1) return { kind: 'unique', project: hits[0] };
  if (hits.length > 1) return { kind: 'ambiguous', candidates: hits };
  return { kind: 'none' };
}

/** 渲染预览（确认前展示，标注来源与待确认项） */
export function renderDailyPreview(report, projectInfo) {
  const fmt = (arr, tag) => (arr.length ? `**${tag}**\n` + arr.map((i) => `· ${i.what ?? i}`).join('\n') : null);
  const parts = [];
  if (projectInfo) parts.push(`📁 关联项目：${projectInfo.name}（${projectInfo.projectNumber}）`);
  else parts.push('📁 关联项目：**待确认**（未匹配到唯一项目，请补充项目关键字）');
  const body = [
    fmt(report.done, '✅ 已完成事实'),
    fmt(report.doing, '🔧 进行中'),
    fmt(report.blockers, '⚠️ 阻塞/风险'),
    fmt(report.plan, '📅 明日计划（未完成）'),
    report.needHelp ? `🙋 需要协助：${report.needHelp}` : null,
  ].filter(Boolean);
  return (
    `📝 日报提取预览（${today()}）\n\n` +
    parts.join('\n') +
    '\n\n' +
    (body.length ? body.join('\n\n') : '（未提取到结构化内容）') +
    '\n\n_计划不等于完成；确认后归档。回复 **确认日报** 归档，或回复 **取消**。_'
  );
}

/** 归档一条日报（确认后）。返回归档记录
 *  A06 幂等：传入 requestId 时以 actions 表幂等键 daily:<projectId>:<requestId> 去重，
 *  同 requestId 二次提交直接回放首次记录（replayed:true），不新增。
 *  无 requestId 时不去重（前端应传 requestId）。
 *  任务书 §6/§7：日报触发阶段推进到履约（advanceImplementation=true）时先过合同实施门禁，
 *  被拦截则不归档/不推进（返回 {ok:false,code,blockers}），服务端不可绕过。 */
export function archiveReport({ user, report, project, requestId, advanceImplementation = false }) {
  load();
  // ---- 实施门禁（仅当日报被视为推进实施阶段时）----
  if (advanceImplementation && project?.id) {
    const gate = dailyImplementationGate(user, project.id);
    if (!gate.allowed) {
      return {
        ok: false,
        code: gate.blockers[0]?.code || 'IMPLEMENTATION_BLOCKED',
        blocked: true,
        blockers: gate.blockers,
        contractId: gate.contractId,
        message: `未通过合同实施门禁，日报不能推进实施：${gate.blockers.map((b) => b.message).join('；')}`,
      };
    }
  }
  // ---- requestId 幂等 ----
  if (requestId != null && String(requestId).trim() !== '') {
    const key = `daily:${project?.id || 'none'}:${String(requestId).trim()}`;
    try {
      const { ensureCollab, nowSql } = _collab;
      const db = ensureCollab();
      const info = db.prepare(
        'INSERT OR IGNORE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?,?,?,?)',
      ).run(key, user?.name || null, 'daily.archive', project?.id || null, null, 'PENDING', null, nowSql());
      if (Number(info.changes) === 0) {
        // 已存在：回放首次结果
        const row = db.prepare('SELECT result FROM actions WHERE id=?').get(key);
        let first = null;
        try { first = row && row.result ? JSON.parse(row.result) : null; } catch { /* ignore */ }
        if (first) return { ...first, replayed: true };
        // 结果缺失（理论上不会）：从落盘记录按 requestId 找回
        const existing = state.reports.find((r) => r.requestId === String(requestId).trim());
        if (existing) return { ...existing, replayed: true };
      }
    } catch { /* 幂等表不可用则退化为普通归档 */ }
  }
  const rec = {
    id: `rpt-${Date.now()}-${state.reports.length + 1}`,
    userId: user.userid,
    userName: user.name,
    date: today(),
    projectId: project?.id || null,
    projectNumber: project?.projectNumber || null,
    projectName: project?.name || null,
    done: report.done,
    doing: report.doing,
    blockers: report.blockers,
    plan: report.plan,
    needHelp: report.needHelp,
    confirmedAt: new Date().toISOString(),
    source: 'daily',
    requestId: requestId != null && String(requestId).trim() !== '' ? String(requestId).trim() : null,
  };
  state.reports.push(rec);
  persist();
  // 回填幂等结果（供后续回放）
  if (rec.requestId) {
    try {
      const { ensureCollab } = _collab;
      ensureCollab().prepare('UPDATE actions SET status=?, result=? WHERE id=?').run(
        'DONE', JSON.stringify(rec), `daily:${rec.projectId || 'none'}:${rec.requestId}`,
      );
    } catch { /* ignore */ }
  }
  return rec;
}

/** 取某项目最近日报（用于「项目进度」汇总） */export function reportsForProject(projectId, limit = 5) {
  load();
  return state.reports.filter((r) => r.projectId === projectId).slice(-limit).reverse();
}

/** 取某人最近日报 */
export function reportsForUser(userId, limit = 5) {
  load();
  return state.reports.filter((r) => r.userId === userId).slice(-limit).reverse();
}

/** 渲染日报归档回执 */
export function renderArchiveReceipt(rec) {
  return (
    `✅ 日报已归档（${rec.date}）\n` +
    `**${rec.userName}**` +
    (rec.projectNumber ? ` · ${rec.projectName}（${rec.projectNumber}）` : '') +
    `\n已完成 ${rec.done.length} 项，进行中 ${rec.doing.length} 项，阻塞 ${rec.blockers.length} 项。` +
    (rec.blockers.length ? `\n⚠️ 已记录阻塞并提示负责人与管理员关注。` : '')
  );
}
