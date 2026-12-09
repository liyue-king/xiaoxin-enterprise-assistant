/** D1: Agent 上下文，只读取现有会话/任务，不写业务。 */
import { getOrCreateActiveTopic, getState } from '../conv/store.js';
import { recentMessages } from '../conv/messages.js';
import {
  activeTaskFor,
  recentAgentContextNotes,
  recentAgentMessages,
  resumableTasksFor,
  suspendedTasksFor,
} from './store.js';
import { buildMemoryContext } from '../conv/longTermMemory.js';
import { activeDraftsForContext } from './dshDraftContext.js';
import { pendingProjectNumberForContext } from './dshProjectTools.js';

const DEFAULT_CONTEXT_CHAR_BUDGET = 12000;
const MIN_CONTEXT_CHAR_BUDGET = 256;
const MAX_CONTEXT_CHAR_BUDGET = 100000;

function charLength(value) {
  return Array.from(String(value ?? '')).length;
}

function takeStart(value, limit) {
  const chars = Array.from(String(value ?? ''));
  if (chars.length <= limit) return chars.join('');
  return chars.slice(0, Math.max(0, limit)).join('');
}

function takeEnd(value, limit) {
  const chars = Array.from(String(value ?? ''));
  if (chars.length <= limit) return chars.join('');
  return chars.slice(Math.max(0, chars.length - limit)).join('');
}

function resolveContextCharBudget() {
  const raw = process.env.AGENT_CONTEXT_CHAR_BUDGET;
  if (raw == null || raw === '') return DEFAULT_CONTEXT_CHAR_BUDGET;
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CONTEXT_CHAR_BUDGET;
  return Math.min(MAX_CONTEXT_CHAR_BUDGET, Math.max(MIN_CONTEXT_CHAR_BUDGET, parsed));
}

function isGroupChatContext(chattype, scopeKey) {
  const normalizedType = String(chattype || '').trim().toLowerCase();
  if (['group', 'groupchat', 'group_chat', 'group-chat'].includes(normalizedType)) return true;
  return /^group(?:chat)?(?::|_|-)/i.test(String(scopeKey || '').trim());
}

function sectionBudget({ usedChars, originalChars, includedItems, totalItems }) {
  return {
    usedChars,
    originalChars,
    includedItems,
    totalItems,
    truncated: usedChars < originalChars || includedItems < totalItems,
  };
}

function newestWithinBudget(entries, limitChars) {
  const input = Array.isArray(entries) ? entries : [];
  const originalChars = input.reduce((sum, item) => sum + charLength(item?.content), 0);
  let available = Math.max(0, limitChars);
  const selectedNewestFirst = [];

  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index];
    const content = String(item?.content || '');
    const contentChars = charLength(content);
    if (contentChars <= available) {
      selectedNewestFirst.push(item);
      available -= contentChars;
      continue;
    }
    if (available > 0) {
      selectedNewestFirst.push({ ...item, content: takeEnd(content, available) });
      available = 0;
    }
    break;
  }

  const items = selectedNewestFirst.reverse();
  const usedChars = items.reduce((sum, item) => sum + charLength(item?.content), 0);
  return {
    items,
    originalChars,
    usedChars,
    includedItems: items.length,
    totalItems: input.length,
  };
}

function applyContextBudget({
  memory = {},
  recentMessages = [],
  conversationMemory = [],
  activeDrafts = [],
  limitChars,
  isGroupChat,
}) {
  const activeDraftsChars = charLength(JSON.stringify(activeDrafts));
  const historyLimit = Math.max(0, limitChars - activeDraftsChars);
  const fullMemoryText = String(memory.text || '');
  const remainingAfterMemory = Math.max(0, historyLimit - charLength(fullMemoryText));
  const memorySummary = takeStart(fullMemoryText, historyLimit);
  const memoryItems = (memory.items || []).filter((item) => {
    const content = String(item?.content || '');
    return !content || memorySummary.includes(content);
  });
  const recent = newestWithinBudget(recentMessages, remainingAfterMemory);
  const notes = newestWithinBudget(
    conversationMemory,
    Math.max(0, historyLimit - charLength(memorySummary) - recent.usedChars),
  );
  const sections = {
    activeDrafts: sectionBudget({
      usedChars: activeDraftsChars,
      originalChars: activeDraftsChars,
      includedItems: activeDrafts.length,
      totalItems: activeDrafts.length,
    }),
    memorySummary: sectionBudget({
      usedChars: charLength(memorySummary),
      originalChars: charLength(fullMemoryText),
      includedItems: memoryItems.length,
      totalItems: (memory.items || []).length,
    }),
    recentMessages: sectionBudget(recent),
    conversationMemory: sectionBudget(notes),
  };
  const usedHistoryChars =
    sections.memorySummary.usedChars +
    sections.recentMessages.usedChars +
    sections.conversationMemory.usedChars;
  const usedChars = usedHistoryChars + sections.activeDrafts.usedChars;
  return {
    memorySummary,
    memoryItems,
    recentMessages: recent.items,
    conversationMemory: notes.items,
    activeDrafts,
    contextBudget: {
      limitChars,
      usedChars,
      remainingChars: Math.max(0, limitChars - usedChars),
      truncated: Object.values(sections).some((section) => section.truncated),
      isGroupChat,
      memoryMode: isGroupChat ? 'disabled_group_chat' : 'owner_scope_only',
      sections,
    },
  };
}

