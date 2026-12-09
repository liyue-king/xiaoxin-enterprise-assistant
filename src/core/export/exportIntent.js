/**
 * 导出意图 + 结果卡（C17）
 *
 * 接线方式（最干净方案）：
 *   · 意图只「生成 artifact」并返回 BotResponse，附带 `_deliverArtifact`（含 artifact 元数据）。
 *   · bot.js 的 sendPlan 检测到 plan._deliverArtifact 时，用 onText 传入的 frame/client 真调 deliverArtifact。
 *   · 这样意图层不必拿到 client（onText 签名不含 client），也无需改 router 的 onText 调用，SDK 真发送集中在 bot 侧。
 *
 * 结果卡 kind:'result'：
 *   成功 → title「已生成并发送：<filename>」，fields（文件名/条数/大小），
 *          actions = open_file（objectDeepLink artifact:id，查看文件中心）+ 重新发送（resend_file）。
 *   失败 → 失败卡（status:'failed'，可重试），不假装成功。
 *   无数据 → status:'ok' 但不生成/发送，提示「无数据」。
 */
import { makeResponse } from '../botOutput/responseContract.js';
import { makeAction, ACTIONS } from '../botOutput/actionRegistry.js';
import { runExport, EXPORT_KINDS } from './exportService.js';

const KIND_CN = {
  [EXPORT_KINDS.OPPORTUNITIES]: '商机',
  [EXPORT_KINDS.PROJECTS]: '项目',
  [EXPORT_KINDS.FUNNEL]: '漏斗',
};

/** 人类可读文件大小 */
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function openFileAction(artifactId) {
  try {
    return makeAction(ACTIONS.OPEN_FILE, { objectType: 'artifact', objectId: artifactId });
  } catch {
    return null;
  }
}

function resendAction(artifactId) {
  try {
    return makeAction(ACTIONS.RESEND_FILE, { objectType: 'artifact', objectId: artifactId });
  } catch {
    return null;
  }
}

/**
 * execExport：执行导出意图。
 * @param {object} user
 * @param {'opportunities'|'projects'|'funnel'} kind
 * @param {{keyword?:string}} [opts]
 * @returns {Promise<BotResponse>} 成功结果卡附 _deliverArtifact（由 bot 侧发送）
 */
export async function execExport(user, kind, opts = {}) {
  const cn = KIND_CN[kind] || '报表';
  let r;
  try {
    r = await runExport(kind, user, opts);
  } catch (err) {
    // 生成失败（如 xlsx 未安装）→ 失败卡，不伪装成功
    return makeResponse({
      kind: 'result', status: 'failed', audience: { type: 'private' },
      title: `⚠️ ${cn}导出失败`,
      summary: `生成文件时出错：${err?.message || '未知错误'}。可稍后重试。`,
      fields: [], actions: [],
    });
  }

  if (!r || r.ok === false) {
    return makeResponse({
      kind: 'result', status: 'failed', audience: { type: 'private' },
      title: `⚠️ ${cn}导出失败`,
      summary: (r && r.message) || '导出未成功，可稍后重试。',
      fields: [], actions: [],
    });
  }

  // 无数据：不生成空文件、不发送
  if (r.empty || !r.artifact || r.count === 0) {
    return makeResponse({
      kind: 'result', status: 'ok', audience: { type: 'private' },
      title: `${cn}导出`,
      summary: `无数据：当前没有可导出的${cn}记录，未生成文件。`,
      fields: [], actions: [],
    });
  }

  const art = r.artifact;
  const fields = [
    { label: '文件名', after: art.filename },
    { label: '条数', after: `${r.count} 条` },
    { label: '大小', after: fmtSize(art.size) },
  ];
  if (r.amountHidden) fields.push({ label: '金额', after: '按岗位权限隐藏' });

  const actions = [];
  const openA = openFileAction(art.artifactId);
  if (openA) actions.push(openA);
  const resendA = resendAction(art.artifactId);
  if (resendA) actions.push(resendA);

  const res = makeResponse({
    kind: 'result', status: 'ok', audience: { type: 'private' },
    // F08：标题中性（不预设「已发送」）。最终投递结果由 bot.js sendPlan 决定：
    //       投递成功才显示「已发送」；网页调用（无企微发送器）保持「待发送」+ 受权下载动作。
    title: `已生成：${art.filename}（待发送）`,
    summary: `${cn}报表已生成，正在通过机器人发送（企微文件消息）；也可在文件中心查看/下载。`,
    fields,
    actions,
    artifactIds: [art.artifactId],
    objectRef: { type: 'artifact', id: art.artifactId },
    detailRoute: { page: 'files' },
  });
  // 携带发送计划（bot.js sendPlan 检测后真调 deliverArtifact）；不进入响应契约的公开字段
  return Object.freeze({ ...res, _deliverArtifact: { artifactId: art.artifactId, path: art.path, filename: art.filename, size: art.size, kind } });
}

// ============================================================
// 意图匹配（matchRule 片段）
// ============================================================
/**
 * matchExportIntent：识别「导出商机/导出项目/导出漏斗/生成报表 XX」。
 * @returns {{intent:string, exportKind?:string, keyword?:string}|null}
 */
export function matchExportIntent(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  // 顺序很重要：先判断具体对象，再泛化「生成报表」
  let m = t.match(/^(?:导出|生成|下载)\s*(?:商机)(?:列表|报表|数据|清单)?\s*[：:]?\s*(.*)$/)
    || t.match(/^商机(?:列表)?\s*(?:导出|生成报表|下载)\s*[：:]?\s*(.*)$/);
  if (m) return { intent: 'EXPORT_FILE', exportKind: EXPORT_KINDS.OPPORTUNITIES, keyword: (m[1] || '').trim() };
  m = t.match(/^(?:导出|生成|下载)\s*(?:项目)(?:列表|报表|数据|清单)?\s*[：:]?\s*(.*)$/)
    || t.match(/^项目(?:列表)?\s*(?:导出|生成报表|下载)\s*[：:]?\s*(.*)$/);
  if (m) return { intent: 'EXPORT_FILE', exportKind: EXPORT_KINDS.PROJECTS, keyword: (m[1] || '').trim() };
  m = t.match(/^(?:导出|生成|下载)\s*(?:漏斗|商业漏斗|销售漏斗)(?:报表|数据|清单)?\s*[：:]?\s*(.*)$/)
    || t.match(/^(?:漏斗|商业漏斗|销售漏斗)\s*(?:导出|生成报表|下载)\s*[：:]?\s*(.*)$/);
  if (m) return { intent: 'EXPORT_FILE', exportKind: EXPORT_KINDS.FUNNEL, keyword: (m[1] || '').trim() };
  // 泛化「生成报表 XX」：XX 指定对象则对应；否则默认商机
  m = t.match(/^(?:生成|导出)\s*(?:报表)\s*[：:]?\s*(.*)$/);
  if (m) {
    const kw = (m[1] || '').trim();
    let kind = EXPORT_KINDS.OPPORTUNITIES;
    if (/项目/.test(kw)) kind = EXPORT_KINDS.PROJECTS;
    else if (/漏斗/.test(kw)) kind = EXPORT_KINDS.FUNNEL;
    else if (/商机/.test(kw)) kind = EXPORT_KINDS.OPPORTUNITIES;
    // 关键字剔除对象词，避免污染过滤
    const keyword = kw.replace(/^(商机|项目|漏斗|商业漏斗|销售漏斗|报表)+/, '').trim();
    return { intent: 'EXPORT_FILE', exportKind: kind, keyword };
  }
  return null;
}
