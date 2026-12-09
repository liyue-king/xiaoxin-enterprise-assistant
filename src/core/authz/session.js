/**
 * V4 §3.3/§17 会话登录（服务端签发、不可伪造）
 *
 * 说明：真实企业微信网页授权需企业自建应用 corpid/secret/可信域名（外部条件，A0 核验）。
 * 本模块提供不依赖前端的**服务端会话**：登录成功后签发 HMAC 令牌（含 userId+exp+policyVersion），
 * 之后所有请求凭令牌识别身份，**不接受前端自报 role，也不接受裸 user 参数直接登录**。
 * 开发/测试可用 devLogin 以受控白名单账号登录（WORKBENCH_DEV_LOGIN=1 时启用）；
 * 生产接入企微 OAuth 时，用 OAuth 回调换取的真实 userid 调用 createSession 即可。
 */
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import {
  getPolicyVersion,
  listVerifiedUsers,
  resolveUser,
} from '../authz.js';

const SECRET = process.env.SESSION_SECRET || process.env.WORKBENCH_SESSION_SECRET || 'xin yi dev session secret - change in prod';
const TTL_MS = Number(process.env.SESSION_TTL_MS || 12 * 3600 * 1000); // 12h
const SESSION_VERSION = 2; // v1 混用了管理员乙/管理员甲的企微 userid，旧令牌全部强制重登。
const IS_PRODUCTION = process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production';

function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function fromB64url(s) { return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }

function sign(payloadB64) {
  return b64url(createHmac('sha256', SECRET).update(payloadB64).digest());
}

/** 演示多账号开关（仅内网体验用；生产必须关闭） */
export const DEMO_ACCOUNTS = !IS_PRODUCTION && process.env.WORKBENCH_DEMO_ACCOUNTS === '1';

/** 可登录账号清单只包含真实企微或 SQLite 审批绑定，不暴露 pending/邮箱/普通别名。 */
export function loggableAccounts() {
  return listVerifiedUsers()
    .map((u) => ({ userid: u.userid, name: u.name, role: u.role, dept: u.dept, demo: false }));
}

/**
 * 为某已登记账号签发会话令牌。
 * @param userid 企微 userid（必为 USERS 中真实账号）
 */
export function createSession(userid) {
  let u;
  try { u = resolveUser(userid); } catch { return null; }
  const payload = { uid: u.userid, pv: getPolicyVersion(), ver: SESSION_VERSION, exp: Date.now() + TTL_MS, nonce: b64url(randomBytes(6)) };
  const pb = b64url(JSON.stringify(payload));
  const token = `${pb}.${sign(pb)}`;
  return { token, payload, name: u.name, role: u.roleCode };
}

/** 校验令牌；返回 {uid,name,role} 或 null */
export function verifySession(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [pb, sig] = token.split('.');
  const expect = sign(pb);
  try {
    if (sig.length !== expect.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  } catch { return null; }
  let payload;
  try { payload = JSON.parse(fromB64url(pb).toString('utf8')); } catch { return null; }
  if (!payload || payload.ver !== SESSION_VERSION || !payload.exp || Date.now() > payload.exp) return null;
  let u;
  try { u = resolveUser(payload.uid); } catch { return null; }
  // 权限版本变化（撤权/规则发布）→ 旧会话失效
  if (payload.pv !== getPolicyVersion()) return null;
  return { uid: u.userid, name: u.name, role: u.roleCode, dept: u.dept };
}

/** 从 Cookie 头解析 session */
export function tokenFromCookie(cookieHeader) {
  if (!cookieHeader) return null;
  const m = String(cookieHeader).match(/(?:^|;\s*)sid=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

export const DEV_LOGIN = !IS_PRODUCTION && process.env.WORKBENCH_DEV_LOGIN === '1';
