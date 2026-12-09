/**
 * Xiaoxin · 受控工具注册表（V3 §9.2/§6.3）
 *
 * 只允许模型/对话层调用这里「预注册」的工具；执行器逐个校验权限与对象，禁止任意 SQL/GraphQL/命令行。
 * 只读工具委托既有命令处理器（dispatchQuery），草稿/动作类由 conv 层直接管理。
 */

/** 注册表：name → { kind, desc, run } */
export function buildRegistry({ dispatchQuery }) {
  const read = (name, desc, commandOf) => ({
    name,
    kind: 'readonly',
    desc,
    async run(user, text) {
      return dispatchQuery(user, commandOf ? commandOf(text) : text);
    },
  });

  return {
    get_my_profile: {
      name: 'get_my_profile',
      kind: 'readonly',
      desc: '本人身份、岗位与项目范围',
      async run(user) {
        return `👤 ${user.name}（${user.roleName}）\n岗位：${user.roleCode}\n_权限按岗位，身份只认企微账号，不能通过自称改变。_`;
      },
    },
    list_my_tasks: read('list_my_tasks', '本人待办任务', () => '我的任务'),
    find_projects: read('find_projects', '项目列表（按权限）', (t) => (/^项目/.test(t) ? t : '项目')),
    get_project: read('get_project', '某项目进展', (t) => {
      const k = String(t).replace(/^(项目进度|查项目|看看|查一下)\s*/, '').trim();
      return k ? `项目进度 ${k}` : '项目';
    }),
    list_opportunities: read('list_opportunities', '商机列表（金额按权限）', () => '商机'),
    search_knowledge: read('search_knowledge', '知识库检索（带来源）', (t) => {
      const k = String(t).replace(/^(知识库|查资料|检索)\s*/, '').trim();
      return k ? `知识库 ${k}` : '知识库 组织架构';
    }),
    org_info: read('org_info', '岗位职责/组织架构', (t) => `组织架构`),
    dashboard: read('dashboard', '个人工作台', () => '工作台'),
  };
}

/** 工具清单（供自检/文档） */
export function renderToolList(registry) {
  return (
    '🧰 已注册受控工具：\n' +
    Object.values(registry)
      .map((t) => `· ${t.name}（${t.kind}）：${t.desc}`)
      .join('\n')
  );
}
