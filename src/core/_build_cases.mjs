// 从真实项目生成历史案例库条目，合并进 knowledge.json（幂等：按 id 去重）
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const kbPath = join(__dirname, 'knowledge.json');
const rawPath = join(__dirname, '..', '..', '_projects_raw.json');
const kb = JSON.parse(readFileSync(kbPath, 'utf8'));
const projects = JSON.parse(readFileSync(rawPath, 'utf8').replace(/^\uFEFF/, ''));

const TYPE_LABEL = {
  VISION: '工业视觉', SOP_AI: 'SOP视觉AI识别', DASHBOARD: '可视化平台',
  AGV: 'AGV集成', SMART_PARK: '智慧园区', AI_VISION: 'AI智慧视觉',
};
const STAGE_SOLD = new Set(['DONE', 'COMMERCIAL', 'DELIVERING', 'ACCEPTANCE']);

// 先移除旧的 case 条目，重建
kb.entries = kb.entries.filter((e) => e.category !== 'cases');

let n = 0;
for (const p of projects) {
  const typeLabel = TYPE_LABEL[p.type] || p.type || '';
  const req = String(p.req || '').trim();
  // 过滤明显的非需求文本（过短/占位）
  const reqOk = req && req.length >= 6 && !/^(项目延期|待确认|暂无)/.test(req);
  const keywords = [
    typeLabel, p.company || '', p.workshop || '',
    // 从需求里取 2-gram 关键词补充
  ].filter(Boolean);
  if (!p.number) continue;

  const title = `历史案例：${p.name}`;
  const text =
    `项目名称：${p.name}\n` +
    `项目编号：${p.number}\n` +
    `客户：${p.company || '未知'}｜业务类型：${typeLabel}｜车间/区域：${p.workshop || '未填'}\n` +
    (reqOk ? `需求要点：${req}\n` : '') +
    `当前阶段：${stageLabel(p.stage)}\n` +
    `（来源：Twenty 项目库真实数据）`;

  kb.entries.push({
    id: `case-${p.number}`,
    category: 'cases',
    title,
    keywords,
    text,
  });
  n++;
}

function stageLabel(s) {
  const M = { DESIGNING:'方案设计', COMMERCIAL:'商务阶段', FIELD_TEST:'现场测试', DONE:'已完成',
    SHELVED:'项目搁置', REQ_COLLECTING:'收集需求', BIDDING:'项目招标', COLLECTING:'信息收集',
    PROPOSAL:'方案编制', QUOTING:'报价审核', NEGOTIATION:'商务谈判', DELIVERING:'交付中', CLOSED:'已关闭' };
  return M[s] || s;
}

kb.updatedAt = new Date().toISOString().slice(0, 10);
writeFileSync(kbPath, JSON.stringify(kb, null, 2), 'utf8');
console.log(`写入 ${n} 条历史案例，知识库共 ${kb.entries.length} 条`);
