/**
 * Xiaoxin · 指代与列表解析（V3 §5.2）
 *
 * 保存最近实体集合（项目/商机/任务/人员 + 来源消息），解析「第二个」「那个项目」「他」。
 * 多候选只问必要问题，不擅自选人（M03）。
 */

const ORDINALS = { 第一: 0, 第二: 1, 第三: 2, 第四: 3, 第五: 4, '1': 0, '2': 1, '3': 2, '4': 3, '5': 4, 一: 0, 二: 1, 三: 2, 四: 3, 五: 4 };

/** 抽取序号（"第二个"→索引1，"第三个"→2，"第2个"→1） */
export function detectOrdinal(text) {
  const t = String(text || '');
  const m = t.match(/第\s*([一二三四五1-5])\s*个?/);
  if (!m) return null;
  const key = m[1];
  return key in ORDINALS ? ORDINALS[key] : null;
}

/**
 * 解析指代。
 * @param text 用户话
 * @param entities 最近实体快照 [{type,name,id,...}]
 * @param people 候选人员（用于"他/她"）
 * @returns { kind:'ordinal'|'single'|'person_ambiguous'|'person_unique'|'none', entity?, candidates? }
 */
export function resolveReference(text, entities = [], people = []) {
  const t = String(text || '');
  const ord = detectOrdinal(t);
  if (ord != null) {
    if (entities[ord]) return { kind: 'ordinal', index: ord, entity: entities[ord] };
    return { kind: 'ordinal_oob', index: ord };
  }
  // "那个项目/这个/它"：唯一候选才解析
  if (/那个|这个|它|刚才那个|上一个/.test(t)) {
    if (entities.length === 1) return { kind: 'single', entity: entities[0] };
    if (entities.length > 1) return { kind: 'ambiguous', candidates: entities };
    return { kind: 'none' };
  }
  // "他/她"：候选人员唯一才解析，多个只问（M03）
  if (/(他|她)(?![们])/.test(t)) {
    const uniq = [...new Set(people.filter(Boolean))];
    if (uniq.length === 1) return { kind: 'person_unique', person: uniq[0] };
    if (uniq.length > 1) return { kind: 'person_ambiguous', candidates: uniq };
    return { kind: 'none' };
  }
  return { kind: 'none' };
}

/** 生成"你指A还是B？"的澄清问句 */
export function clarifyReference(ref) {
  if (ref.kind === 'ambiguous') {
    return `你指的是哪一个？\n` + ref.candidates.map((e, i) => `${i + 1}. ${e.name || e.id}`).join('\n');
  }
  if (ref.kind === 'person_ambiguous') {
    return `你指${ref.candidates.slice(0, 3).join('还是')}？`;
  }
  if (ref.kind === 'ordinal_oob') {
    return `没有第 ${ref.index + 1} 个，请确认。`;
  }
  return null;
}
