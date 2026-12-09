// 测试运行器：把 node --test 的退出码与用例数守卫的判定合起来，任一不满足即失败。
//
// 为什么需要它：先前用 shell 管道把输出喂给守卫脚本，写法是
//   node --test "test/*.test.ts" | tee /dev/stderr | node scripts/test-guard.mjs
// 管道的退出码取的是最后一个命令，也就是守卫。于是「用例挂了但总数够」时
// 管道仍然 exit 0——防假绿的设施自己造出了假绿。实测：注入一条必失败的用例，
// node --test 返回 1，整条管道返回 0。
//
// 本脚本用 spawn 拿真实退出码，再做用例数判定，两条都过才算通过。

import { spawn } from 'node:child_process';

const GLOB = process.env.CEP_TEST_GLOB ?? 'test/*.test.mjs';
// 用例数下限：改造后新增了 Profile、场景解析、Provider 直连、本地账本四组用例，
// 基线从 41 抬到 49。本轮又新增了「按通道接入」一组（mcp / cli / skill 三通道、
// 连接复用、崩溃恢复、参数拼接、错误包装），基线抬到 103。
// 验收轮补了 cli 通道的执行期与配置期边界（超时掐进程、字符串模板、占位符序列化、
// 未知占位符报错、接入描述最小合法集），基线抬到 110。
// 低于下限说明有测试文件没被发现（glob 写错、后缀不对），那种「绿」是假的，
// 必须让运行器直接失败。
const MIN_TESTS = Number(process.env.CEP_MIN_TESTS ?? '113');

const child = spawn(
  process.execPath,
  ['--test', GLOB],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let output = '';
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
}

const exitCode = await new Promise((resolve, reject) => {
  child.on('error', reject);
  child.on('close', resolve);
});

// TAP 摘要行形如 "ℹ tests 29"，spec reporter 也可能输出 "# tests 29"。
const matches = [...output.matchAll(/^(?:ℹ|#)\s*tests\s+(\d+)\s*$/gm)];
const total = matches.reduce((sum, item) => sum + Number(item[1]), 0);

let failed = false;

if (exitCode !== 0) {
  console.error('[run-tests] ✗ 测试进程退出码 ' + exitCode + '，有用例失败。');
  failed = true;
}

if (matches.length === 0) {
  console.error('[run-tests] ✗ 未能解析出用例总数，视为失败。');
  failed = true;
} else if (total < MIN_TESTS) {
  console.error(
    '[run-tests] ✗ 用例数 ' + total + ' 低于下限 ' + MIN_TESTS + '，疑似测试文件未被发现。',
  );
  failed = true;
}

if (failed) {
  process.exit(1);
}

console.log('[run-tests] ✓ 用例数 ' + total + '（下限 ' + MIN_TESTS + '），全部通过。');
