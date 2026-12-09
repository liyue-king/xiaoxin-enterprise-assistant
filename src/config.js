/**
 * 小新 · 配置
 * 所有配置从环境变量读取，不写死在代码里
 */
import 'dotenv/config';

function need(name, fallback = '') {
  const v = process.env[name];
  if (!v) return fallback;
  return v;
}

export const config = {
  wecom: {
    botId: need('WECOM_BOT_ID'),
    secret: need('WECOM_BOT_SECRET'),
    get ready() {
      return Boolean(this.botId && this.secret);
    },
  },
  // 企微网页授权（自建应用）。corpid/secret/agentid 需企业提供；缺失则 OAuth 未启用。
  wecomApp: {
    corpId: need('WECOM_CORP_ID'),
    agentId: need('WECOM_AGENT_ID'),
    secret: need('WECOM_APP_SECRET'),
    redirectUri: need('WECOM_OAUTH_REDIRECT'), // 例如 https://你的域名/api/oauth/callback
    get ready() {
      return Boolean(this.corpId && this.secret && this.redirectUri);
    },
  },
  twenty: {
    baseUrl: need('TWENTY_BASE_URL', 'http://127.0.0.1:3000'),
    email: need('TWENTY_EMAIL'),
    password: need('TWENTY_PASSWORD'),
    origin: need('TWENTY_ORIGIN', 'http://localhost:3000'),
    apiKey: need('TWENTY_API_KEY'),
    get ready() {
      return Boolean(this.apiKey || (this.email && this.password));
    },
  },
  app: {
    env: need('APP_ENV', 'dev'),
    logLevel: need('LOG_LEVEL', 'info'),
    port: Number(need('PORT', '8080')),
  },
  llm: {
    // Provider: deepseek / workbuddy / none
    provider: need('LLM_PROVIDER', 'none'),
    apiKey: need('LLM_API_KEY'),
    baseUrl: need('LLM_BASE_URL', 'https://api.deepseek.com'),
    model: need('LLM_MODEL', 'deepseek-chat'),
    timeoutMs: Number(need('LLM_TIMEOUT_MS', '8000')),
    get ready() {
      return Boolean(this.apiKey);
    },
  },
  reminder: {
    // 每天几点推（24 小时制）
    hour: Number(need('REMINDER_HOUR', '9')),
    minute: Number(need('REMINDER_MINUTE', '0')),
    // 停滞阈值（天）—— 最终由企业负责人定
    stallDays: Number(need('REMINDER_STALL_DAYS', '2')),
    // 推给谁（企微 userid，逗号分隔）
    adminUserIds: need('REMINDER_ADMIN_USERIDS')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
};

export function assertReady() {
  const problems = [];
  if (!config.wecom.ready) {
    problems.push('WECOM_BOT_ID / WECOM_BOT_SECRET 未配置');
  }
  if (problems.length) {
    throw new Error('配置缺失：\n  - ' + problems.join('\n  - '));
  }
}
