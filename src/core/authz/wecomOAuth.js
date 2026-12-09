/**
 * V4 §3.3 企微网页授权（OAuth）骨架
 * snsapi_base 静默授权：引导 → 回调拿 code → 用 corpid/secret 换 access_token → user/getuserinfo 得 userid → 建会话。
 * 凭据(corpid/secret/redirect)未配置时明确返回「未配置」，不假装可用。
 * 测试可注入 fetch 与配置。
 */
import { config } from '../../config.js';
import { createSession } from './session.js';
import { resolveUser } from '../authz.js';

const CACHE = { token: null, exp: 0 };

/** 构造授权跳转 URL（snsapi_base） */
export function buildAuthorizeUrl({ state = 'x', corpId, redirectUri } = {}) {
  const c = corpId || config.wecomApp.corpId;
  const r = redirectUri || config.wecomApp.redirectUri;
  if (!c || !r) return { ok: false, code: 'OAUTH_NOT_CONFIGURED', message: '企微 OAuth 未配置（缺 corpid/redirect）' };
  const url = `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${encodeURIComponent(c)}&redirect_uri=${encodeURIComponent(r)}&response_type=code&scope=snsapi_base&state=${encodeURIComponent(state)}#wechat_redirect`;
  return { ok: true, url };
}

async function fetchJson(url, fetchImpl) {
  const f = fetchImpl || fetch;
  const res = await f(url, { signal: AbortSignal.timeout(8000) });
  return res.json();
}

/** 获取应用 access_token（带缓存）。 */
export async function getAccessToken({ fetchImpl, corpId, secret } = {}) {
  const c = corpId || config.wecomApp.corpId;
  const s = secret || config.wecomApp.secret;
  if (!c || !s) throw new Error('企微 OAuth 未配置（缺 corpid/secret）');
  if (CACHE.token && Date.now() < CACHE.exp) return CACHE.token;
  const j = await fetchJson(`https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(c)}&corpsecret=${encodeURIComponent(s)}`, fetchImpl);
  if (!j.access_token) throw new Error('gettoken 失败：' + (j.errmsg || JSON.stringify(j)));
  CACHE.token = j.access_token; CACHE.exp = Date.now() + (j.expires_in ? (j.expires_in - 120) * 1000 : 60 * 60 * 1000);
  return CACHE.token;
}

/**
 * 用回调 code 换取 userid 并签发会话。
 * @returns { ok, token?, name?, role?, userid?, code?, message? }
 */
export async function exchangeCodeForSession(code, { fetchImpl, corpId, secret } = {}) {
  const c = corpId || config.wecomApp.corpId;
  const s = secret || config.wecomApp.secret;
  if (!c || !s) return { ok: false, code: 'OAUTH_NOT_CONFIGURED', message: '企微 OAuth 未配置' };
  if (!code) return { ok: false, code: 'NO_CODE', message: '缺少 code' };
  let token;
  try { token = await getAccessToken({ fetchImpl, corpId: c, secret: s }); }
  catch (e) { return { ok: false, code: 'TOKEN_FAIL', message: e.message }; }
  const j = await fetchJson(`https://qyapi.weixin.qq.com/cgi-bin/user/getuserinfo?access_token=${encodeURIComponent(token)}&code=${encodeURIComponent(code)}`, fetchImpl);
  const userid = j.UserId || j.userid;
  if (!userid) return { ok: false, code: 'NO_USERID', message: '未取到企微 userid：' + (j.errmsg || JSON.stringify(j)) };
  try { resolveUser(userid); }
  catch { return { ok: false, code: 'NOT_REGISTERED', message: '该企微账号未在系统登记：' + userid }; }
  const sess = createSession(userid);
  if (!sess) return { ok: false, code: 'SESSION_FAIL', message: '会话签发失败' };
  return { ok: true, token: sess.token, userid, name: sess.name, role: sess.role };
}

export function __resetOAuthTokenCache() { CACHE.token = null; CACHE.exp = 0; }
