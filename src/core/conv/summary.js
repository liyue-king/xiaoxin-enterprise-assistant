/**
 * Xiaoxin · 会话摘要 L3（V3 §5.3/§6）
 *
 * 增量摘要：超过阈值时把较早消息压缩为摘要，保留「确定事实 / 用户计划 / 待确认 / 来源」区别。
 * 跨天恢复：非活跃后再次对话，用摘要提供「昨天讨论的是…」线索，但当前事实必须重新查询（不把旧摘要当事实）。
 *
 * 摘要保存于 topic_state.summary（纯文本），并记录覆盖到哪条消息，避免重复摘要。
 */
import { getState, saveState } from './store.js';
import { recentMessages } from './messages.js';
import { config } from '../../config.js';
import { createLogger } from '../../logger.js';

const log = createLogger(config.app.logLevel);
const WINDOW = 12; // 最近窗口条数（L1）

/**
 * 生成/更新摘要（后台可用）。取窗口外较旧消息做增量摘要。
 * 无 LLM 时用规则压缩（丢弃寒暄，保留含关键实体/日期的句子）。
 */
export async function updateSummary(topicId) {
  const state = getState(topicId);
  const all = recentMessages(topicId, 40);
  const covered = state.summaryCovered || 0;
  const older = all.slice(0, Math.max(0, all.length - WINDOW));
  const fresh = older.slice(covered);
  if (!fresh.length) return state.summary || '';

  let newText;
  const prev = state.summary || '';
  if (config.llm.ready) {
    newText = await llmSummary(prev, fresh);
  }
  if (!newText) {
    // 无 LLM 或 LLM 失败/空 → 规则压缩兜底
    newText = ruleSummary(prev, fresh);
  }
  if (newText) {
    saveState(topicId, { summary: newText, summaryCovered: older.length });
  }
  return newText || prev;
}

async function llmSummary(prev, msgs) {
  const convo = msgs.map((m) => `${m.sender === 'user' ? '用户' : '助理'}：${m.content}`).join('\n');
  try {
    const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llm.apiKey}` },
      body: JSON.stringify({
        model: config.llm.model,
        messages: [
          {
            role: 'system',
            content:
              '把对话压缩为不超过120字的摘要，区分【已确定事实】【用户计划】【待确认】，保留项目名与关键数字；不要编造。已知摘要：' + (prev || '无'),
          },
          { role: 'user', content: convo },
        ],
        temperature: 0,
        max_tokens: 300,
      }),
      signal: AbortSignal.timeout(config.llm.timeoutMs),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return (json.choices?.[0]?.message?.content || '').trim() || null;
  } catch (e) {
    log.warn(`摘要 LLM 失败：${e.message}`);
    return null;
  }
}

function ruleSummary(prev, msgs) {
  // 只保留含实体/日期/需求关键词的句子
  const keep = msgs
    .filter((m) => m.sender === 'user')
    .map((m) => String(m.content))
    .filter((c) => /客户|项目|车间|需求|检测|交付|\d{1,2}月|报价|方案|任务|[A-Z]+\d/.test(c))
    .slice(-4)
    .join('；');
  const merged = [prev, keep].filter(Boolean).join('；');
  return merged.slice(-240);
}

/**
 * 跨天/非活跃恢复的引导语（M11：摘要只是历史线索，不是最新进度；当前事实必须重新查询）。
 */
export function resumeHint(state) {
  if (state?.summary) {
    return `（续聊：之前讨论过——${state.summary}。以上仅为历史线索，我会按最新记录重新核对后再回答，不照搬旧结论。）\n`;
  }
  return '';
}