function memoryForAgent(userid, scopeKey) {
  const profile = buildMemoryContext({
    ownerUserId: userid,
    scopeKey: 'profile:' + String(userid || ''),
    limit: 12,
    maxChars: 1800,
  });
  const scoped = buildMemoryContext({
    ownerUserId: userid,
    scopeKey,
    limit: 8,
    maxChars: 1200,
  });
  const items = [];
  const seen = new Set();
  for (const item of [...(profile.items || []), ...(scoped.items || [])]) {
    const key = String(item.id || item.content || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return {
    items,
    text: [profile.text, scoped.text].filter(Boolean).join('\n'),
  };
}

export function buildContext({
  userid,
  chattype = 'single',
  chatid = '',
  text = '',
  scopeKey = null,
  tenantId = 'demo',
}) {
  const isGroupChat = isGroupChatContext(chattype, scopeKey);
  const limitChars = resolveContextCharBudget();
  if (scopeKey) {
    // 群聊不注入任何个人长期记忆。scope 本身按 actor 隔离，但仍不足以证明可向群内展示。
    const memory = isGroupChat ? { items: [], text: '' } : memoryForAgent(userid, scopeKey);
    const conversationNotes = recentAgentContextNotes(scopeKey, userid, 20).map((note) => ({
      content: String(note.content || '').slice(0, 500),
      createdAt: note.created_at,
    }));
    const activeDrafts = activeDraftsForContext({
      actorUserId: userid,
      tenantId,
      scopeKey,
      limit: 3,
    });
    const pendingProjectNumber = isGroupChat
      ? null
      : pendingProjectNumberForContext({
        actorUserId: userid,
        scopeKey,
      });
    const budgeted = applyContextBudget({
      memory,
      recentMessages: recentAgentMessages(scopeKey, userid, 12),
      conversationMemory: conversationNotes,
      activeDrafts,
      limitChars,
      isGroupChat,
    });
    // Agent 会话只使用同一 scope 的任务和消息。旧路由草稿不得自动恢复。
    return {
      actorSummary: { userid: String(userid || ''), roleNames: [] },
      currentMessage: { id: '', text: String(text || '') },
      recentMessages: budgeted.recentMessages,
      activeTask: activeTaskFor(scopeKey, userid),
      suspendedTasks: suspendedTasksFor(scopeKey, userid),
      resumableTasks: resumableTasksFor(scopeKey, userid, 5),
      pendingConfirmation: null, recentEntities: [], allowedDomains: [], summary: null,
      topicId: 'agent:' + scopeKey,
      memorySummary: budgeted.memorySummary,
      memoryItems: budgeted.memoryItems,
      conversationMemory: budgeted.conversationMemory,
      activeDrafts: budgeted.activeDrafts,
      pendingProjectNumber,
      contextBudget: budgeted.contextBudget,
    };

  }
  const topic = getOrCreateActiveTopic({ userid, chattype, chatid });
  const state = getState(topic.id);
  const recent = recentMessages(topic.id, 12).filter((m) => m.content !== text);
  const recentForBudget = recent.map((m) => ({
    id: String(m.id || ''),
    role: m.sender === 'user' ? 'user' : 'assistant',
    content: String(m.content || ''),
  }));
  const budgeted = applyContextBudget({
    recentMessages: recentForBudget,
    activeDrafts: [],
    limitChars,
    isGroupChat,
  });
  budgeted.contextBudget.memoryMode = isGroupChat ? 'disabled_group_chat' : 'not_available';
  return {
    actorSummary: { userid: String(userid || ''), roleNames: [] },
    currentMessage: { id: '', text: String(text || '') },
    recentMessages: budgeted.recentMessages,
    activeTask: state?.task || null,
    suspendedTasks: state?.pausedTask ? [state.pausedTask] : [],
    resumableTasks: state?.pausedTask ? [state.pausedTask] : [],
    pendingConfirmation: null,
    recentEntities: [],
    allowedDomains: [],
    summary: null,
    topicId: topic.id,
    memorySummary: '',
    memoryItems: [],
    conversationMemory: [],
    activeDrafts: [],
    pendingProjectNumber: null,
    contextBudget: budgeted.contextBudget,
  };
}
