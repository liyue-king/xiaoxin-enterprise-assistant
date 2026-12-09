/**
 * 小新 · 文件接收前置限制（§6.1）
 *
 * 下载后/解析前/下载前的轻量预检：声明类型/大小上限、可执行扩展名拦截、文件名去路径。
 * 纯函数，可单测。动作顺序由 bot.js 决定：鉴权 → 预检 → 下载 → onFile。
 */

/** 默认大小上限 50MB。 */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** 可执行/脚本类扩展名（危险，一律拒绝）。 */
export const EXECUTABLE_EXTS = Object.freeze([
  'exe', 'bat', 'cmd', 'sh', 'js', 'mjs', 'cjs', 'dll', 'msi', 'com', 'scr',
  'vbs', 'vbe', 'ps1', 'psm1', 'jar', 'app', 'bin', 'so', 'dylib', 'php', 'py', 'pl', 'rb',
]);

/** 取小写扩展名（不含点）。无扩展名返回 ''。 */
export function extOf(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  if (i < 0 || i === s.length - 1) return '';
  return s.slice(i + 1).toLowerCase();
}

/** 规范化文件名：去掉路径（/ 与 \）只留 basename，去首尾空白与零宽字符。 */
export function normalizeFilename(name) {
  let s = String(name == null ? '' : name);
  // 去零宽字符
  s = s.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '');
  // 去路径：兼容 POSIX 与 Windows
  const parts = s.split(/[\\/]+/);
  s = parts[parts.length - 1] || '';
  s = s.trim();
  // 防止 ../ 之类残留
  if (s === '.' || s === '..') s = '';
  return s || '未命名文件';
}

/**
 * 文件接收预检（在下载前可先用声明大小/名称判断；下载后可用实际 buffer 再判一次）。
 * @returns {{ok:boolean, code?:string, message?:string, filename?:string, sizeBytes?:number}}
 */
export function precheckFile({ originalName, declaredSize, actualSize, maxBytes = MAX_FILE_BYTES } = {}) {
  const filename = normalizeFilename(originalName);
  const ext = extOf(filename);
  if (ext && EXECUTABLE_EXTS.includes(ext)) {
    return {
      ok: false, code: 'FILE_TYPE_BLOCKED', filename,
      message: `已拒绝接收「${filename}」：该类型文件（.${ext}）属于可执行/脚本文件，出于安全考虑不予处理。请改用标准文档或 Excel 文件。`,
    };
  }
  const size = Number(actualSize != null ? actualSize : declaredSize);
  if (Number.isFinite(size) && size > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(0);
    return {
      ok: false, code: 'FILE_TOO_LARGE', filename, sizeBytes: size,
      message: `已拒绝接收「${filename}」：文件大小超过上限 ${mb}MB，请拆分或压缩后再发送。`,
    };
  }
  return { ok: true, filename, sizeBytes: Number.isFinite(size) ? size : undefined };
}
