import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";

// 工单 02：主机工具超过 8,000 字符后安全卸载。
// 唯一接缝：公开会话运行时 + 模拟 SSH 传输边界（hostRunner）。

interface Setup {
  runtime: MemoriaAgentRuntime;
  faux: FauxProviderHandle;
  hostId: string;
  outputs: string[];
  executed: string[];
}

async function setup(options: { output?: () => { stdout: string; stderr?: string; exitCode?: number; truncated?: boolean }; fail?: Error } = {}) {
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "huge", contextWindow: 256_000, maxTokens: 32_000 },
      { id: "wide", contextWindow: 128_000, maxTokens: 16_000 },
      { id: "small", contextWindow: 8_000, maxTokens: 1_000 },
    ],
  });
  const outputs: string[] = [];
  const executed: string[] = [];
  const runtime = await MemoriaAgentRuntime.create({
    dbPath: ":memory:",
    customProviders: [faux.provider],
    toolResultDir: mkdtempSync(join(tmpdir(), "memoria-host-")),
    hostRunner: async (_host, command) => {
      executed.push(command);
      if (options.fail) throw options.fail;
      const next = options.output?.() ?? { stdout: "ok" };
      outputs.push(next.stdout);
      return { exitCode: next.exitCode ?? 0, stdout: next.stdout, stderr: next.stderr ?? "", ...(next.truncated ? { truncated: true } : {}) };
    },
  });
  const host = runtime.hostManager.createHost({
    name: "prod-a",
    host: "10.9.8.7",
    port: 2222,
    username: "root",
    auth_type: "password",
    credential: "secret",
    security_profile: "autonomous",
    proxy_url: "socks5://proxy.internal.example:1080",
  });
  return { runtime, faux, hostId: host.id, outputs, executed };
}

function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text")
    .map((block: any) => block.text)
    .join("");
}

function toolResultText(messages: readonly any[]): string {
  return messages
    .filter((message) => message?.role === "toolResult")
    .map((message) => messageText(message))
    .join("\n");
}

async function newConversation(
  runtime: MemoriaAgentRuntime,
  hostId: string,
  modelId = "huge",
): Promise<Conversation> {
  const { conversation } = await runtime.createConversation({
    modelProvider: "faux",
    modelId,
    scope: { hostIds: [hostId] },
  });
  return conversation;
}

async function runToolRound(
  conversation: Conversation,
  faux: FauxProviderHandle,
  toolCall: { name: string; arguments: any },
): Promise<readonly any[]> {
  let captured: readonly any[] | undefined;
  let first = true;
  const respond: FauxResponseFactory = ({ messages }) => {
    if (first) {
      first = false;
      return fauxAssistantMessage(fauxToolCall(toolCall.name, toolCall.arguments), {
        stopReason: "toolUse",
      });
    }
    if (captured === undefined && messages.some((message: any) => message?.role === "toolResult")) {
      captured = messages;
    }
    return fauxAssistantMessage("已处理");
  };
  faux.setResponses(Array.from({ length: 12 }, () => respond));
  const task = await conversation.submit({ type: "input", content: "排查主机" }, ctx);
  const settled = await task.wait(ctx);
  expect(settled.status).toBe("done");
  return captured ?? [];
}

function durableIdOf(runtime: MemoriaAgentRuntime, conversation: Conversation): string {
  return String(runtime.db.getConversation(String(conversation.id))!.durableId);
}

it("余量充足时 host_exec 与 host_read_log 的 7,999、8,000 字符保留，8,001 字符卸载", async () => {
  let size = 0;
  const { runtime, faux, hostId } = await setup({
    output: () => ({ stdout: "L".repeat(size) }),
  });
  try {
    for (const name of ["host_exec", "host_read_log"] as const) {
      for (const keep of [7_999, 8_000]) {
        size = keep;
        const conversation = await newConversation(runtime, hostId);
        const request = await runToolRound(conversation, faux, {
          name,
          arguments: name === "host_exec" ? { host_id: hostId, command: "cat big.log" } : { host_id: hostId, path: "/var/log/app.log" },
        });
        const text = toolResultText(request);
        expect(text).toContain("L".repeat(keep));
        expect(text).not.toContain("[工具结果已卸载]");
      }
      size = 8_001;
      const conversation = await newConversation(runtime, hostId);
      const request = await runToolRound(conversation, faux, {
        name,
        arguments: name === "host_exec" ? { host_id: hostId, command: "cat big.log" } : { host_id: hostId, path: "/var/log/app.log" },
      });
      const text = toolResultText(request);
      expect(text).toContain("[工具结果已卸载]");
      expect(text).toContain("原文共 8001 字符");
      expect(text).not.toContain("L".repeat(8_001));
      expect(runtime.toolResults.listRefs(durableIdOf(runtime, conversation))).toHaveLength(1);
    }
  } finally {
    await runtime.close();
  }
});

