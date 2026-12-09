/**
 * 测试专用：node: 内建模块的窄类型声明（client/test/node-builtins.d.ts）。
 *
 * 为什么手写声明而不是安装 @types/node：
 *     client/tsconfig.json 刻意保持 "types": []，让 src/ 只能看见标准 Web API
 *     （客户端的硬约束是「在浏览器里也能跑」）。测试必须用 node:test、
 *     node:assert 与 node:child_process，若为此引入 @types/node，Node 全局
 *     （process、Buffer、require、__dirname）会同时对 src/ 可见，那道类型门禁
 *     就形同虚设。因此这里只为「测试实际用到的符号」写最小声明，作用范围仅
 *     test/ 目录，src/ 看到的依旧是原来的 Web API 集合。
 *
 * 维护边界：
 *     只声明被本目录测试用到的成员。新增测试需要新的 Node API 时按需补一条，
 *     不要把 @types/node 的内容整段抄进来——那等于绕回了上面的问题。
 *
 * 约定：注释使用中文（全角标点），标识符使用英文；本仓库禁止反引号。
 */

declare module 'node:test' {
  /** 测试用例的上下文对象。 */
  export interface TestContext {
    /** 输出一条诊断信息，用例失败时随报告一起展示。 */
    diagnostic(message: string): void;
  }

  /** 测试用例的选项。 */
  export interface TestOptions {
    /** 跳过本用例；传字符串时该字符串会作为跳过原因展示。 */
    skip?: boolean | string;
    /** 单用例超时（毫秒）。 */
    timeout?: number;
  }

  /** 测试函数签名：可以是同步，也可以返回 Promise。 */
  export type TestFn = (context: TestContext) => void | Promise<void>;

  /** 定义一个测试用例。 */
  export function test(name: string, fn: TestFn): Promise<void>;
  export function test(
    name: string,
    options: TestOptions,
    fn: TestFn,
  ): Promise<void>;

  /** 文件级前置钩子：在本文件全部用例之前执行一次。 */
  export function before(fn: () => void | Promise<void>): void;

  /** 文件级后置钩子：在本文件全部用例之后执行一次，前序用例失败也会执行。 */
  export function after(fn: () => void | Promise<void>): void;

  const defaultExport: typeof test;
  export default defaultExport;
}

declare module 'node:assert/strict' {
  /**
   * strict 模式的断言集合。
   *
   * 断言函数声明为断言签名（asserts）而不是返回 void，是为了让 ok 之后的
   * 代码能直接使用被断言的值，不必再写一次空值判断。
   */
  export interface AssertStrict {
    (value: unknown, message?: string): asserts value;

    ok(value: unknown, message?: string): asserts value;

    equal(actual: unknown, expected: unknown, message?: string): void;

    notEqual(actual: unknown, expected: unknown, message?: string): void;

    deepEqual(actual: unknown, expected: unknown, message?: string): void;

    match(actual: string, pattern: RegExp, message?: string): void;

    fail(message?: string): never;
  }

  const assert: AssertStrict;
  export default assert;
}

declare module 'node:child_process' {
  /** 子进程的输出流：只声明本目录测试用到的读取方式。 */
  export interface ChildStream {
    /** 设成 utf8 后，data 回调拿到的是字符串而不是字节数组。 */
    setEncoding(encoding: string): void;
    on(event: 'data', listener: (chunk: string) => void): void;
  }

  /** 子进程句柄。 */
  export interface ChildProcess {
    readonly pid?: number;
    readonly exitCode: number | null;
    readonly stdout: ChildStream | null;
    readonly stderr: ChildStream | null;
    kill(signal?: 'SIGTERM' | 'SIGKILL' | 'SIGINT'): boolean;
    on(
      event: 'exit',
      listener: (code: number | null, signal: string | null) => void,
    ): void;
    on(event: 'error', listener: (error: Error) => void): void;
  }

  export interface SpawnOptions {
    cwd?: string;
    env?: { [key: string]: string | undefined };
    stdio?: 'ignore' | 'pipe' | readonly ('ignore' | 'pipe')[];
  }

  export function spawn(
    command: string,
    args: readonly string[],
    options?: SpawnOptions,
  ): ChildProcess;
}

declare module 'node:net' {
  /** listen 之后 address 返回的监听地址。 */
  export interface AddressInfo {
    address: string;
    port: number;
  }

  /** TCP 服务端：只声明「试着占一个端口再释放」所需的方法。 */
  export interface Server {
    listen(port: number, host: string): Server;
    once(event: 'listening', listener: () => void): Server;
    once(
      event: 'error',
      listener: (error: Error & { code?: string }) => void,
    ): Server;
    close(callback?: () => void): Server;
    address(): AddressInfo | string | null;
  }

  export function createServer(): Server;
}

declare module 'node:path' {
  /** 把路径片段拼成绝对路径并规范化。 */
  export function resolve(...segments: string[]): string;
  /** 取路径的目录部分。 */
  export function dirname(input: string): string;
  /** 取路径的文件名部分。 */
  export function basename(input: string, suffix?: string): string;
  /** 把路径转成平台的绝对形式。 */
  export function normalize(input: string): string;
}

declare module 'node:url' {
  /** 把 file: URL 转成本地路径。 */
  export function fileURLToPath(url: string | URL): string;
}
