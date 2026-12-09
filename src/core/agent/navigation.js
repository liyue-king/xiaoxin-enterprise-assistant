import {
  BOT_NAVIGATION_TARGETS,
  botNavigationLink,
  resolveBotNavigationTarget,
} from '../workbenchLinks.js';
import { canDoAction } from '../authz.js';

const NAVIGATION_WORDS = /(?:打开|进入|跳转|跳到|想看|想要|看看|发我|给我).{0,24}(?:网页|工作台|控制台|看板|客户管理|客户档案|商机跟进|项目管理|项目全景|确认中心|项目编号|线索管理|线索看板|线索列表|合同管理|合同看板|合同列表)/i;
const BOARD_REQUEST = /(?:网页.{0,8})?(?:看板|dashboard)/i;
const BUSINESS_ACTION_START = /^(?:请|帮我|给我)?\s*(?:新增|新建|创建|建个|导入|添加|录入|修改|更新|推进|登记|记录)/i;
const EXACT_TARGET_NAMES = [
  ...BOT_NAVIGATION_TARGETS.map((item) => item.label),
  '线索',
  '线索看板',
  '项目管理',
  '客户管理',
  '合同',
  '合同看板',
];
const EXACT_TARGET = new RegExp(
  `^(?:打开|进入|跳转|跳到|去)?\\s*(?:${EXACT_TARGET_NAMES.join('|')})\\s*[吧。.!！]?$`,
  'i',
);
const HOME_EXACT = /^(?:(?:打开|进入|去)\s*)?(?:工作总览|工作台|控制台|后台|首页|仪表盘|dashboard|我的工作台)\s*[吧。.!！]?$/i;
const MIXED_INTENT = /(?:再|然后|同时|顺便|并且|另外|还要|以及|，|,|；|;)\s*(?:查|找|看|告诉|提醒|新增|新建|创建|导入|添加|录入|修改|更新|推进|登记|记录|分析|总结)/i;
const BOARD_DATA_INTENT = /(?:数据|统计|分布|多少|几条|哪些阶段|阶段|负责人|金额|进展|情况|怎么样|汇总|排名)/i;
const POST_NAVIGATION_BUSINESS = /(?:查|找|看|告诉|提醒|新增|新建|创建|导入|添加|录入|修改|更新|推进|登记|记录|分析|总结)(?:一下|下|个|所有|全部|最近|相关|客户|公司|商机|项目|联系人|互动|跟进|任务|合同|线索)/;

export function navigationRequestKind(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  // “新增客户；同时新增联系人”这类业务动作不能被其中的“联系人”当成导航。
  if (BUSINESS_ACTION_START.test(value)) return null;
  const explicitNavigation = NAVIGATION_WORDS.test(value)
    || BOARD_REQUEST.test(value)
    || HOME_EXACT.test(value)
    || EXACT_TARGET.test(value);
  if (!explicitNavigation) return null;
  const target = resolveBotNavigationTarget(value);
  if (target) return { kind: 'direct', target };
  if (NAVIGATION_WORDS.test(value) || BOARD_REQUEST.test(value)) return { kind: 'choose' };
  return null;
}

/**
 * A navigation clause can be attached to a second business request. Mixed
 * requests must continue through the Agent so the second clause is not lost.
 */
export function isMixedNavigationRequest(text) {
  const value = String(text || '').trim();
  if (!navigationRequestKind(value)) return false;
  if (EXACT_TARGET.test(value) || HOME_EXACT.test(value)) return false;
  return MIXED_INTENT.test(value)
    || POST_NAVIGATION_BUSINESS.test(value.replace(NAVIGATION_WORDS, ''))
    || (BOARD_REQUEST.test(value) && BOARD_DATA_INTENT.test(value));
}

function navigationTargetsForUser(user) {
  return BOT_NAVIGATION_TARGETS.filter((item) => (
    item.key !== 'contracts'
    || !user
    || canDoAction(user, 'finance.view')
  ));
}

export function navigationChoiceText(user = null) {
  return navigationTargetsForUser(user)
    .map((item, index) => `${index + 1}. ${item.label}：${item.summary}`)
    .join('\n');
}

export function navigationResponse({ userid, user = null, chattype = 'single', request }) {
  if (!request) return null;
  const audience = { type: chattype === 'group' ? 'group' : 'private' };
  if (request.kind === 'choose') {
    return {
      kind: 'clarification',
      title: '想看哪个页面？',
      summary: `请选择或直接回复名称：\n${navigationChoiceText(user)}`,
      status: 'awaiting_input',
      audience,
    };
  }
  if (request.target?.key === 'contracts' && user && !canDoAction(user, 'finance.view')) {
    return {
      kind: 'error',
      title: '合同查看权限未开放',
      summary: '合同金额和回款记录仅对管理员、财务与已授权合伙人开放。请联系管理员调整权限。',
      status: 'denied',
      audience,
    };
  }
  const link = botNavigationLink(userid, request.target.key, { chattype });
  if (!link) {
    return {
      kind: 'error',
      title: '页面入口暂不可用',
      summary: '工作台公网地址尚未配置，请联系管理员检查 WORKBENCH_PUBLIC_URL。',
      status: 'retryable_error',
      audience,
    };
  }
  return {
    kind: 'result',
    title: `打开${request.target.label}`,
    summary: chattype === 'single'
      ? '已生成一次性登录链接，2 分钟内有效。点击卡片或下方链接进入。'
      : '点击卡片或下方链接进入；群聊不会自动登录，请在打开的页面按提示登录。',
    status: 'ok',
    audience,
    links: [{ title: `打开${request.target.label}`, url: link.url }],
  };
}
