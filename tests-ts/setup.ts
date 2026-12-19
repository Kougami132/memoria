import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 系统日志写入端上线后，任何创建 runtime 的测试都会落盘。
// 默认把日志重定向到临时目录，避免污染真实的 data/memoria.log。
process.env.LOG_PATH = join(mkdtempSync(join(tmpdir(), "memoria-test-log-")), "memoria.log");

// JSDOM 缺失的浏览器 API 轻量桩：主题化 Radix Select 的浮层依赖它们存在。
const globalScope = globalThis as unknown as Record<string, unknown>;

if (typeof globalScope.ResizeObserver === "undefined") {
  globalScope.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const elementPrototype = (
  globalScope.Element as { prototype: Record<string, unknown> } | undefined
)?.prototype;

if (elementPrototype) {
  if (!elementPrototype.scrollIntoView) elementPrototype.scrollIntoView = () => {};
  if (!elementPrototype.hasPointerCapture) elementPrototype.hasPointerCapture = () => false;
  if (!elementPrototype.setPointerCapture) elementPrototype.setPointerCapture = () => {};
  if (!elementPrototype.releasePointerCapture) elementPrototype.releasePointerCapture = () => {};
}
