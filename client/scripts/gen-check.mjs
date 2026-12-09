#!/usr/bin/env node
// 契约与类型漂移检查（09 计划 §2.3 防护的落地实现）。
//
// 链路：pydantic 模型 -> export_openapi.py -> 仓库根 openapi.json -> openapi-typescript
//       -> client/src/types.generated.ts
// 任何一环不同步，客户端就会按旧类型调用新服务端。本脚本守的是最后一道：
// 用 openapi.json 的 sha256 指纹比对「上次生成时」的指纹。
//
// openapi-typescript 的产物头部不含哈希，所以指纹另存一份在
// client/src/.openapi.sha256，由 gen 流程（--write）写入，必须入库。
//
// 零依赖：只用 node: 内建模块。纯检查，不改任何源码。

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 路径以脚本自身位置为锚点，保证任意 cwd 下调用都指向同一份文件。
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(CLIENT_DIR, '..');

const OPENAPI_PATH = resolve(REPO_ROOT, 'openapi.json');
const TYPES_PATH = resolve(CLIENT_DIR, 'src', 'types.generated.ts');
const FINGERPRINT_PATH = resolve(CLIENT_DIR, 'src', '.openapi.sha256');

// openapi-typescript 每一份产物都必须带这行，用来识别人手覆盖。
const GENERATED_MARKER = 'This file was auto-generated';

const REPAIR_COMMAND = 'cd client && pnpm gen';
const MANUAL_EDIT_HINT =
  '禁止手工修改 src/types.generated.ts，请运行 ' + REPAIR_COMMAND + ' 重新生成。';

const PREFIX = '[gen-check] ';

// 只做输出的薄封装，统一前缀，方便 CI 日志里 grep。
function info(message) {
  console.log(PREFIX + message);
}

function fail(message) {
  console.error(PREFIX + '✗ ' + message);
}

function hint(message) {
  console.error(PREFIX + '  ' + message);
}

function shortHash(hash) {
  return hash.slice(0, 12);
}

function sha256OfFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// 校验生成文件本身的完整性：存在、非空、带生成标记。
// 返回 null 表示通过，返回字符串表示失败原因。
function checkGeneratedFile() {
  if (!existsSync(TYPES_PATH)) {
    fail('生成文件不存在：' + TYPES_PATH);
    hint('修复：' + REPAIR_COMMAND);
    return 'missing';
  }

  const content = readFileSync(TYPES_PATH, 'utf8');

  if (content.trim().length === 0) {
    fail('生成文件为空：' + TYPES_PATH);
    hint('修复：' + REPAIR_COMMAND);
    return 'empty';
  }

  if (!content.includes(GENERATED_MARKER)) {
    fail('文件不是 openapi-typescript 生成的：' + TYPES_PATH);
    hint('缺少头部标记：' + GENERATED_MARKER);
    hint(MANUAL_EDIT_HINT);
    return 'marker';
  }

  return null;
}

function runWrite() {
  if (!existsSync(OPENAPI_PATH)) {
    fail('契约文件不存在：' + OPENAPI_PATH);
    hint('修复：make openapi');
    return 1;
  }

  // 先验生成文件，避免把指纹记到一个来路不明的文件上。
  if (checkGeneratedFile() !== null) {
    return 1;
  }

  const hash = sha256OfFile(OPENAPI_PATH);
  writeFileSync(FINGERPRINT_PATH, hash + '\n', 'utf8');
  info('已写入契约指纹：' + FINGERPRINT_PATH);
  info('  openapi.json sha256: ' + hash);
  info('  sha256 前 12 位: ' + shortHash(hash));
  return 0;
}

function runCheck() {
  if (!existsSync(OPENAPI_PATH)) {
    fail('契约文件不存在：' + OPENAPI_PATH);
    hint('修复：make openapi');
    return 1;
  }

  // 先查生成文件是否被手写覆盖，再查是否落后于契约。
  if (checkGeneratedFile() !== null) {
    return 1;
  }

  if (!existsSync(FINGERPRINT_PATH)) {
    fail('缺少契约指纹文件：' + FINGERPRINT_PATH);
    hint('无法判断类型是否与契约同步。');
    hint('修复：' + REPAIR_COMMAND);
    return 1;
  }

  const currentHash = sha256OfFile(OPENAPI_PATH);
  const recordedHash = readFileSync(FINGERPRINT_PATH, 'utf8').trim().toLowerCase();

  if (currentHash !== recordedHash) {
    fail('契约已变更但类型未重新生成。');
    hint('openapi.json       sha256 前 12 位: ' + shortHash(currentHash));
    hint('.openapi.sha256    sha256 前 12 位: ' + shortHash(recordedHash));
    hint('修复：' + REPAIR_COMMAND);
    return 1;
  }

  info('✓ 契约与类型一致。');
  info('  openapi.json sha256 前 12 位: ' + shortHash(currentHash));
  return 0;
}

function main(argv) {
  // 只认 --write，其余参数一律忽略，避免未知参数静默改变行为。
  if (argv.includes('--write')) {
    return runWrite();
  }

  return runCheck();
}

process.exit(main(process.argv.slice(2)));
