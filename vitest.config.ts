import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Web 端依赖装在 web/node_modules；测试从仓库根目录驱动 React 页面，
// 必须把这些包解析到同一份副本，否则会出现「多份 React」导致 hooks 失效。
const webModules = (name: string) =>
  fileURLToPath(new URL(`./web/node_modules/${name}`, import.meta.url));

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: {
      // Web 端与 Node 端共用 `@/` 前缀；测试里同时驱动两侧，统一指向 web/src。
      "@": fileURLToPath(new URL("./web/src", import.meta.url)),
      react: webModules("react"),
      "react-dom": webModules("react-dom"),
      "react-router-dom": webModules("react-router-dom"),
      "react-router": webModules("react-router"),
      "@tanstack/react-query": webModules("@tanstack/react-query"),
      "react-markdown": webModules("react-markdown"),
      "remark-gfm": webModules("remark-gfm"),
      "lucide-react": webModules("lucide-react"),
    },
  },
  test: {
    // 统一的重定向配置：测试运行期不写真实 data/memoria.log。
    setupFiles: ["tests-ts/setup.ts"],
    // 本仓库运行在共享网络盘上，单个 jsdom 环境的初始化成本很高；默认按 CPU 核数（16）
    // 全量并发时，多个重度 JSDOM 套件会互相饿死，导致个别用例偶发超出 15s 超时。
    // 限制并发即可稳定全绿（实测 3 workers 下 28 个测试文件 / 175 个用例全部通过）。
    maxWorkers: 3,
    minWorkers: 1,
  },
});
