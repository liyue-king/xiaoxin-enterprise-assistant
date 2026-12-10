// 已核实的静态人员目录。身份服务与权限核心共用这一份数据，避免绑定校验和
// 会话身份使用不同的姓名/企微 ID 来源。
const PERSON_NAME_ALIASES = new Map([
  ['财务专员示例', '财务专员示例'],
]);

const EMAIL_ALIASES = new Map([
  ['tangshuyuan@example.com', 'tangshuyuan@example.com'],
]);

export function canonicalPersonName(name) {
  const value = String(name || '').trim();
  return PERSON_NAME_ALIASES.get(value) || value;
}

export function canonicalEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  return EMAIL_ALIASES.get(value) || value;
}

export const STATIC_PEOPLE = [
  {
    name: '管理员乙',
    role: 'admin',
    dept: '管理层',
    userid: 'wo-demo-user',
    aliases: ['LiYue'],
    emails: ['liyue@example.com'],
  },
  {
    name: '管理员甲',
    role: 'admin',
    dept: '管理层',
    userid: 'wo-demo-user',
    aliases: ['CaoJiaPeng'],
    emails: ['caojiapeng@example.com'],
  },
  {
    name: '外部合伙人',
    role: 'partner',
    dept: '管理层',
    aliases: ['ChenZeKun'],
    emails: ['chenzekun@example.com'],
    pendingDept: '外部合伙人',
  },
  {
    name: '方案工程师示例',
    role: 'solution',
    dept: '智能部',
    userid: 'wo-demo-user',
    aliases: ['ZhangZhiZhao'],
    emails: ['zhangzhizhao@example.com'],
    pending: true,
  },
  {
    name: '研发工程师示例',
    role: 'rd',
    dept: '智能部',
    userid: 'wo-demo-user',
    aliases: ['HanNing'],
    emails: ['hanning@example.com'],
    pending: true,
  },
  {
    name: '商务专员示例',
    role: 'commerce',
    dept: '商务部',
    userid: 'wo-demo-user',
    aliases: ['Xinyu'],
    emails: ['xinyu@example.com'],
    pending: true,
  },
  {
    name: '财务专员示例',
    role: 'finance',
    dept: '财务部',
    userid: 'wo-demo-user',
    aliases: ['Yuan'],
    emails: ['tangshuyuan@example.com'],
    pending: true,
  },
];

export function staticPersonByName(name) {
  const target = canonicalPersonName(name);
  if (!target) return null;
  return STATIC_PEOPLE.find((person) => person.name === target) || null;
}

export function staticPersonByEmail(email) {
  const target = canonicalEmail(email);
  if (!target) return null;
  return STATIC_PEOPLE.find((person) => person.emails.includes(target)) || null;
}

export function staticWecomIdentityByName(name) {
  const person = staticPersonByName(name);
  return person?.userid
    ? { userid: person.userid, name: person.name, role: person.role, dept: person.dept }
    : null;
}

function buildStaticUsers() {
  const users = {};
  for (const person of STATIC_PEOPLE) {
    if (person.userid) {
      users[person.userid] = {
        name: person.name,
        role: person.role,
        dept: person.dept,
        verified: true,
        identityKind: 'wecom',
      };
    }
    for (const alias of person.aliases || []) {
      users[alias] = {
        name: person.name,
        role: person.role,
        dept: person.dept,
        verified: false,
        identityKind: 'alias',
      };
    }
    for (const email of person.emails || []) {
      users[email] = {
        name: person.name,
        role: person.role,
        dept: person.dept,
        verified: false,
        identityKind: 'email',
      };
    }
    if (person.pending) {
      users[`pending:${person.name}`] = {
        name: person.name,
        role: person.role,
        dept: person.dept,
        verified: false,
        identityKind: 'pending',
      };
    }
    if (person.pendingDept) {
      users[`pending:${person.name}`] = {
        name: person.name,
        role: person.role,
        dept: person.pendingDept,
        verified: false,
        identityKind: 'pending',
      };
    }
  }
  return users;
}

export const STATIC_USERS = buildStaticUsers();
