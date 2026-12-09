// Q10：知识库技能/工具注册表（供后续大模型调用；当前只登记能力与状态，不执行外部操作）。
export const SKILLS = Object.freeze([
  { id: 'extract_contract', name: '合同要素提取', input: 'fileId', output: '合同号/客户/金额/条款 JSON', available: false, note: '需 M2 AI 提取' },
  { id: 'extract_minutes', name: '纪要行动项提取', input: 'fileId/text', output: '行动项列表', available: false, note: '需 M2 AI 提取' },
  { id: 'edit_ppt', name: '修改PPT', input: 'fileId + instruction', output: '新PPT文件', available: false, note: '需 Office/skill 执行器' },
  { id: 'doc_archive', name: '产出归档', input: 'fileId + category', output: '知识库文档记录', available: true, note: '知识库入库/检索已可用' },
]);

export function listSkills() {
  return { ok: true, items: SKILLS.map((s) => ({ ...s })), note: '技能执行器（改PPT/合同提取）为二期，当前只登记与检索；知识库入库/全文检索可用。' };
}
