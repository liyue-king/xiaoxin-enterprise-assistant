// 文件存储与解析（M1）：本地卷存储 + conv.db file_assets 元数据 + 文本提取。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const DATA_DIR = process.env.DATA_DIR || '/app/data';
const FILES_DIR = process.env.FILES_DIR || join(DATA_DIR, 'files');
const MAX_BYTES = Number(process.env.FILE_MAX_BYTES || 20 * 1024 * 1024);
const ALLOWED = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt', 'md', 'log', 'jpg', 'jpeg', 'png', 'webp'];

let _db = null;
export function fdb() {
  if (_db) return _db;
  const p = process.env.CONV_DB_PATH || './data/conv.db';
  try { mkdirSync(dirname(p), { recursive: true }); } catch {}
  _db = new DatabaseSync(p);
  ensure(_db);
  return _db;
}
function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS file_assets (
    id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, original_name TEXT, mime TEXT, size INTEGER,
    storage_path TEXT NOT NULL, uploader TEXT, linked_type TEXT, linked_id TEXT,
    parse_status TEXT NOT NULL DEFAULT 'PENDING', parse_error TEXT, extracted_text TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_file_sha ON file_assets(sha256);`);
}
const now = () => new Date().toISOString();
const safeName = (n) => String(n || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180);
const extOf = (n) => { const m = /\.([A-Za-z0-9]+)$/.exec(String(n || '')); return m ? m[1].toLowerCase() : ''; };

export function saveFile({ filename, mime, buffer, uploader, linkedType, linkedId }) {
  if (!buffer || !buffer.length) return { ok: false, code: 'EMPTY' };
  if (buffer.length > MAX_BYTES) return { ok: false, code: 'TOO_LARGE', message: '文件超过 ' + (MAX_BYTES / 1024 / 1024) + 'MB' };
  const ext = extOf(filename);
  if (!ALLOWED.includes(ext)) return { ok: false, code: 'TYPE_NOT_ALLOWED', message: '不支持的类型：' + ext };
  const sha = createHash('sha256').update(buffer).digest('hex');
  const db = fdb();
  const existing = db.prepare('SELECT * FROM file_assets WHERE sha256=? ORDER BY created_at DESC LIMIT 1').get(sha);
  if (existing && existsSync(existing.storage_path)) {
    // 复用存储，新增一条挂接记录（同 sha 不作为新文件重复落盘）
    const id = randomUUID();
    db.prepare('INSERT INTO file_assets(id,sha256,original_name,mime,size,storage_path,uploader,linked_type,linked_id,parse_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, sha, safeName(filename), mime || '', buffer.length, existing.storage_path, uploader || '', linkedType || '', linkedId || '', 'PARSED', now());
    return { ok: true, id, sha256: sha, reused: true, parseStatus: 'PARSED' };
  }
  const d = new Date();
  const rel = join(String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), sha.slice(0, 2));
  const dir = join(FILES_DIR, rel);
  mkdirSync(dir, { recursive: true });
  const stored = join(dir, randomUUID() + '__' + safeName(filename));
  writeFileSync(stored, buffer);
  const id = randomUUID();
  db.prepare('INSERT INTO file_assets(id,sha256,original_name,mime,size,storage_path,uploader,linked_type,linked_id,parse_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, sha, safeName(filename), mime || '', buffer.length, stored, uploader || '', linkedType || '', linkedId || '', 'PENDING', now());
  return { ok: true, id, sha256: sha, size: buffer.length, parseStatus: 'PENDING' };
}

export function getAsset(id) { return fdb().prepare('SELECT * FROM file_assets WHERE id=?').get(id) || null; }
export function updateAsset(id, fields) {
  const sets = []; const vals = [];
  for (const [k, v] of Object.entries(fields || {})) { sets.push(k + '=?'); vals.push(v); }
  if (!sets.length) return;
  vals.push(id);
  fdb().prepare('UPDATE file_assets SET ' + sets.join(',') + ' WHERE id=?').run(...vals);
}
export function readAsset(id) {
  const a = getAsset(id); if (!a) return null;
  if (!existsSync(a.storage_path)) return null;
  return { asset: a, buffer: readFileSync(a.storage_path) };
}
export function linkAsset(id, type, targetId) {
  const a = getAsset(id); if (!a) return { ok: false, code: 'NOT_FOUND' };
  updateAsset(id, { linked_type: type || '', linked_id: targetId || '' });
  return { ok: true };
}

/** 文本解析（M1）：txt/md/csv/log 直读；xlsx 读表；docx/pdf 若缺依赖则 EXTERNAL_PENDING，不假成功。 */
export async function parseAsset(id) {
  const a = getAsset(id); if (!a) return { ok: false, code: 'NOT_FOUND' };
  if (!existsSync(a.storage_path)) return { ok: false, code: 'FILE_MISSING' };
  const ext = extOf(a.original_name);
  try {
    let text = '';
    if (['txt', 'md', 'csv', 'log'].includes(ext)) {
      text = readFileSync(a.storage_path, 'utf8');
    } else if (['xlsx', 'xls'].includes(ext)) {
      try {
        const XLSX = await import('xlsx');
        const wb = XLSX.readFile(a.storage_path);
        text = wb.SheetNames.map(n => '## ' + n + '\n' + XLSX.utils.sheet_to_csv(wb.Sheets[n])).join('\n');
      } catch (e) { updateAsset(id, { parse_status: 'EXTERNAL_PENDING', parse_error: '无 xlsx 解析依赖' }); return { ok: true, parseStatus: 'EXTERNAL_PENDING' }; }
    } else if (ext === 'docx') {
      try {
        const mammoth = await import('mammoth');
        const r = await mammoth.extractRawText({ path: a.storage_path });
        text = r.value || '';
      } catch (e) { updateAsset(id, { parse_status: 'EXTERNAL_PENDING', parse_error: '无 docx 解析依赖' }); return { ok: true, parseStatus: 'EXTERNAL_PENDING' }; }
    } else if (ext === 'pdf') {
      try {
        const pdfParse = (await import('pdf-parse')).default;
        const r = await pdfParse(readFileSync(a.storage_path));
        text = r.text || '';
      } catch (e) { updateAsset(id, { parse_status: 'EXTERNAL_PENDING', parse_error: '无 pdf 解析依赖' }); return { ok: true, parseStatus: 'EXTERNAL_PENDING' }; }
    } else {
      updateAsset(id, { parse_status: 'EXTERNAL_PENDING', parse_error: '图片/扫描件需 OCR（外部）' });
      return { ok: true, parseStatus: 'EXTERNAL_PENDING' };
    }
    updateAsset(id, { parse_status: 'PARSED', parse_error: '', extracted_text: String(text || '').slice(0, 200000) });
    return { ok: true, parseStatus: 'PARSED', chars: String(text || '').length };
  } catch (e) {
    updateAsset(id, { parse_status: 'FAILED', parse_error: e.message });
    return { ok: false, code: 'PARSE_FAILED', message: e.message };
  }
}
