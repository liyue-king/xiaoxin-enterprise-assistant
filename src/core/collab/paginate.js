/** 通用分页（V4 §17 列表/搜索：服务端范围过滤、分页、稳定排序） */
export function paginate(list, { limit = 20, offset = 0 } = {}) {
  const total = list.length;
  const l = Math.max(0, Math.min(500, Number(limit) || 20));
  const o = Math.max(0, Number(offset) || 0);
  return { items: list.slice(o, o + l), total, limit: l, offset: o, hasMore: o + l < total };
}
