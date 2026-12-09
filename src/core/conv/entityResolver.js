// 实体解析：把用户口语里的公司描述清洗成关键词，并查 CRM 候选（B02 缺口）
import * as CRM from '../crm/interactions.js';

const INSTRUCTION = /(查个|查一下|查下|查|你|帮我|请|麻烦|找|搜|完整|抬头|台头|全称|给我|确认|一下|看看|核对|公司名称|客户名称|公司全名)/g;

export function cleanCompanyQuery(text) {
  let s = String(text || '').trim();
  s = s.replace(INSTRUCTION, ' ').replace(/[，,。；;：:]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^个\s+|\s+个$/g, '').trim();
  return s.slice(0, 30).trim();
}

export async function resolveCompany(user, rawText) {
  const keyword = cleanCompanyQuery(rawText);
  if (!keyword) return { ok: false, keyword: '', candidates: [] };
  let candidates = [];
  try { candidates = await CRM.searchCompanies(user, keyword); } catch { candidates = []; }
  return { ok: candidates.length > 0, keyword, candidates: (candidates || []).slice(0, 5) };
}
