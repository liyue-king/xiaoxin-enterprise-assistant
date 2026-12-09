/**
 * Xiaoxin · 项目四负责人槽位 sidecar（V3 §7.1/§14 project_owners）
 *
 * Twenty project 只有单一 owner 字段；四唯一槽位（业务/技术/商务/财务）以 sidecar 记录，
 * 明确归 Bot 侧管理，不双向写 CRM。键为 projectId。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', '..', 'data');
const TEST_MODE = Boolean(process.env.NODE_TEST_CONTEXT);
const PATH = TEST_MODE ? join(DATA_DIR, `owners.test.${process.pid}.json`) : join(DATA_DIR, 'project_owners.json');

let state = {};
let loaded = false;
function load() {
  if (loaded) return;
  try {
    if (existsSync(PATH)) state = JSON.parse(readFileSync(PATH, 'utf8'));
  } catch {
    state = {};
  }
  loaded = true;
}
function persist() {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}

export function recordOwners(projectId, projectNumber, owners) {
  load();
  state[projectId] = {
    projectId,
    projectNumber: projectNumber || null,
    business: owners.business || '',
    technical: owners.technical || '',
    commerce: owners.commerce || '',
    finance: owners.finance || '',
    effectiveAt: new Date().toISOString(),
  };
  persist();
  return state[projectId];
}

export function getOwners(projectId) {
  load();
  return state[projectId] || null;
}

export function __resetOwnersForTest() {
  state = {};
  loaded = true;
  try {
    if (existsSync(PATH)) writeFileSync(PATH, '{}', 'utf8');
  } catch {
    /* ignore */
  }
}
