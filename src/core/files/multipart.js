// 轻量 multipart/form-data 解析（够用：单文件 + 文本字段），不引第三方依赖。
export function parseMultipart(req, { maxBytes = 25 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const ctype = String(req.headers['content-type'] || '');
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype);
    if (!m) return reject(new Error('NOT_MULTIPART'));
    const boundary = (m[1] || m[2]).trim();
    const chunks = []; let total = 0;
    req.on('data', (c) => { total += c.length; if (total > maxBytes) { req.destroy(); reject(new Error('TOO_LARGE')); } else chunks.push(c); });
    req.on('end', () => {
      try {
        const buf = Buffer.concat(chunks);
        const sep = Buffer.from('--' + boundary);
        const parts = [];
        let pos = buf.indexOf(sep);
        while (pos !== -1) {
          const start = pos + sep.length;
          if (buf.slice(start, start + 2).toString() === '--') break;
          let lineStart = start;
          if (buf.slice(lineStart, lineStart + 2).toString() === '\r\n') lineStart += 2;
          const headEnd = buf.indexOf(Buffer.from('\r\n\r\n'), lineStart);
          if (headEnd === -1) break;
          const headerText = buf.slice(lineStart, headEnd).toString('utf8');
          const bodyStart = headEnd + 4;
          const next = buf.indexOf(sep, bodyStart);
          if (next === -1) break;
          let bodyEnd = next;
          if (buf.slice(bodyEnd - 2, bodyEnd).toString() === '\r\n') bodyEnd -= 2;
          const headers = {};
          for (const line of headerText.split('\r\n')) {
            const i = line.indexOf(':');
            if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
          }
          const cd = headers['content-disposition'] || '';
          const nameM = /name="([^"]*)"/i.exec(cd);
          const fileM = /filename="([^"]*)"/i.exec(cd);
          parts.push({ name: nameM ? nameM[1] : '', filename: fileM ? fileM[1] : null, contentType: headers['content-type'] || '', data: buf.slice(bodyStart, bodyEnd) });
          pos = next;
        }
        const fields = {}; const files = [];
        for (const p of parts) {
          if (p.filename != null) files.push({ field: p.name, filename: p.filename, mime: p.contentType, buffer: p.data });
          else fields[p.name] = p.data.toString('utf8');
        }
        resolve({ fields, files });
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
