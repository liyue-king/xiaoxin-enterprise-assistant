// 有界模型工具循环：按本轮文本召回工具 → 模型选择 → 受控执行 → 结果回传。
// 安全：WRITE/APPROVE 没有服务端 confirmationToken 时绝不执行。
import { config } from '../../config.js';
import { createLogger } from '../../logger.js';
import { listToolSchemas, executeTool } from './toolCatalog.js';
import { recordTool } from './trace.js';

const log = createLogger(config.app.logLevel);
const MAX_ROUNDS = 3;
const MAX_TOOLS = 8;
const MAX_TOOL_MESSAGE_CHARS = 4000;

function boundedToolMessage(value) {
  const full = JSON.stringify(value ?? null);
  if (full.length <= MAX_TOOL_MESSAGE_CHARS) return full;
  const envelope = {
    status: 'partial',
    ok: false,
    code: 'TOOL_RESULT_TRUNCATED',
    message: '工具结果过长，已截断。不得把截断结果当作完整列表或完整事实。',
    originalStatus: String(value?.status || ''),
    originalCode: value?.code == null ? null : String(value.code),
    preview: '',
  };
  let previewLength = MAX_TOOL_MESSAGE_CHARS - JSON.stringify(envelope).length - 32;
  while (previewLength > 0) {
    envelope.preview = full.slice(0, previewLength);
    const encoded = JSON.stringify(envelope);
    if (encoded.length <= MAX_TOOL_MESSAGE_CHARS) return encoded;
    previewLength = Math.floor(previewLength * 0.8);
  }
  return JSON.stringify({
    status: 'partial',
    ok: false,
    code: 'TOOL_RESULT_TRUNCATED',
    message: '工具结果过长，已截断。',
  });
}

const SYSTEM = `你是企业助手小新。你可以使用工具查询真实业务数据；工具返回是唯一事实来源，禁止编造。
规则：
1. 只调用与本轮用户请求相关的工具，最多 ${MAX_TOOLS} 个。
2. 写/审批类工具没有服务端确认 token 会被拒绝；不要假装成功，应回复“需要确认/请确认”。
3. 返回简洁中文；引用真实对象ID/编号；失败要说明具体原因。
4. 不要执行任何不在工具列表中的操作。`;

export async function runToolLoop({
  user,
  text,
  state,
  recent,
  memory = '',
  conversationMemory = [],
}) {
  if (!config.llm.ready) return null;
  const tools = listToolSchemas({ user }).filter(t => t.mode === 'READ' && /^(crm\.|opportunity\.|project\.|task\.)/.test(t.name));
  if (!tools.length) return null;
  const providerNameByToolName = new Map(
    tools.map((tool) => [tool.name, tool.name.replace(/[^A-Za-z0-9_-]/g, '__')]),
  );
  const toolNameByProviderName = new Map(
    tools.map((tool) => [providerNameByToolName.get(tool.name), tool.name]),
  );
  const toolDefs = tools.map((t) => ({
    type: 'function',
    function: {
      name: providerNameByToolName.get(t.name),
      description: t.description,
      parameters: t.input_schema,
    },
  }));
  const recentText = (recent || []).slice(-8).map((m) => `${(m.role || m.sender) === 'assistant' ? '助手' : '用户'}：${m.content}`).join('\n');
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `当前任务状态：${JSON.stringify({ task: state?.task || null, activeEntities: (state?.activeEntities || []).slice(0, 5) })}\n长期记忆：\n${String(memory || '（无）').slice(0, 2400)}\n已持久化对话摘要：\n${(conversationMemory || []).slice(-12).map((item) => String(item.content || '').slice(0, 500)).filter(Boolean).join('\n') || '（无）'}\n近期对话：\n${recentText || '（无）'}\n用户：${text}` },
  ];
  let used = 0;
  const timeoutMs = Math.max(1000, Number(config.llm.timeoutMs) || 30000);
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llm.apiKey}` },
        body: JSON.stringify({ model: config.llm.model, messages, temperature: 0, tools: toolDefs, tool_choice: 'auto', max_tokens: 700 }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const rateLimited = res.status === 429;
        const detail = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        log.warn(`agent tool loop model error: HTTP ${res.status} ${detail.slice(0, 500)}`);
        const retryable = rateLimited || res.status === 400 || res.status === 408 || res.status >= 500;
        return {
          reply: rateLimited
            ? '模型服务当前限流，请稍后重试；本次没有执行写操作。'
            : (retryable
              ? `模型服务暂时无法完成本次处理（HTTP ${res.status}），请稍后重试；本次没有执行写操作。`
              : `模型服务拒绝本次请求（HTTP ${res.status}）；本次没有执行写操作。`),
          toolTrace: [],
          retryable,
          errorCode: rateLimited ? 'RATE_LIMITED' : 'MODEL_HTTP_ERROR',
        };
      }
      const json = await res.json();
      const msg = json.choices?.[0]?.message || {};
      messages.push(msg);
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (!calls.length) return { reply: msg.content || '', toolTrace: messages.filter((m) => m.role === 'tool').map((m) => m.content) };
      for (const call of calls) {
        if (used >= MAX_TOOLS) return { reply: '本次工具调用次数达到上限，请缩小问题范围。', toolTrace: [] };
        used += 1;
        let args = {};
        try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
        const internalName = toolNameByProviderName.get(call.function?.name) || call.function?.name;
        const out = await executeTool(internalName, user, args);
        recordTool({ name: 'toolLoop.' + String(internalName || ''), capabilityId: out.capabilityId || out.tool?.capabilityId || '', ok: out.ok !== false, resultRef: out.result?.id || out.id || null, errorCode: out.code || null });
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: boundedToolMessage(out),
        });
        if (out.code === 'CONFIRMATION_REQUIRED') {
          return { reply: '这个操作需要你确认后才能执行；请先看清对象和参数再确认。', toolTrace: [out] };
        }
      }
    }
    return { reply: '信息较多，我先查到这一步；可以继续缩小范围。', toolTrace: [] };
  } catch (e) {
    log.warn('agent tool loop failed: ' + e.message);
    const timedOut = e?.name === 'AbortError' || e?.name === 'TimeoutError';
    return {
      reply: timedOut
        ? '模型响应超时，请稍后重试；本次没有执行写操作。'
        : '模型或工具服务暂时不可用，请稍后重试；本次没有执行写操作。',
      toolTrace: [],
      retryable: true,
      errorCode: timedOut ? 'MODEL_TIMEOUT' : 'TOOL_LOOP_FAILED',
    };
  }
}
