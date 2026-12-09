/**
 * 小新 · 日志
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function ts() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.` +
    `${pad(d.getMilliseconds(), 3)}`
  );
}

export function createLogger(level = 'info') {
  const min = LEVELS[level] ?? LEVELS.info;
  const log = (lvl, msg, ...args) => {
    if (LEVELS[lvl] < min) return;
    const line = `${ts()} | ${lvl.toUpperCase().padEnd(5)} | ${msg}`;
    const fn = lvl === 'error' ? console.error : lvl === 'warn' ? console.warn : console.log;
    fn(line, ...args);
  };
  return {
    debug: (m, ...a) => log('debug', m, ...a),
    info: (m, ...a) => log('info', m, ...a),
    warn: (m, ...a) => log('warn', m, ...a),
    error: (m, ...a) => log('error', m, ...a),
  };
}
