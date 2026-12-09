// 已脱敏的演示人员目录。身份服务与权限核心共用这一份数据。
const PERSON_NAME_ALIASES = new Map([]);
const EMAIL_ALIASES = new Map([]);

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
    name: '管理员甲',
    role: 'admin',
    dept: '管理层',
    userid: 'wo-demo-admin-1',
    aliases: ['AdminOne'],
    emails: ['admin1@example.com'],
  },
  {
    name: '管理员乙',
    role: 'admin',
    dept: '管理层',
    userid: 'wo-demo-admin-2',
    aliases: ['AdminTwo'],
    emails: ['admin2@example.com'],
  },
  {
    name: '外部合伙人',
    role: 'partner',
    dept: '管理层',
    aliases: ['PartnerDemo'],
    emails: ['partner@example.com'],
  },
  {
    name: '方案工程师示例',
    role: 'solution',
    dept: '方案部',
    userid: 'wo-demo-solution',
    aliases: ['SolutionDemo'],
    emails: ['solution@example.com'],
  },
  {
    name: '研发工程师示例',
    role: 'rd',
    dept: '研发部',
    userid: 'wo-demo-rd',
    aliases: ['RDDemo'],
    emails: ['rd@example.com'],
  },
  {
    name: '商务专员示例',
    role: 'commerce',
    dept: '商务部',
    userid: 'wo-demo-commerce',
    aliases: ['CommerceDemo'],
    emails: ['commerce@example.com'],
  },
  {
    name: '财务专员示例',
    role: 'finance',
    dept: '财务部',
    userid: 'wo-demo-finance',
    aliases: ['FinanceDemo'],
    emails: ['finance@example.com'],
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
  }
  return users;
}

export const STATIC_USERS = buildStaticUsers();
