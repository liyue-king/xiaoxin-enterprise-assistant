/**
 * 小新 · Twenty 数据访问
 *
 * Twenty 有两套 GraphQL 端点：
 *   /metadata → 认证 + 元数据（对象、字段定义）
 *   /graphql  → 业务数据（商机、项目、客户）
 *
 * 认证链路（看 twenty-front 的 SignInDocument 得出）：
 *   1. signIn(email, password)
 *        → tokens.accessOrWorkspaceAgnosticToken（工作区无关）
 *        → availableWorkspaces.availableWorkspacesForSignIn[].loginToken
 *   2. getAuthTokensFromLoginToken(loginToken, origin) → 工作区 token
 *   3. 拿工作区 token 请求 /graphql
 *
 * 设计原则：
 *   这里只负责"取数据"。能不能看，由 domain 层裁剪。
 */
import { config } from './config.js';

let wsToken = null;
let wsTokenExpiry = 0;

async function post(path, query, variables = {}, token = null) {
  const url = `${config.twenty.baseUrl}${path}`;
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20000),
  });

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Twenty 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`);
  }
  if (json.errors?.length) {
    throw new Error(json.errors.map((e) => e.message).join('; '));
  }
  return json.data;
}

/** 完整登录，拿到工作区级 token */
export async function login() {
  const { email, password, origin } = config.twenty;
  if (!email || !password) {
    throw new Error('TWENTY_EMAIL / TWENTY_PASSWORD 未配置');
  }

  // 第一步：登录，同时拿到 loginToken
  const d1 = await post(
    '/metadata',
    `mutation($e:String!,$p:String!){
       signIn(email:$e, password:$p){
         tokens{ accessOrWorkspaceAgnosticToken{ token expiresAt } }
         availableWorkspaces{
           availableWorkspacesForSignIn{ id displayName loginToken }
         }
       }
     }`,
    { e: email, p: password },
  );

  const signIn = d1.signIn;
  const list = signIn.availableWorkspaces.availableWorkspacesForSignIn;
  if (!list?.length) throw new Error('该账号没有可用工作区');

  const ws = list[0];
  if (!ws.loginToken) throw new Error('未取到 loginToken（可能需要邮箱验证）');

  // 第二步：用 loginToken 换工作区 token
  const d2 = await post(
    '/metadata',
    `mutation($t:String!,$o:String!){
       getAuthTokensFromLoginToken(loginToken:$t, origin:$o){
         tokens{ accessOrWorkspaceAgnosticToken{ token expiresAt } }
       }
     }`,
    { t: ws.loginToken, o: origin },
  );

  const pair = d2.getAuthTokensFromLoginToken.tokens.accessOrWorkspaceAgnosticToken;
  wsToken = pair.token;
  wsTokenExpiry = new Date(pair.expiresAt).getTime() - 60_000;

  return { workspace: ws.displayName, workspaceId: ws.id };
}

async function token() {
  // 优先使用工作区 API Key（直接作为 Bearer token），免去邮箱密码登录流程
  if (config.twenty.apiKey) return config.twenty.apiKey;
  if (!wsToken || Date.now() >= wsTokenExpiry) await login();
  return wsToken;
}

/** 业务数据查询 */
export async function query(q, variables = {}) {
  return post('/graphql', q, variables, await token());
}

/** 元数据查询 */
export async function metadata(q, variables = {}) {
  return post('/metadata', q, variables, await token());
}

/** 连通性检查 */
export async function ping() {
  try {
    const r = await fetch(`${config.twenty.baseUrl}/healthz`, {
      signal: AbortSignal.timeout(5000),
    });
    return { ok: r.ok, status: r.status };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
