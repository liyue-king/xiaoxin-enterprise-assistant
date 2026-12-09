// CAP-002：自然语言→候选能力路由（只返回候选，不执行写）。
import { findTools } from '../agent/toolCatalog.js';

export const capabilities = [
  {
    id: 'CAP-002',
    name: 'agent.dispatch',
    description: '把自然语言请求路由到候选业务能力（只返回候选及参数提示，不直接执行写）。',
    intentExamples: ['帮我处理这个事项', '这个应该用哪个功能'],
    params: { text: { type: 'string', required: true, description: '用户原话' } },
    mode: 'DISPATCH',
    handler: async (user, params) => ({ candidates: findTools(params.text, 8) }),
  },
];
