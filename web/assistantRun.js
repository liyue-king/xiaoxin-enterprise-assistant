/**
 * Long-running assistant state resolver.
 *
 * The first turn response can return before DSH finishes. This helper polls the
 * authenticated run endpoint until it reaches a visible terminal state.
 */
(function (root, factory) {
  const api = factory();
  if (root && typeof root === 'object') root.AssistantRun = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  const TERMINAL_STATUSES = [
    'COMPLETED',
    'AWAITING_INPUT',
    'FAILED',
    'UNKNOWN',
    'CANCELLED',
  ];

  function delay(ms, signal) {
    return new Promise(function (resolve, reject) {
      let settled = false;
      const finish = function (callback, value) {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        callback(value);
      };
      const timer = setTimeout(function () {
        finish(resolve);
      }, ms);
      const abort = function () {
        clearTimeout(timer);
        const error = new Error('aborted');
        error.name = 'AbortError';
        finish(reject, error);
      };
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  function replyFromRun(reply, run) {
    reply = reply && typeof reply === 'object' ? reply : {};
    if (!run || typeof run !== 'object') return reply;
    const result = run.result || {};
    const status = String(run.status || '').trim().toUpperCase();
    const serverReply = (
      run.reply
      && typeof run.reply === 'object'
      && !Array.isArray(run.reply)
    ) ? run.reply : null;
    if (serverReply) {
      return {
        ...reply,
        ...serverReply,
        runId: serverReply.runId || run.id || reply.runId,
      };
    }
    if (status === 'COMPLETED') {
      const artifactIds = Array.isArray(run.artifactIds)
        ? run.artifactIds.filter((id) => /^art-[A-Za-z0-9_-]+$/.test(String(id || '')))
        : [];
      const actions = Array.isArray(run.actions) ? run.actions : [];
      return {
        ...reply,
        kind: artifactIds.length ? 'file' : 'answer',
        status: 'completed',
        title: result.title || '小新',
        summary: result.summary || result.finalResponse || '任务已完成。',
        runId: run.id || reply.runId,
        ...(artifactIds.length ? {
          artifactIds,
          objectRef: run.objectRef || { type: 'artifact', id: artifactIds[0] },
          actions,
        } : {}),
      };
    }
    if (status === 'AWAITING_INPUT') {
      return {
        ...reply,
        kind: 'clarification',
        status: 'awaiting_input',
        title: result.title || '需要补充信息',
        summary: result.summary || '请补充必要信息。',
        runId: run.id || reply.runId,
      };
    }
    if (status === 'CANCELLED') {
      return {
        ...reply,
        kind: 'answer',
        status: 'cancelled',
        title: '已取消',
        summary: '本次任务已取消。若取消前已有工具执行，业务结果可能已经产生，请以实际业务记录为准。',
        runId: run.id || reply.runId,
      };
    }
    if (status === 'UNKNOWN') {
      return {
        ...reply,
        kind: 'error',
        status: 'unknown',
        title: '执行结果待核查',
        summary: '运行中断，部分业务数据可能已经写入。请先核对业务记录和运行回执，勿直接重复提交。',
        runId: run.id || reply.runId,
      };
    }
    if (status === 'FAILED') {
      return {
        ...reply,
        kind: 'error',
        status: 'retryable_error',
        title: '暂未处理',
        summary: run.errorCode === 'MODEL_TIMEOUT'
          ? '模型响应超时，请稍后重试。'
          : '模型服务暂时不可用，请稍后重试。',
        runId: run.id || reply.runId,
      };
    }
    return {
      ...reply,
      status: 'processing',
      runId: run.id || reply.runId,
    };
  }

  function notifyRun(onRun, run) {
    if (typeof onRun !== 'function') return;
    try {
      onRun(run);
    } catch {
      // Rendering progress must never interrupt the authoritative run poll.
    }
  }

  function runUrl(runId, options) {
    let url = '/api/agent/runs/' + encodeURIComponent(runId);
    const conversationId = String(options?.conversationId || '').trim();
    if (conversationId) {
      url += '?conversationId=' + encodeURIComponent(conversationId);
    }
    return url;
  }

  function cancelRunUrl(runId, options) {
    let url = '/api/agent/runs/' + encodeURIComponent(runId) + '/cancel';
    const conversationId = String(options?.conversationId || '').trim();
    if (conversationId) {
      url += '?conversationId=' + encodeURIComponent(conversationId);
    }
    return url;
  }

  async function cancelAssistantRun(runId, options) {
    const opts = options || {};
    const id = String(runId || '').trim();
    if (!id) throw new TypeError('runId is required');
    if (typeof opts.fetchJSON !== 'function') {
      throw new TypeError('fetchJSON is required');
    }
    const response = await opts.fetchJSON(
      cancelRunUrl(id, opts),
      {
        method: 'POST',
        body: JSON.stringify({
          ...(opts.conversationId ? { conversationId: String(opts.conversationId) } : {}),
        }),
        signal: opts.signal,
      },
    );
    if (!response || response.ok === false || !response.run) {
      const error = new Error(
        (response && (response.message || response.code))
        || '运行取消失败',
      );
      error.code = response?.code || 'RUN_CANCEL_FAILED';
      error.run = response?.run || null;
      throw error;
    }
    return response.run;
  }

  async function findLatestAssistantRun(conversationId, options) {
    const opts = options || {};
    const conversation = String(conversationId || '').trim();
    if (!conversation) throw new TypeError('conversationId is required');
    if (typeof opts.fetchJSON !== 'function') {
      throw new TypeError('fetchJSON is required');
    }
    const pollMs = Math.max(100, Number(opts.pollMs) || 500);
    const timeoutMs = Math.max(pollMs, Number(opts.timeoutMs) || 6_500);
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const response = await opts.fetchJSON(
        '/api/agent/runs/latest?conversationId=' + encodeURIComponent(conversation),
        { signal: opts.signal },
      );
      if (!response || response.ok === false) {
        const error = new Error(
          (response && (response.message || response.code))
          || '最近运行状态查询失败',
        );
        error.code = response?.code || 'LATEST_RUN_LOAD_FAILED';
        throw error;
      }
      if (response.run) return response.run;
      if (!response.recovering || Date.now() >= deadline) return null;
      const retryAfterMs = Math.max(
        100,
        Math.min(5000, Number(response.retryAfterMs) || pollMs),
      );
      await delay(retryAfterMs, opts.signal);
    }
  }

  async function resolveAssistantRun(reply, options) {
    const opts = options || {};
    if (!reply || reply.status !== 'processing' || !reply.runId) return reply;
    if (typeof opts.fetchJSON !== 'function') {
      throw new TypeError('fetchJSON is required');
    }
    const pollMs = Math.max(1, Number(opts.pollMs) || 1000);
    const timeoutMs = Math.max(pollMs, Number(opts.timeoutMs) || 180000);
    const deadline = Date.now() + timeoutMs;
    notifyRun(opts.onRun, {
      id: reply.runId,
      status: 'PROCESSING',
    });
    while (Date.now() < deadline) {
      await delay(pollMs, opts.signal);
      let response;
      try {
        response = await opts.fetchJSON(
          runUrl(reply.runId, opts),
          { signal: opts.signal },
        );
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'STALE_AUTH_REQUEST') {
          throw error;
        }
        if (
          error?.status != null
          && Number(error.status) < 500
          && Number(error.status) !== 429
        ) {
          throw error;
        }
        if (Date.now() >= deadline) throw error;
        await delay(Math.min(pollMs * 2, 5000), opts.signal);
        continue;
      }
      if (!response || response.ok === false || !response.run) {
        throw new Error(
          (response && (response.message || response.code))
          || '运行状态查询失败',
        );
      }
      notifyRun(opts.onRun, {
        ...response.run,
        id: response.run.id || reply.runId,
      });
      if (TERMINAL_STATUSES.includes(response.run.status)) {
        return replyFromRun(reply, response.run);
      }
    }
    return reply;
  }

  return {
    replyFromRun: replyFromRun,
    findLatestAssistantRun: findLatestAssistantRun,
    resolveAssistantRun: resolveAssistantRun,
    cancelAssistantRun: cancelAssistantRun,
    terminalStatuses: TERMINAL_STATUSES.slice(),
  };
});