it("30,000 字符的主机日志可按结果路径找回中间标记，不重新执行命令", async () => {
  const middle = "主机日志中间标记HOSTMIDDLE";
  const log = `${"a".repeat(20_000)}${middle}${"b".repeat(10_000)}`;
  const { runtime, faux, hostId, executed } = await setup({ output: () => ({ stdout: log }) });
  try {
    const conversation = await newConversation(runtime, hostId, "wide");
    const request = await runToolRound(conversation, faux, {
      name: "host_read_log",
      arguments: { host_id: hostId, path: "/var/log/app.log", lines: 100 },
    });
    const preview = toolResultText(request);
    expect(preview).toContain("[工具结果已卸载]");
    expect(preview).not.toContain(middle);
    const path = /res_[a-z0-9]+\.txt/.exec(preview)?.[0]!;
    expect(path).toBeTruthy();
    expect(executed).toHaveLength(1);

    const pages: string[] = [];
    const respond: FauxResponseFactory = ({ messages }) => {
      const last = [...messages].reverse().find((message: any) => message?.role === "toolResult");
      const text = last ? messageText(last) : "";
      if (String((last as any)?.toolName) === "read_tool_result") pages.push(text);
      if (text.includes(middle)) return fauxAssistantMessage("找到中间标记");
      const offset = Number(/offset=(\d+)/.exec(text)?.[1] ?? 1);
      return fauxAssistantMessage(fauxToolCall("read_tool_result", { path, offset }), {
        stopReason: "toolUse",
      });
    };
    faux.setResponses(Array.from({ length: 20 }, () => respond));
    const submission = await conversation.submit({ type: "input", content: "找回中间日志" }, ctx);
    await submission.wait(ctx);
    expect(pages.join("")).toContain(middle);
    // 卸载与回读都没有重新执行主机命令。
    expect(executed).toHaveLength(1);
  } finally {
    await runtime.close();
  }
});

it("小窗口的 Token 预算早于 8,000 字符生效", async () => {
  const { runtime, faux, hostId } = await setup({ output: () => ({ stdout: "M".repeat(5_000) }) });
  try {
    const conversation = await newConversation(runtime, hostId, "small");
    const request = await runToolRound(conversation, faux, {
      name: "host_exec",
      arguments: { host_id: hostId, command: "cat medium.log" },
    });
    const text = toolResultText(request);
    expect(text).toContain("[工具结果已卸载]");
    expect(text).toContain("原文共 5000 字符");
  } finally {
    await runtime.close();
  }
});

it("预览、文件、回读、历史与审计中都没有凭据和主机连接标识残留", async () => {
  const secretOutput = [
    "正常日志行".repeat(3_000),
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAsecretkeymaterial",
    "-----END RSA PRIVATE KEY-----",
    "DB_PASSWORD=supersecret-value",
    '{"api_key": "sk-live-abcdef"}',
    "连接 10.9.8.7:2222 经 socks5://proxy.internal.example:1080 转发",
    "尾部标记TAIL",
  ].join("\n");
  const { runtime, faux, hostId } = await setup({ output: () => ({ stdout: secretOutput }) });
  try {
    const conversation = await newConversation(runtime, hostId);
    const request = await runToolRound(conversation, faux, {
      name: "host_exec",
      arguments: { host_id: hostId, command: "cat /etc/app.env" },
    });
    const text = toolResultText(request);
    const durableId = durableIdOf(runtime, conversation);
    const refs = runtime.toolResults.listRefs(durableId);
    const fileContent = refs.length > 0 ? (await import("node:fs")).readFileSync(refs[0].path, "utf8") : "";
    const history = JSON.stringify(await runtime.getConversationMessages(String(conversation.id)));
    const audit = JSON.stringify(runtime.db.listHostAuditLogs({ hostId, limit: 20 }).items);
    for (const leaked of [
      "BEGIN RSA PRIVATE KEY",
      "secretkeymaterial",
      "supersecret-value",
      "sk-live-abcdef",
      "10.9.8.7",
      "proxy.internal.example",
    ]) {
      expect(text).not.toContain(leaked);
      expect(fileContent).not.toContain(leaked);
      expect(history).not.toContain(leaked);
      expect(audit).not.toContain(leaked);
    }
    expect(text).toContain("尾部标记TAIL");
    expect(text).toContain("[REDACTED PRIVATE KEY]");
    expect(fileContent).toContain("[REDACTED PRIVATE KEY]");
  } finally {
    await runtime.close();
  }
});

