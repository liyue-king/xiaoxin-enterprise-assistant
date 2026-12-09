/**
 * 测试 Twenty 登录链路
 * 用法：node src/test-twenty.js
 */
import { login, query, ping } from './twenty.js';

console.log('');
console.log('=== 1. HTTP 连通 ===');
const h = await ping();
console.log(h);

console.log('');
console.log('=== 2. 登录 + 切工作区 ===');
try {
  const info = await login();
  console.log('✅ 登录成功');
  console.log('   工作区:', info.workspace);
  console.log('   ID    :', info.workspaceId);
} catch (err) {
  console.log('❌ 登录失败:', err.message);
  process.exit(1);
}

console.log('');
console.log('=== 3. 查商机 ===');
try {
  const d = await query(`query{
    opportunities(first: 5, orderBy: [{createdAt: DescNullsLast}]){
      edges{ node{ id name amount{ amountMicros currencyCode } stage createdAt } }
    }
  }`);
  const list = d.opportunities.edges.map((e) => e.node);
  console.log(`✅ 查到 ${list.length} 条商机`);
  for (const o of list) {
    const amt = o.amount?.amountMicros
      ? (Number(o.amount.amountMicros) / 1_000_000).toLocaleString()
      : '-';
    console.log(`   · ${o.name}  |  ${o.stage}  |  ${amt}`);
  }
} catch (err) {
  console.log('❌ 查询失败:', err.message);
}

console.log('');
console.log('=== 4. 查项目（自定义对象）===');
try {
  const d = await query(`query{
    projects(first: 5){ edges{ node{ id name projectNumber stage } } }
  }`);
  const list = d.projects.edges.map((e) => e.node);
  console.log(`✅ 查到 ${list.length} 条项目`);
  for (const p of list) {
    console.log(`   · ${p.projectNumber ?? '-'}  |  ${p.name}  |  ${p.stage ?? '-'}`);
  }
} catch (err) {
  console.log('❌ 查询失败:', err.message);
}

console.log('');
