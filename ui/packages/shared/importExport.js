import {
  ApiError,
  api,
  apiGet,
  apiPost,
  requestId,
} from './api.js';

function payloadOf(value) {
  return value?.data && typeof value.data === 'object' ? value.data : value;
}

function trimError(error) {
  if (error instanceof ApiError) return error;
  return new ApiError(error?.message || '请求失败', {
    status: Number(error?.status || 0),
    code: error?.code || 'REQUEST_FAILED',
    details: error?.details || null,
  });
}

export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export function base64ToCsvDownload(base64, filename, mime = 'text/csv; charset=utf-8') {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export class ImportOperationKeys {
  constructor() {
    this.keys = new Map();
  }

  get(scope) {
    if (!this.keys.has(scope)) {
      this.keys.set(scope, requestId(scope));
    }
    return this.keys.get(scope);
  }

  retain(error) {
    const status = Number(error?.status || 0);
    return status === 0 || status === 202 || status >= 500;
  }

  clear(scope) {
    this.keys.delete(scope);
  }
}

export async function getImportExportOptions(module) {
  try {
    return payloadOf(await apiGet(
      `/api/workspace/import-export/options?module=${encodeURIComponent(module)}`,
    ));
  } catch (error) {
    throw trimError(error);
  }
}

export async function inspectImportFile(module, file, mapping = null) {
  if (!(file instanceof File)) throw new Error('请选择导入文件');
  const buffer = await file.arrayBuffer();
  try {
    return payloadOf(await apiPost('/api/workspace/imports/inspect', {
      module,
      filename: file.name,
      mime: file.type || 'application/octet-stream',
      contentBase64: arrayBufferToBase64(buffer),
      mapping,
    }));
  } catch (error) {
    throw trimError(error);
  }
}

export async function previewImportFile(module, file, mapping) {
  if (!(file instanceof File)) throw new Error('请选择导入文件');
  const buffer = await file.arrayBuffer();
  try {
    return payloadOf(await apiPost('/api/workspace/imports/preview', {
      module,
      filename: file.name,
      mime: file.type || 'application/octet-stream',
      contentBase64: arrayBufferToBase64(buffer),
      mapping,
    }));
  } catch (error) {
    throw trimError(error);
  }
}

export async function confirmImportBatch(batchId, operationKey) {
  try {
    return payloadOf(await apiPost(
      `/api/workspace/imports/${encodeURIComponent(batchId)}/confirm`,
      { requestId: operationKey },
    ));
  } catch (error) {
    throw trimError(error);
  }
}

export async function getImportRun(batchId, requestIdValue) {
  try {
    return payloadOf(await apiGet(
      `/api/workspace/imports/${encodeURIComponent(batchId)}/runs/${encodeURIComponent(requestIdValue)}`,
    ));
  } catch (error) {
    throw trimError(error);
  }
}

export async function downloadImportTemplate(module, columns = null) {
  try {
    return payloadOf(await api('/api/workspace/imports/template', {
      method: 'POST',
      body: {
        module,
        ...(Array.isArray(columns) && columns.length ? { columns } : {}),
      },
    }));
  } catch (error) {
    throw trimError(error);
  }
}

export async function exportWorkspaceRows(module, {
  columns,
  range = 'all',
  selectedIds = [],
  page = 1,
  pageSize = 20,
  filter = {},
  sort = [],
  operationKey,
} = {}) {
  try {
    const payload = payloadOf(await apiPost('/api/workspace/exports', {
      module,
      columns,
      range,
      selectedIds,
      page,
      pageSize,
      filter,
      sort,
      requestId: operationKey,
    }));
    return payload;
  } catch (error) {
    throw trimError(error);
  }
}

