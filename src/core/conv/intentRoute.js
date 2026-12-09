// 业务意图分类（B01/B02/B03 修复）：区分 走访 / 新建客户 / 引荐 / 立项，避免“客户”一律进立项。
export const TASK_TYPES = Object.freeze({ VISIT: 'visit', CUSTOMER: 'customer', REFERRAL: 'referral', OPPORTUNITY: 'opportunity', INTAKE: 'intake', NONE: 'none' });

export function classifyBusinessText(text) {
  const t = String(text || '').trim();
  if (!t) return { type: TASK_TYPES.NONE };
  // 明确否定立项，不得进入 intake
  if (/(先不|不用|不要|暂不).{0,4}立项|不立项/.test(t)) return { type: TASK_TYPES.NONE, reason: 'negated_intake' };
  if (/(新建|新增|创建|加个|建个|开个|新加).{0,8}商机|建个商机/.test(t)) return { type: TASK_TYPES.OPPORTUNITY };
  if (/(新建|新增|创建|建个|建一个|开个).{0,6}客户|客户建档|记录.{0,6}(一个|个)?新?客户|接触.{0,6}(一个|个)?新?客户|认识.{0,6}(一个|个)?新?客户/.test(t)) return { type: TASK_TYPES.CUSTOMER };
  if (/走访|拜访|去了.{0,8}客户|见.{0,8}客户|客户.{0,6}走访|登记.{0,6}走访|走了一趟|去.{0,12}一趟|到.{0,10}(客户|公司|单位)|转了一圈|转一圈|去.{0,12}(电厂|客户|公司|单位)/.test(t)) return { type: TASK_TYPES.VISIT };
  if (/引荐|转介绍|推荐客户|介绍客户/.test(t)) return { type: TASK_TYPES.REFERRAL };
  if (/立项|立个项|新项目|项目立项|开个项目/.test(t)) return { type: TASK_TYPES.INTAKE };
  return { type: TASK_TYPES.NONE };
}

export function extractVisitSlots(text) {
  const t = String(text || '');
  // 公司：优先“抬头是/公司是/单位是”，其次“去了/拜访”，再次“X的新客户”
  const company = ((t.match(/(?:抬头是|公司是|单位是)\s*([^\s，,。；;]+?(?:有限公司|公司|集团|厂))/) || [])[1])
    || ((t.match(/(?:去了|拜访|去)\s*([^\s，,。；;]+?(?:有限公司|公司|集团|电厂|厂))/) || [])[1])
    || ((t.match(/(?:去了|去|拜访|到)\s*([^\s，,。；;和见的]{2,20})/) || [])[1] || '').replace(/[的了]$/, '').trim()
    || ((t.match(/([^\s，,。；;]{2,20}?)(?:的)?新客户/) || [])[1] || '').replace(/^(我想|我要|帮我|记录|新建|新增|添加|一个|个|新)+/g, '').trim()
    || '';
  if (/^(客户|公司|单位|现场|那里|客户那里)$/.test(company)) company = '';
  // 人：先取“见面的是/联系人/见到/联系了”后的片段，再拆“职务+姓名”
  const personRaw = ((t.match(/(?:见面的是|联系人|见到|联系了|见的是)\s*([^\s，,。；;]{2,20})/) || [])[1])
    || ((t.match(/(?:的|和|见)([\u4e00-\u9fa5]{2,4})(?=[，,。；;]|喝|聊|讨论|$)/) || [])[1])
    || '';
  let contact = ''; let title = '';
  const tm = personRaw.match(/^(.*?(?:主任|经理|总监|主管|厂长|总经理))(.*)$/);
  if (tm) { title = tm[1].trim().replace(/^(职务是|职位是|职务|职位)/, ''); contact = (tm[2] || '').trim(); } else { contact = personRaw; }
  if (!title) {
    const t2 = t.match(/([^\s，,。；;]{2,12}(?:主任|经理|总监|工程师|主管|厂长|总经理))/);
    if (t2) title = t2[1].replace(/^(职务是|职位是|职务|职位)/, '').trim();
  }
  const requirement = (t.match(/([^，。；;\n]{0,30}需求)/) || [])[1] || '';
  const summary = /沟通|聊|谈|讨论|需求|反映|希望/.test(t) ? t.slice(0, 300) : '';
  const out = { company, contact, title, requirement, summary };
  for (const k of Object.keys(out)) if (!out[k]) delete out[k];
  return out;
}

export function shouldSwitchTask(state, cls) {
  if (!cls || !cls.type || cls.type === TASK_TYPES.NONE || cls.type === TASK_TYPES.INTAKE) return false;
  const current = (state && state.task && state.task.type) || (state && state.draft ? TASK_TYPES.INTAKE : '');
  return current !== cls.type;
}