it("采集在敏感字段中途结束时遮蔽残留片段，并注明未采集部分无法恢复", async () => {
  const truncatedOutput = `日志开始\n${"x".repeat(9_000)}\nDB_PASSWORD=leaked-tail-value`;
  const { runtime, faux, hostId } = await setup({
    output: () => ({ stdout: truncatedOutput, truncated: true }),
  });
  try {
    const conversation = await newConversation(runtime, hostId);
    const request = await runToolRound(conversation, faux, {
      name: "host_exec",
      arguments: { host_id: hostId, command: "cat /var/log/huge.log" },
    });
    const text = toolResultText(request);
    expect(text).not.toContain("leaked-tail-value");
    expect(text).toContain("采集已达上限");
    expect(text).toContain("未采集部分无法恢复");
    // 落盘文件同样不含残留敏感片段，并注明可恢复范围。
    const refs = runtime.toolResults.listRefs(durableIdOf(runtime, conversation));
    expect(refs).toHaveLength(1);
    const fileContent = (await import("node:fs")).readFileSync(refs[0].path, "utf8");
    expect(fileContent).not.toContain("leaked-tail-value");
    expect(fileContent).toContain("未采集部分无法恢复");
  } finally {
    await runtime.close();
  }
});

it("主机审批、执行结果与审计预览保持原约定，卸载失败不重复执行原操作", async () => {
  const { runtime, faux, hostId, executed } = await setup({
    output: () => ({ stdout: `${"z".repeat(9_000)}尾部`, exitCode: 2 }),
  });
  try {
    const conversation = await newConversation(runtime, hostId);
    runtime.toolResults.simulate.failWrite = true;
    const request = await runToolRound(conversation, faux, {
      name: "host_exec",
      arguments: { host_id: hostId, command: "false && cat big.log" },
    });
    runtime.toolResults.simulate.failWrite = false;
    const text = toolResultText(request);
    expect(text).toContain("[工具结果未能保存]");
    expect(text).not.toContain("read_tool_result");
    const toolMessage = request.find((message: any) => message?.role === "toolResult") as any;
    // 原命令的失败状态保持不变。
    expect(toolMessage.isError).toBe(true);
    expect(toolMessage.toolName).toBe("host_exec");
    expect(executed).toHaveLength(1);

    // 审计预览仍保持原有限制（不超过 500 字符 + 省略号）。
    const audit = runtime.db.listHostAuditLogs({ hostId, limit: 5 }).items as any[];
    expect(audit[0].output_preview.length).toBeLessThanOrEqual(510);
    expect(audit[0].exit_code).toBe(2);
  } finally {
    await runtime.close();
  }
});

// 复验回归（工单 02）：截断提示只是工具输出文字，不能当作脱敏边界；两个流必须在合并前分别处理。
it("stdout 以截断提示结尾且 stderr 含未闭合密钥字段时，预览、文件、回读、历史与审计均无残留", async () => {
  const note = "\n\n... [Output truncated at 262144 bytes] ...";
  const stdout = `日志行\n`.repeat(2_000) + note;
  const stderr = '{"password":"SYNTHETIC_TAIL';
  const { runtime, faux, hostId } = await setup({
    output: () => ({ stdout, stderr, truncated: true }),
  });
  try {
    const conversation = await newConversation(runtime, hostId, "wide");
    const request = await runToolRound(conversation, faux, {
      name: "host_exec",
      arguments: { host_id: hostId, command: "cat /var/log/app.log" },
    });
    const text = toolResultText(request);
    expect(text).not.toContain("SYNTHETIC_TAIL");
    expect(text).toContain("采集已达上限");
    const refs = runtime.toolResults.listRefs(durableIdOf(runtime, conversation));
    expect(refs.length).toBeGreaterThan(0);
    const fileContent = (await import("node:fs")).readFileSync(refs[0].path, "utf8");
    expect(fileContent).not.toContain("SYNTHETIC_TAIL");
    const history = JSON.stringify(await runtime.getConversationMessages(String(conversation.id)));
    expect(history).not.toContain("SYNTHETIC_TAIL");
    const audit = JSON.stringify(runtime.db.listHostAuditLogs({ hostId, limit: 20 }).items);
    expect(audit).not.toContain("SYNTHETIC_TAIL");
    // 回读同一路径同样没有残留。
    const read = await runToolRound(conversation, faux, {
      name: "read_tool_result",
      arguments: { path: refs[0].path, offset: 1 },
    });
    expect(toolResultText(read)).not.toContain("SYNTHETIC_TAIL");
  } finally {
    await runtime.close();
  }
});

