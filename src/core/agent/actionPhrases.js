/**
 * Natural-language action phrases shared by the web and WeCom entry points.
 *
 * These helpers only identify the operation requested by the user. They never
 * infer identity or authorization, and tenants are still resolved server-side.
 */

const REQUEST_PREFIX_SOURCE = String.raw`(?:请(?:帮我)?|帮我|我要|我想(?:要)?|麻烦(?:帮我)?)?`;
const CUSTOMER_COMMAND_SOURCE = String.raw`(?:新增|新建|创建|建个|导入)(?:一家|一个)?(?:新)?(?:客户|公司)`;
const CUSTOMER_PREFIX_RE = new RegExp(`^${REQUEST_PREFIX_SOURCE}\\s*${CUSTOMER_COMMAND_SOURCE}`);
const CUSTOMER_BULK_TARGET_RE = new RegExp(
  `^${REQUEST_PREFIX_SOURCE}\\s*${CUSTOMER_COMMAND_SOURCE}\\s*(?:名单|资料|数据|表格?|表单|清单|明细|文件|附件|模板|台账|档案|表)`,
);
const BULK_NAME_RE = /^(?:名单|资料|数据|表格?|表单|清单|明细|文件|附件|模板|台账|档案|表)/;
const CONTACT_COMMAND_RE = /(?:新增|新建|创建|添加|增加|加(?:个|一个)?)\s*联系人|联系人\s*叫做?|联系人\s*是/;
const CONTACT_MARKER_RE = /(?:(?:新增|新建|创建|添加|增加|加(?:个|一个)?)\s*联系人|联系人\s*叫做?|联系人\s*是)\s*[：:,，]?\s*([^，,。；;\n]+?)(?=\s*(?:[，,。；;\n]|职务|岗位|职位|$))/;

function normalizeCustomerName(value, { allowReserved = false } = {}) {
  const name = String(value || '').trim();
  if (name.length < 2 || name.length > 80) return '';
  if (!allowReserved && BULK_NAME_RE.test(name)) return '';
  return name;
}

function customerNameCandidate(value, options = {}) {
  const text = String(value || '').trimStart();
  if (!text) return '';
  const quoted = text.match(/^["“”'‘’]([^"“”'‘’\r\n]{2,80})["“”'‘’]/);
  if (quoted) return normalizeCustomerName(quoted[1], { allowReserved: true });
  const plain = text.match(/^([^\s，,。；;:：]{2,80})/);
  return normalizeCustomerName(plain?.[1] || '', options);
}

export function isCustomerCreateRequest(text) {
  const value = String(text || '').trim();
  if (!CUSTOMER_PREFIX_RE.test(value)) return false;
  return !CUSTOMER_BULK_TARGET_RE.test(value);
}

export function customerNameFromCreateRequest(text) {
  const value = String(text || '').trim();
  if (!isCustomerCreateRequest(value)) return '';
  const prefix = value.match(CUSTOMER_PREFIX_RE)?.[0] || '';
  const remainder = value.slice(prefix.length);
  const trimmed = remainder.trimStart();

  const marked = trimmed.match(/^(?:叫做?|名称为|名为|名称|是|叫)\s*[:：]?\s*(.+)$/);
  if (marked) return customerNameCandidate(marked[1], { allowReserved: true });

  const delimitedByColon = trimmed.match(/^[:：,，]\s*(.+)$/);
  if (delimitedByColon) return customerNameCandidate(delimitedByColon[1], { allowReserved: true });

  if (/^\s/.test(remainder) || /^["“”'‘’]/.test(trimmed)) {
    return customerNameCandidate(trimmed);
  }
  return '';
}

export function isContactCreateRequest(text) {
  const value = String(text || '').trim();
  return CONTACT_COMMAND_RE.test(value) && !/联系人.{0,8}(?:有哪些|列表|是谁|怎么查|查询|是否|有没有|查一下|看看)/.test(value);
}

export function contactDetailsFromCreateRequest(text) {
  const value = String(text || '').trim();
  if (!isContactCreateRequest(value)) return { name: '', companyName: '', jobTitle: '' };

  const marker = value.match(CONTACT_MARKER_RE);
  const name = String(marker?.[1] || '')
    .trim()
    .split(/\s+/)[0]
    .replace(/^[“”"'‘’]+|[“”"'‘’]+$/g, '');
  const jobTitle = String(
    value.match(/(?:职务|岗位|职位)\s*[：:]?\s*([^，,。；;\n]+)/)?.[1] || '',
  ).trim();
  const companyName = [
    value.match(/(?:给|为|替)\s*([^，,。；;\n]{2,120}?)\s*(?:添加|新增|增加|加(?:个|一个)?)\s*联系人/),
    value.match(/(?:在|到)\s*([^，,。；;\n]{2,120}?)\s*(?:添加|新增|增加|加(?:个|一个)?)\s*联系人/),
    value.match(/(?:添加|新增|增加|加(?:个|一个)?)\s*联系人\s*(?:到|至|给|为)\s*([^，,。；;\n]{2,120})/),
    value.match(/(?:客户|公司)\s*(?:是|为|[:：=])\s*([^，,。；;\n]{2,120})/),
  ].find(Boolean)?.[1]?.trim() || '';

  return { name, companyName, jobTitle };
}
