/**
 * Xiaoxin · 对话规划器 planTurn(context)（V3 §4.1/§6.3/§15.1）
 *
 * 输入 context：{ user, topic, state, recent, text }
 * 输出结构化计划：
 *   { mode, intent, slot_updates, clarification, proposed_action, reply_hint, entities }
 *   mode ∈ natural | query | collect | draft | action | recover
 *
 * 旧的 intent.js(parseIntent 单句) 作为「无上下文」兜底；这里优先用带上下文的 LLM，
 * 规则只兜底确定操作（确认/取消/帮助/切话题），不再把所有话硬压成固定命令（§4.1）。
 */
import { config } from '../../config.js';
import { createLogger } from '../../logger.js';

const log = createLogger(config.app.logLevel);

// 确定操作（规则优先，保证稳定）
export function detectDeterministic(text) {
  const t = String(text || '').trim();
  if (/^(帮助|help|\?|？|能做什么|怎么用)$/i.test(t)) return { kind: 'help' };
  if (/^(ping|在吗|在不在)$/i.test(t)) return { kind: 'ping' };
  if (/^(确认|确认立项|就按这个建|就这个|可以|好的?就这个|确认创建|确认提交|确认提交人员调整|确认提交调整|确认建任务|确认导入|确认日报|确认登记|确认登记引荐|确认引荐|确认记录跟进|确认这次金额修改|确认保存这次走访|确认这次拜访|对，记上|确认保存|确认添加|按现在的内容登记|就按没联系人登记)$/.test(t))
    return { kind: 'confirm' };
  if (/^(取消|算了|不用了|不要了|先不|撤销)$/.test(t)) return { kind: 'cancel' };
  if (/^(继续修改|修改|改一下|等一下|先不改)$/.test(t)) return { kind: 'modify' };
  const sw = t.match(/^(?:切换到|说回|回到|聊回)\s*(.+)$/);
  if (sw) return { kind: 'switch_topic', keyword: sw[1].trim() };
  return null;
}

const PLAN_PROMPT = `你是企业助理 Xiaoxin 的对话规划器。结合"当前工作状态"和"最近对话"，判断用户这句该怎么处理，输出严格 JSON。

可选 mode：
- query   查询类（项目进展/商机/任务/知识/组织架构/职责/客户）
- collect 正在收集某个已开始的草稿（立项/走访/新客户/商机）
- action  用户要执行一个正式动作（改阶段/提交方案/审核/延期/立项确认/确认登记）
- natural 闲聊或概念解释
- clarify 信息不足或指代不明，需要追问

可选 intent（尽量填写）：
query_project | query_opportunity | query_customer | query_task | query_knowledge | query_org
record_visit | create_customer | create_opportunity | create_intake | daily_report | other

关键判定规则（必须遵守）：
1. “新客户/接触了一个新客户/记录一个新客户/去了某客户/走访/拜访/走了一趟” → record_visit 或 create_customer；**绝不能当成 create_intake（立项）**。
2. “新加商机/新建商机/新增商机” → create_opportunity。
3. 只有用户明确说“立项/立个项目/新项目”才是 create_intake。
4. 用户说“我的项目/项目/商机/工作台/我的任务/知识库/组织架构”是 query，不要当成草稿补充。
5. 模糊公司名不要猜；entities 保留用户原词。

严格输出 JSON：
{"mode":"...","intent":"...","slot_updates":{"customer":"","company":"","contact":"","contactTitle":"","workshop":"","requirement":"","source":"","deliveryDate":"","summary":"","date":"","amountYuan":"","closeDate":""},"clarification":"","proposed_action":{"type":"","target":"","summary":""},"entities":[""]}
只填有把握的字段，没有的留空/空对象。businessType 只能是 工业视觉/SOP视觉AI识别/可视化平台/AGV集成。日期转 YYYY-MM-DD（今天是 {TODAY}）。`;

function extractJson(raw) {
  let s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

/** LLM 带上下文规划；JSON 非法时重试一次，仍失败返回 null 由规则兜底 */
async function llmPlan(ctx) {
  if (!config.llm.ready) return null;
  const stateBrief = {
    draft: ctx.state?.draft || null,
    task: ctx.state?.task || null,
    activeEntities: (ctx.state?.activeEntities || []).slice(0, 6),
    pendingAction: ctx.state?.pendingAction || null,
  };
  const recent = (ctx.recent || []).slice(-8).map((m) => `${m.sender === 'user' ? '用户' : '助理'}：${m.content}`);
  const today = new Date().toISOString().slice(0, 10);
  const sys = PLAN_PROMPT.replace('{TODAY}', today);
  const userContent =
    `【当前工作状态】${JSON.stringify(stateBrief)}\n` +
    `【最近对话】\n${recent.join('\n') || '（无）'}\n` +
    `【用户本轮】${ctx.text}\n` +
    `请只输出一个合法 JSON 对象，不要 markdown、不要解释、不要截断。`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llm.apiKey}` },
        body: JSON.stringify({
          model: config.llm.model,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: userContent + (attempt ? '\n上一次输出不是合法 JSON，请严格输出 JSON。' : '') },
          ],
          temperature: 0,
          max_tokens: 900,
          response_format: { type: 'json_object' },
        }),
        signal: AbortSignal.timeout(config.llm.timeoutMs),
      });
      if (!res.ok) continue;
      const json = await res.json();
      const raw = json.choices?.[0]?.message?.content ?? '';
      const parsed = extractJson(raw);
      if (parsed && parsed.mode) return parsed;
    } catch (err) {
      log.warn(`planTurn LLM 失败（attempt ${attempt + 1}）: ${err.message}`);
    }
  }
  return null;
}

/**
 * 主入口。
 * ctx: { user, text, state, recent }
 * @returns plan
 */
export async function planTurn(ctx) {
  const det = detectDeterministic(ctx.text);
  if (det) return { mode: 'action', deterministic: det.kind, ...det };

  const p = await llmPlan(ctx);
  if (p && p.mode) {
    return {
      mode: p.mode,
      intent: p.intent || '',
      slot_updates: p.slot_updates || {},
      clarification: p.clarification || '',
      proposed_action: p.proposed_action || null,
      entities: Array.isArray(p.entities) ? p.entities : [],
      source: 'llm',
    };
  }

  // 无 LLM：降级为 query 透传（交给旧 router 规则/意图层）
  return { mode: 'query', intent: '', passive: true, source: 'fallback' };
}
