export class ApiError extends Error {
  constructor(message, { status = 0, code = 'REQUEST_FAILED', details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function redirectToLogin() {
  const next = `${location.pathname}${location.search}${location.hash}`;
  location.assign(`/?returnTo=${encodeURIComponent(next)}`);
}

function friendlyErrorMessage(raw, { status = 0, code = '' } = {}) {
  const text = String(raw || '').trim();
  if (code === 'FORBIDDEN' || /^FORBIDDEN$/i.test(text)) {
    return '当前岗位没有这项权限；需要办理时请提交审批或联系管理员。';
  }
  if (code === 'FEATURE_DISABLED' || /当前版本开放线索/.test(text)) {
    return '当前版本暂未开放这个功能，升级工作台后即可使用。';
  }
  if (status === 429 || code === 'RATE_LIMITED' || /rate\s*limit|RATE_LIMITED|429/i.test(text)) {
    return '数据服务请求过于频繁，暂时没有读到最新结果，请稍等片刻再刷新。';
  }
  if (/twenty.*(?:timeout|unavailable)|ECONNRESET|socket hang up/i.test(text)) {
    return 'CRM 服务暂时连接不上，请稍后重试；已有数据仍可查看。';
  }
  if (/failed to fetch|networkerror|network error|load failed/i.test(text)) {
    return '网络连接中断，请稍后重试；已加载的数据仍可查看。';
  }
  return text || `请求失败（HTTP ${status || '未知'}）`;
}

export async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
    body: options.body && typeof options.body !== 'string'
      ? JSON.stringify(options.body)
      : options.body,
  });

  let payload = null;
  const type = response.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    payload = await response.json().catch(() => null);
  } else {
    payload = await response.text().catch(() => '');
  }

  if (response.status === 401) {
    redirectToLogin();
    throw new ApiError('登录状态已失效，正在返回登录页。', {
      status: 401,
      code: 'UNAUTHORIZED',
      details: payload,
    });
  }

  if (!response.ok || payload?.ok === false) {
    const message = friendlyErrorMessage(
      payload?.message || payload?.error,
      { status: response.status, code: payload?.code },
    );
    throw new ApiError(
      message,
      {
        status: response.status,
        code: payload?.code || `HTTP_${response.status}`,
        details: payload,
      },
    );
  }

  return payload;
}

export function apiGet(path) {
  return api(path);
}

export function apiPost(path, body = {}) {
  return api(path, { method: 'POST', body });
}

export async function optionalApi(path, fallback = null) {
  try {
    return await apiGet(path);
  } catch (error) {
    if (error.status === 401) throw error;
    return fallback;
  }
}

export function requestId(prefix = 'web') {
  const random = crypto.getRandomValues(new Uint32Array(2));
  return `${prefix}-${Date.now().toString(36)}-${random[0].toString(36)}${random[1].toString(36)}`;
}

/**
 * Network failures, accepted-unknown responses, and server errors may have
 * completed after the response was lost. Callers must retry those with the same
 * operation key. Definite 4xx validation failures may rotate the key.
 */
export function operationMayHaveSucceeded(error) {
  const status = Number(error?.status || 0);
  return !(error instanceof ApiError)
    || status === 0
    || status === 202
    || status >= 500;
}