it("stderr 中途截断未闭合私钥块与 stdout 中途截断密钥赋值都被安全省略", async () => {
  const { runtime, faux, hostId } = await setup({
    output: () => ({
      stdout: `日志开始\n${"x".repeat(9_000)}\nDB_PASSWORD=SYNTHETIC_STDOUT_TAIL`,
      stderr: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEASYNTHETIC_STDERR_TAIL",
      truncated: true,
    }),
  });
  try {
    const conversation = await newConversation(runtime, hostId);
    const request = await runToolRound(conversation, faux, {
      name: "host_exec",
      arguments: { host_id: hostId, command: "cat /var/log/app.log" },
    });
    const text = toolResultText(request);
    expect(text).not.toContain("SYNTHETIC_STDOUT_TAIL");
    expect(text).not.toContain("SYNTHETIC_STDERR_TAIL");
    expect(text).toContain("未采集部分无法恢复");
    const refs = runtime.toolResults.listRefs(durableIdOf(runtime, conversation));
    const fileContent = (await import("node:fs")).readFileSync(refs[0].path, "utf8");
    expect(fileContent).not.toContain("SYNTHETIC_STDOUT_TAIL");
    expect(fileContent).not.toContain("SYNTHETIC_STDERR_TAIL");
    const audit = JSON.stringify(runtime.db.listHostAuditLogs({ hostId, limit: 20 }).items);
    expect(audit).not.toContain("SYNTHETIC_STDOUT_TAIL");
    expect(audit).not.toContain("SYNTHETIC_STDERR_TAIL");
  } finally {
    await runtime.close();
  }
});

// 代码审查回归（工单 02）：敏感内容即使没有结束标记也要遮蔽，且不依赖采集触顶。
it("未触顶的输出以未闭合敏感片段结尾时，预览、文件、历史与审计都无残留", async () => {
  const stdout = [
    "日志开始",
    ...Array.from({ length: 1_200 }, (_, i) => `第 ${i} 行正常日志`),
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEASYSTEM_UNCLOSED_KEY_BODY",
    '{"password":"SYSTEM_UNCLOSED_JSON_TAIL',
  ].join("\n");
  const { runtime, faux, hostId } = await setup({ output: () => ({ stdout }) });
  try {
    const conversation = await newConversation(runtime, hostId, "wide");
    const request = await runToolRound(conversation, faux, {
      name: "host_exec",
      arguments: { host_id: hostId, command: "cat /var/log/app.log" },
    });
    const text = toolResultText(request);
    const durableId = durableIdOf(runtime, conversation);
    const refs = runtime.toolResults.listRefs(durableId);
    expect(refs).toHaveLength(1);
    const fileContent = (await import("node:fs")).readFileSync(refs[0].path, "utf8");
    const history = JSON.stringify(await runtime.getConversationMessages(String(conversation.id)));
    const audit = JSON.stringify(runtime.db.listHostAuditLogs({ hostId, limit: 20 }).items);
    for (const leaked of ["SYSTEM_UNCLOSED_KEY_BODY", "SYSTEM_UNCLOSED_JSON_TAIL", "BEGIN RSA PRIVATE KEY"]) {
      expect(text).not.toContain(leaked);
      expect(fileContent).not.toContain(leaked);
      expect(history).not.toContain(leaked);
      expect(audit).not.toContain(leaked);
    }
    // 采集未触顶：不出现“采集已达上限”的说明，但已省略的私钥内容仍明示。
    expect(text).not.toContain("采集已达上限");
    expect(text).toContain("已省略未完整采集的私钥内容");
  } finally {
    await runtime.close();
  }
});

it("主机异常信息中的未闭合敏感片段同样被遮蔽", async () => {
  const { runtime, faux, hostId } = await setup({
    fail: new Error(
      "SSH 通道中断：-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEASYSTEM_ERROR_KEY_BODY",
    ),
  });
  try {
    const conversation = await newConversation(runtime, hostId);
    const request = await runToolRound(conversation, faux, {
      name: "host_exec",
      arguments: { host_id: hostId, command: "cat /etc/app.env" },
    });
    const text = toolResultText(request);
    expect(text).not.toContain("SYSTEM_ERROR_KEY_BODY");
    expect(text).toContain("主机命令执行异常");
    const audit = JSON.stringify(runtime.db.listHostAuditLogs({ hostId, limit: 20 }).items);
    expect(audit).not.toContain("SYSTEM_ERROR_KEY_BODY");
  } finally {
    await runtime.close();
  }
});
