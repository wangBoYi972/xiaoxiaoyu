import assert from 'node:assert/strict';
import { compactMessages, digestMessages, estimateTokens } from '../src/main/agent/compact.ts';

let passed = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error: any) {
    console.error(`  ✗ ${name}\n    ${error?.message || error}`);
    process.exitCode = 1;
  }
}

const user = (text: string) => ({ role: 'user', content: text });
const assistant = (text: string) => ({ role: 'assistant', content: text });

console.log('\n[compact] 上下文压缩');

check('预算内原样返回，不压缩', () => {
  const messages = [user('你好'), assistant('有什么可以帮你')];
  const result = compactMessages(messages, 10_000);
  assert.equal(result.compacted, false);
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[0].content, '你好');
});

check('超预算时触发压缩，且保留最近消息', () => {
  const messages: any[] = [];
  for (let i = 0; i < 40; i++) {
    messages.push(user(`第 ${i} 轮需求：把 src/modules/file-${i}.ts 里的逻辑改成异步`));
    messages.push(assistant(`第 ${i} 轮处理完成，已修改 file-${i}.ts`));
  }
  const result = compactMessages(messages, 600);
  assert.equal(result.compacted, true);
  assert.ok(result.droppedCount > 0);
  // 最新一条必须还在，否则模型看不到当前问题
  const last = messages[messages.length - 1];
  assert.ok(result.messages.includes(last));
});

check('摘要包含用户需求与涉及文件，且放在最前（system 之后）', () => {
  const older = [
    user('请修改 src/renderer/App.tsx 的登录门'),
    assistant('已修改 src/renderer/App.tsx，把游客判断提到最前'),
    user('再改一下 src/main/ipc/chat.ipc.ts 的确认超时'),
    assistant('确认超时已从 60s 改为 180s'),
  ];
  const digest = digestMessages(older);
  assert.ok(digest.includes('登录门'));
  assert.ok(digest.includes('src/renderer/App.tsx'));
  assert.ok(digest.includes('chat.ipc.ts'));
});

check('摘要本身受预算约束，不会撑爆上下文', () => {
  const huge = [user('需求'.repeat(5000)), assistant('结论'.repeat(5000))];
  const digest = digestMessages(huge, 200);
  // 200 * 3 = 600 字符上限，加上截断提示
  assert.ok(digest.length < 900, `摘要长度 ${digest.length} 超出预期`);
});

check('以 system 开头的消息保持在前，摘要插在其后', () => {
  const messages: any[] = [
    { role: 'system', content: '你是编码助手' },
    ...Array.from({ length: 20 }, (_, i) => user(`需求 ${i} `.repeat(40))),
  ];
  const result = compactMessages(messages, 300);
  assert.equal(result.messages[0].role, 'system');
  assert.equal(result.messages[0].content, '你是编码助手');
  assert.equal(result.messages[1].__compacted, true);
});

check('token 估算对数组内容不崩溃', () => {
  const tokens = estimateTokens([{ type: 'text', text: '你好世界' }, 'abc']);
  assert.ok(tokens > 0 && Number.isFinite(tokens));
});

console.log(`\n${passed} 项通过\n`);
if (process.exitCode) {
  console.error('compact 验证失败');
}
