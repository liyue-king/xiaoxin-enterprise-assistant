import { listProjectNumbers, generateProjectNumber } from '../collab/projectNumbers.js';
export const capabilities = [
  { id: 'CAP-117', name: 'project.number.list', mode: 'READ',
    description: '查询项目已有编号和已登记编号，按名称或编号搜索，返回允许使用的类型缩写。',
    params: { q: { type: 'string', description: '项目名称或编号关键词' } },
    handler: listProjectNumbers },
  { id: 'CAP-118', name: 'project.number.generate', mode: 'WRITE', roles: ['admin', 'partner', 'sales'],
    description: '确认后登记项目编号：类型缩写-两位年份-三位序号，例如 AI-26-001。保留已有编号，不创建项目任务。',
    params: { name: { type: 'string', required: true, description: '完整项目名称' },
      businessType: { type: 'string', required: true, description: 'IV工业视觉、AI智慧视觉、SP智慧园区或AGV集成' } },
    handler: generateProjectNumber },
];
