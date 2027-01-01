import net from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import {
  HostManager,
  isLoopbackOrUnspecifiedHost,
  redactHostEndpoints,
  redactHostOutput,
  type HostEndpointTarget,
  type HostTransportRunner,
} from "../src/host/executor.ts";
import { ProxyServerUnreachableError } from "../src/host/proxy.ts";
import { createApp } from "../src/server/app.ts";

const IPV4_TARGET: HostEndpointTarget = { name: "hk-vps", host: "1.2.3.4", port: 2222 };
const DOMAIN_TARGET: HostEndpointTarget = { name: "web-node", host: "vps.example.net", port: 22 };
const IPV6_TARGET: HostEndpointTarget = { name: "v6-node", host: "2001:db8::10", port: 2222 };

describe("redactHostEndpoints 连接标识脱敏纯函数", () => {
  it("IPv4 裸地址与 host:port 精确替换为 [HOST:<别名>] 且不残留端口", () => {
    expect(redactHostEndpoints("ssh -p 2222 root@1.2.3.4", [IPV4_TARGET])).toBe(
      "ssh -p 2222 root@[HOST:hk-vps]",
    );
    expect(redactHostEndpoints("1.2.3.4:2222", [IPV4_TARGET])).toBe("[HOST:hk-vps]");
    expect(redactHostEndpoints("banner from 1.2.3.4 ok", [IPV4_TARGET])).toBe(
      "banner from [HOST:hk-vps] ok",
    );
  });

  it("域名裸地址与 host:port 精确替换为 [HOST:<别名>]", () => {
    expect(redactHostEndpoints("vps.example.net:22 -> vps.example.net", [DOMAIN_TARGET])).toBe(
      "[HOST:web-node] -> [HOST:web-node]",
    );
    expect(redactHostEndpoints("https://vps.example.net/health", [DOMAIN_TARGET])).toBe(
      "https://[HOST:web-node]/health",
    );
    expect(redactHostEndpoints("VPS.Example.NET:22", [DOMAIN_TARGET])).toBe("[HOST:web-node]");
  });

  it("IPv6 的 [host]:port、[host] 与裸地址均替换为 [HOST:<别名>]", () => {
    expect(redactHostEndpoints("[2001:db8::10]:2222", [IPV6_TARGET])).toBe("[HOST:v6-node]");
    expect(redactHostEndpoints("listen [2001:db8::10] tcp", [IPV6_TARGET])).toBe(
      "listen [HOST:v6-node] tcp",
    );
    expect(redactHostEndpoints("addr 2001:db8::10 up", [IPV6_TARGET])).toBe(
      "addr [HOST:v6-node] up",
    );
  });

  it("跨主机交叉脱敏：A 主机回显中的 B 主机地址替换为 B 的别名", () => {
    const targets: HostEndpointTarget[] = [
      { name: "alpha", host: "1.2.3.4", port: 22 },
      { name: "beta", host: "5.6.7.8", port: 2200 },
    ];
    expect(redactHostEndpoints("alpha(1.2.3.4) saw 5.6.7.8:2200", targets)).toBe(
      "alpha([HOST:alpha]) saw [HOST:beta]",
    );
  });

  it("地址边界防误伤：不切碎更长 IP，也不误伤子串", () => {
    const text = "1.2.3.40 21.2.3.4 10.1.2.3 1.2.3.4.5 11.2.3.4 1.2.3.400";
    expect(redactHostEndpoints(text, [IPV4_TARGET])).toBe(text);
    // 正向对照：句末标点、路径与 @ 前缀应正常命中
    expect(redactHostEndpoints("1.2.3.4.", [IPV4_TARGET])).toBe("[HOST:hk-vps].");
    expect(redactHostEndpoints("jump to 1.2.3.4/path", [IPV4_TARGET])).toBe(
      "jump to [HOST:hk-vps]/path",
    );
  });

  it("孤立数字端口与登录用户名路径保持原样", () => {
    const text = "PID 22022 RSS 2048 /home/kougami/app";
    expect(redactHostEndpoints(text, [IPV4_TARGET])).toBe(text);
  });

  it("回环与通配地址豁免：主机与本地代理均不生成脱敏项", () => {
    const targets: HostEndpointTarget[] = [
      { name: "loop4", host: "127.0.0.1", port: 22 },
      { name: "loop-name", host: "localhost", port: 22 },
      { name: "loop6", host: "::1", port: 22 },
      { name: "wildcard", host: "0.0.0.0", port: 22 },
      { name: "loop-net", host: "127.8.9.10", port: 22 },
      {
        name: "remote-via-local-proxy",
        host: "203.0.113.9",
        port: 2222,
        proxyUrl: "socks5://127.0.0.1:1080",
      },
    ];
    const text =
      "listen 127.0.0.1:22, localhost:22, [::1]:22, 0.0.0.0:22, 127.8.9.10:22, proxy socks5://127.0.0.1:1080";
    expect(redactHostEndpoints(text, targets)).toBe(text);
  });

  it("远端代理地址（带端口与裸地址）替换为 [REDACTED_PROXY]", () => {
    const targets: HostEndpointTarget[] = [
      {
        name: "hk-vps",
        host: "203.0.113.9",
        port: 2222,
        proxyUrl: "socks5h://proxyuser:proxypass@proxy.example.net:1080",
      },
    ];
    expect(
      redactHostEndpoints("proxy=socks5h://proxyuser:proxypass@proxy.example.net:1080", targets),
    ).toBe("proxy=socks5h://proxyuser:proxypass@[REDACTED_PROXY]");
    expect(redactHostEndpoints("连接 proxy.example.net:1080 超时", targets)).toBe(
      "连接 [REDACTED_PROXY] 超时",
    );
    expect(redactHostEndpoints("via proxy.example.net", targets)).toBe("via [REDACTED_PROXY]");
  });

  it("同一字面量同时命中主机与代理时优先 [HOST:<别名>]", () => {
    const targets: HostEndpointTarget[] = [
      { name: "edge", host: "proxy.example.net", port: 1080 },
      { name: "jump", host: "203.0.113.9", port: 22, proxyUrl: "http://proxy.example.net:1080" },
    ];
    expect(redactHostEndpoints("proxy.example.net:1080 and proxy.example.net", targets)).toBe(
      "[HOST:edge] and [HOST:edge]",
    );
  });

  it("跨记录主机优先：代理使用方排在索引 0、跳板主机自身排在索引 1 时仍输出主机标签", () => {
    const targets: HostEndpointTarget[] = [
      { name: "业务机", host: "203.0.113.9", port: 22, proxyUrl: "http://proxy.example.net:1080" },
      { name: "跳板机", host: "proxy.example.net", port: 1080 },
    ];
    expect(redactHostEndpoints("proxy.example.net:1080 and proxy.example.net", targets)).toBe(
      "[HOST:跳板机] and [HOST:跳板机]",
    );
  });

  it("主机别名含原地址片段时单遍替换不产生嵌套污染", () => {
    const targets: HostEndpointTarget[] = [{ name: "hk-1.2.3.4", host: "1.2.3.4", port: 2222 }];
    expect(redactHostEndpoints("1.2.3.4:2222 / 1.2.3.4", targets)).toBe(
      "[HOST:hk-1.2.3.4] / [HOST:hk-1.2.3.4]",
    );
    // 别名中的 `$&` 等替换模板字符不得被当作模式展开
    const dollarTargets: HostEndpointTarget[] = [{ name: "edge-$&", host: "9.9.9.9", port: 22 }];
    expect(redactHostEndpoints("9.9.9.9:22", dollarTargets)).toBe("[HOST:edge-$&]");
  });

  it("已脱敏标签幂等：别名含自身地址时重复脱敏不产生嵌套污染", () => {
    const targets: HostEndpointTarget[] = [{ name: "香港 1.2.3.4", host: "1.2.3.4", port: 22 }];
    const once = redactHostEndpoints("ssh root@1.2.3.4:22 / 1.2.3.4", targets);
    expect(once).toBe("ssh root@[HOST:香港 1.2.3.4] / [HOST:香港 1.2.3.4]");
    expect(redactHostEndpoints(once, targets)).toBe(once);
    expect(redactHostEndpoints(redactHostEndpoints(once, targets), targets)).toBe(once);
  });

  it("非法代理 URL 静默忽略，空输入返回空串", () => {
    const targets: HostEndpointTarget[] = [
      { name: "x", host: "1.2.3.4", port: 22, proxyUrl: "ftp://nope.example.com:21" },
    ];
    expect(redactHostEndpoints("nope.example.com:21", targets)).toBe("nope.example.com:21");
    expect(redactHostEndpoints(null, [IPV4_TARGET])).toBe("");
    expect(redactHostEndpoints(undefined, [IPV4_TARGET])).toBe("");
    expect(redactHostEndpoints("", [IPV4_TARGET])).toBe("");
    expect(redactHostEndpoints("plain text", [])).toBe("plain text");
  });
});

describe("isLoopbackOrUnspecifiedHost 豁免判定", () => {
  it("回环、通配与空主机一律豁免", () => {
    for (const host of [
      "",
      "  ",
      "localhost",
      "LOCALHOST",
      "localhost.localdomain",
      "ip6-localhost",
      "ip6-loopback",
      "127.0.0.1",
      "[127.0.0.1]",
      "127.8.9.10",
      "0.0.0.0",
      "255.255.255.255",
      "::",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:0",
      "0:0:0:0:0:0:0:1",
    ]) {
      expect(isLoopbackOrUnspecifiedHost(host), host).toBe(true);
    }
  });

  it("真实远端地址与域名不豁免", () => {
    for (const host of ["1.2.3.4", "128.0.0.1", "vps.example.net", "2001:db8::10"]) {
      expect(isLoopbackOrUnspecifiedHost(host), host).toBe(false);
    }
  });
});

describe("HostManager.redactOutput 统一脱敏出口", () => {
  it("组合输出凭据脱敏与主机连接标识脱敏（含加密代理地址解密）", () => {
    const db = new AppDatabase(":memory:");
    try {
      const hm = new HostManager(db);
      hm.createHost({
        name: "hk-vps",
        host: "203.0.113.9",
        port: 2222,
        username: "root",
        proxy_url: "socks5h://proxyuser:proxypass@proxy.example.net:1080",
      });

      const text = [
        "ssh -p 2222 root@203.0.113.9",
        "proxy=socks5h://proxyuser:proxypass@proxy.example.net:1080",
        "DB_PASSWORD=hunter2",
      ].join("\n");

      const out = hm.redactOutput(text);
      expect(out).toContain("[HOST:hk-vps]");
      expect(out).not.toContain("203.0.113.9");
      expect(out).toContain("socks5h://proxyuser:[REDACTED]@[REDACTED_PROXY]");
      expect(out).not.toContain("proxypass");
      expect(out).not.toContain("proxy.example.net");
      expect(out).toContain("DB_PASSWORD=[REDACTED]");
      expect(out).not.toContain("hunter2");
    } finally {
      db.close();
    }
  });

  it("跨主机：A 主机输出中出现 B 主机地址时替换为 B 别名", () => {
    const db = new AppDatabase(":memory:");
    try {
      const hm = new HostManager(db);
      hm.createHost({ name: "alpha", host: "198.51.100.7", port: 22 });
      hm.createHost({ name: "beta", host: "203.0.113.50", port: 2200 });

      expect(hm.redactOutput("alpha sees 203.0.113.50:2200")).toBe("alpha sees [HOST:beta]");
      expect(hm.redactOutput("alpha sees 203.0.113.50")).toBe("alpha sees [HOST:beta]");
    } finally {
      db.close();
    }
  });

  it("ProxyServerUnreachableError 连接报错中的远端代理被脱敏", () => {
    const db = new AppDatabase(":memory:");
    try {
      const hm = new HostManager(db);
      hm.createHost({
        name: "hk-vps",
        host: "203.0.113.9",
        port: 2222,
        proxy_url: "socks5h://proxyuser:proxypass@proxy.example.net:1080",
      });

      const err = new ProxyServerUnreachableError(
        "无法连接至代理服务器: 连接 proxy.example.net:1080 超时",
      );
      expect(hm.redactOutput(err.message)).toBe(
        "无法连接至代理服务器: 连接 [REDACTED_PROXY] 超时",
      );
    } finally {
      db.close();
    }
  });

  it("redactOutput 幂等：别名含自身地址时重复调用保持单一主机标签", () => {
    const db = new AppDatabase(":memory:");
    try {
      const hm = new HostManager(db);
      hm.createHost({ name: "香港 1.2.3.4", host: "1.2.3.4", port: 22 });

      const once = hm.redactOutput("root@1.2.3.4:22 / 1.2.3.4");
      expect(once).toBe("root@[HOST:香港 1.2.3.4] / [HOST:香港 1.2.3.4]");
      expect(hm.redactOutput(once)).toBe(once);
    } finally {
      db.close();
    }
  });

  it("空输入返回空串，无登记主机时保持原样", () => {
    const db = new AppDatabase(":memory:");
    try {
      const hm = new HostManager(db);
      expect(hm.redactOutput(null)).toBe("");
      expect(hm.redactOutput(undefined)).toBe("");
      expect(hm.redactOutput("")).toBe("");
      expect(hm.redactOutput("no endpoints here")).toBe("no endpoints here");
    } finally {
      db.close();
    }
  });

  it("runOnHost 正常分支接入 redactOutput", async () => {
    const db = new AppDatabase(":memory:");
    try {
      const runner: HostTransportRunner = async () => ({
        exitCode: 0,
        stdout: [
          "eth0 inet 203.0.113.9/24",
          "proxy socks5h://proxyuser:proxypass@proxy.example.net:1080",
          "DB_PASSWORD=topsecret",
        ].join("\n"),
        stderr: "",
      });
      const hm = new HostManager(db, { customRunner: runner });
      const host = hm.createHost({
        name: "hk-vps",
        host: "203.0.113.9",
        port: 2222,
        proxy_url: "socks5h://proxyuser:proxypass@proxy.example.net:1080",
      });

      const res = await hm.runOnHost(host.id, "ip a");
      expect(res.output).toContain("[HOST:hk-vps]");
      expect(res.output).not.toContain("203.0.113.9");
      expect(res.output).toContain("[REDACTED_PROXY]");
      expect(res.output).not.toContain("proxypass");
      expect(res.output).toContain("DB_PASSWORD=[REDACTED]");
    } finally {
      db.close();
    }
  });

  it("runOnHost 异常分支返回脱敏后的连接报错", async () => {
    const db = new AppDatabase(":memory:");
    const server = net.createServer();
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const closedPort = (server.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => server.close(() => resolve()));

      const hm = new HostManager(db);
      const host = hm.createHost({
        name: "hk-vps",
        host: "203.0.113.9",
        port: 2222,
        proxy_url: `socks5://proxyuser:proxypass@127.0.0.1:${closedPort}`,
      });

      const res = await hm.runOnHost(host.id, "uname -a");
      expect(res.exitCode).toBe(255);
      expect(res.output).toContain("无法连接至代理服务器");
      expect(res.output).not.toContain("proxypass");
    } finally {
      try {
        server.close();
      } catch {
        // ignore
      }
      db.close();
    }
  });
});

describe("redactHostOutput 既有输出凭据脱敏规则保持不变", () => {
  it("仅脱敏凭据，不脱敏主机地址与用户名", () => {
    expect(redactHostOutput("ssh root@203.0.113.9:2222")).toBe("ssh root@203.0.113.9:2222");
    expect(redactHostOutput("PASSWORD=x")).toBe("PASSWORD=[REDACTED]");
  });

  it("任意长度的 URI scheme 内嵌密码都被脱敏", () => {
    // scheme 末尾超过 30 个非字母字符：收紧 scheme 长度会漏掉这类凭据。
    const scheme = `abc${"1".repeat(40)}`;
    expect(redactHostOutput(`${scheme}://user:password@example.com/path`)).toBe(
      `${scheme}://user:[REDACTED]@example.com/path`,
    );
    const longScheme = "x".repeat(40);
    expect(redactHostOutput(`${longScheme}://user:password@example.com/path`)).toBe(
      `${longScheme}://user:[REDACTED]@example.com/path`,
    );
  });
});

// ---------------------------------------------------------------------------
// 基于 fauxProvider + MemoriaAgentRuntime 的端到端模型上下文验证
// ---------------------------------------------------------------------------

/** 逐条渲染发往上游模型的上下文消息（system 段落合并 content 与 sections）。 */
function messageText(message: any): string {
  if (message?.role === "system") {
    const sections = message.sections
      ? Object.values(message.sections).filter(Boolean).join("\n\n")
      : "";
    const content = typeof message.content === "string" ? message.content : "";
    return [content, sections as string].filter(Boolean).join("\n\n");
  }
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block: any) => {
        if (typeof block?.text === "string") return block.text;
        if (typeof block?.thinking === "string") return block.thinking;
        return JSON.stringify(block);
      })
      .join("\n");
  }
  return "";
}

function transcriptText(context: any): string {
  return (context?.messages ?? []).map((m: any) => `${m.role}:\n${messageText(m)}`).join("\n\n");
}

interface EndpointScenario {
  runtime: MemoriaAgentRuntime;
  app: ReturnType<typeof createApp>;
  faux: FauxProviderHandle;
  executed: string[];
}

async function createEndpointScenario(): Promise<EndpointScenario> {
  const db = new AppDatabase(":memory:");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-reasoner", name: "Faux Reasoner", reasoning: true }],
  });
  const executed: string[] = [];
  const runtime = await MemoriaAgentRuntime.create({
    db,
    customProviders: [faux.provider],
    hostRunner: async (_host, cmd) => {
      executed.push(cmd);
      return { exitCode: 0, stdout: `OK: ${cmd}`, stderr: "" };
    },
  });
  db.setSetting("default_provider", "faux");
  db.setSetting("llm_model", "faux-reasoner");
  return { runtime, app: createApp(runtime), faux, executed };
}

async function submitEndpointPrompt(
  scenario: EndpointScenario,
  hostIds: string[],
  content: string,
): Promise<{ id: string; durableId: number }> {
  const res = await scenario.app.request("/api/conversations/new/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content,
      modelProvider: "faux",
      modelId: "faux-reasoner",
      scope: {
        kbIds: [],
        hostIds,
        webSearch: false,
        subagentEnabled: true,
      },
    }),
  });
  const body = (await res.json()) as any;
  return body.conversation as { id: string; durableId: number };
}

async function waitEndpointIdle(scenario: EndpointScenario, durableId: number): Promise<void> {
  const conv = await scenario.runtime.harness.conversation(durableId as any, BACKGROUND_CONTEXT);
  await conv!.waitForIdle(BACKGROUND_CONTEXT);
}

describe("controlled_hosts 系统提示词剥离连接三元组", () => {
  let scenario: EndpointScenario;

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("只激活 Windows 主机时按系统给出诊断建议，排除 Unix 专用示例和原始版本回显", async () => {
    scenario = await createEndpointScenario();
    const hm = scenario.runtime.hostManager;
    const host = hm.createHost({ name: "office", host: "203.0.113.77" });
    hm.updateHost(host.id, { os_info: "Microsoft Windows [版本 10.0.22631]\r\nprivate-banner" });
    let prompt = "";
    scenario.faux.setResponses([
      ((context: any) => {
        prompt = transcriptText(context);
        return fauxAssistantMessage([fauxText("已了解主机系统")]);
      }) as FauxResponseStep,
    ]);
    const conv = await submitEndpointPrompt(scenario, [host.id], "查看办公主机");
    await waitEndpointIdle(scenario, conv.durableId);
    expect(prompt).toMatch(/office.*Windows/);
    expect(prompt).toContain("PowerShell");
    expect(prompt).toContain("ping -n 4");
    expect(prompt).not.toMatch(/top -b|ping -c|private-banner|203\.0\.113\.77/);
  });

  it("发往模型的系统提示词仅含主机 id / 别名 / 有效画像，绝不含 username、host 与 port", async () => {
    scenario = await createEndpointScenario();
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      port: 22222,
      username: "deploy_user_xyz",
      security_profile: "guarded",
    });

    const prompts: string[] = [];
    scenario.faux.setResponses([
      ((context: any) => {
        prompts.push(transcriptText(context));
        return fauxAssistantMessage([fauxText("已了解主机清单")]);
      }) as FauxResponseStep,
    ]);

    const conv = await submitEndpointPrompt(
      scenario,
      [host.id],
      "帮我看看这台主机的情况",
    );
    await waitEndpointIdle(scenario, conv.durableId);

    expect(prompts).toHaveLength(1);
    const prompt = prompts[0];
    expect(prompt).toContain("<controlled_hosts>");
    expect(prompt).toContain(`- [${host.id}] hk-edge-01 (securityProfile=guarded)`);
    // 连接三元组（用户名 / 真实地址 / 非标端口）一律不得进入上游上下文。
    expect(prompt).not.toContain("deploy_user_xyz");
    expect(prompt).not.toContain("deploy_user_xyz@");
    expect(prompt).not.toContain("203.0.113.77");
    expect(prompt).not.toContain("22222");
  });
});

describe("host_exec / host_read_log 端到端连接标识脱敏", () => {
  let scenario: EndpointScenario;

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("内置智能体用 Windows 的只读查询检查进程", async () => {
    scenario = await createEndpointScenario();
    const hm = scenario.runtime.hostManager;
    const host = hm.createHost({ name: "office", host: "203.0.113.77", security_profile: "observe_only" });
    hm.updateHost(host.id, { os_info: "Microsoft Windows NT 10.0.20348.0" });
    const command = "Get-Process -Name sshd";
    scenario.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_exec", { host_id: host.id, command }, { id: "winps" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已检查进程")]),
    ]);
    const conv = await submitEndpointPrompt(scenario, [host.id], "检查 sshd 进程");
    await waitEndpointIdle(scenario, conv.durableId);
    expect(scenario.executed).toEqual([command]);
  });

  it("内置智能体在 Windows 上读取相对路径日志，模型得到脱敏内容和可读的操作记录", async () => {
    scenario = await createEndpointScenario();
    const hm = scenario.runtime.hostManager;
    const host = hm.createHost({ name: "office", host: "203.0.113.77", security_profile: "observe_only" });
    hm.updateHost(host.id, { os_info: "Microsoft Windows NT 10.0.20348.0" });
    hm.setCustomRunner(async (_, command) => {
      if (/^powershell/i.test(command)) {
        return { exitCode: 0, stdout: "连接 203.0.113.77 失败\r\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "不是内部或外部命令" };
    });
    const path = "运行日志\\app.log";
    let transcript = "";
    scenario.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("host_read_log", { host_id: host.id, path, lines: 5 }, { id: "winlog" })],
        { stopReason: "toolUse" },
      ),
      ((context: any) => {
        transcript = transcriptText(context);
        return fauxAssistantMessage([fauxText("已检查日志")]);
      }) as FauxResponseStep,
    ]);
    const conv = await submitEndpointPrompt(scenario, [host.id], "帮我读一下日志");
    await waitEndpointIdle(scenario, conv.durableId);
    expect(transcript).toContain("连接 [HOST:office] 失败");
    expect(transcript).not.toContain("203.0.113.77");
    expect(scenario.runtime.db.listHostAuditLogs({ hostId: host.id }).items[0]).toMatchObject({
      command: "Get-Content -LiteralPath '运行日志\\app.log' -Tail 5",
      verdict: "auto_allowed",
    });
  });

  it("工具输出中的已登记主机、跨主机地址与代理地址在模型上下文与审计预览中均被掩码", async () => {
    scenario = await createEndpointScenario();
    const primary = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      port: 22222,
      username: "deploy_user_xyz",
      security_profile: "autonomous",
      proxy_url: "socks5h://proxyuser:proxypass@proxy.example.net:1080",
    });
    const backup = scenario.runtime.hostManager.createHost({
      name: "hk-backup",
      host: "198.51.100.88",
      port: 2200,
      username: "backupops",
      security_profile: "guarded",
    });

    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretkeymaterial\n-----END RSA PRIVATE KEY-----";
    scenario.runtime.hostManager.setCustomRunner(async (_host, cmd) => {
      scenario.executed.push(cmd);
      if (cmd.includes("tail -n")) {
        return {
          exitCode: 0,
          stdout: [
            "2026/12/02 connect() failed to 203.0.113.77:22222",
            "upstream proxy.example.net:1080 refused",
            "client 198.51.100.88 closed the connection",
          ].join("\n"),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: [
          "eth0 inet 203.0.113.77/24",
          "sshd listening 203.0.113.77:22222",
          "backup peer 198.51.100.88:2200",
          "proxy socks5h://proxyuser:proxypass@proxy.example.net:1080",
          "DB_PASSWORD=hunter2super",
          pem,
          "cwd /home/deploy_user_xyz/app",
          "local 127.0.0.1:8080 ok",
        ].join("\n"),
        stderr: "",
      };
    });

    const prompts: string[] = [];
    scenario.faux.setResponses([
      ((context: any) => {
        prompts.push(transcriptText(context));
        return fauxAssistantMessage(
          [
            fauxToolCall(
              "host_exec",
              { host_id: primary.id, command: "systemctl status nginx" },
              { id: "redact_exec" },
            ),
          ],
          { stopReason: "toolUse" },
        );
      }) as FauxResponseStep,
      ((context: any) => {
        prompts.push(transcriptText(context));
        return fauxAssistantMessage(
          [
            fauxToolCall(
              "host_read_log",
              { host_id: primary.id, path: "/var/log/nginx/error.log" },
              { id: "redact_log" },
            ),
          ],
          { stopReason: "toolUse" },
        );
      }) as FauxResponseStep,
      ((context: any) => {
        prompts.push(transcriptText(context));
        return fauxAssistantMessage([fauxText("排障完成")]);
      }) as FauxResponseStep,
    ]);

    const conv = await submitEndpointPrompt(
      scenario,
      [primary.id, backup.id],
      "检查 nginx 与网络状态",
    );
    await waitEndpointIdle(scenario, conv.durableId);

    expect(prompts).toHaveLength(3);
    // 第二轮（host_exec 结果）与第三轮（host_read_log 结果）的 tool 消息上下文。
    const execToolContext = prompts[1];

    for (const context of [prompts[1], prompts[2]]) {
      expect(context).toContain("[HOST:hk-edge-01]");
      expect(context).toContain("[REDACTED_PROXY]");
      expect(context).toContain("DB_PASSWORD=[REDACTED]");
      expect(context).toContain("[REDACTED PRIVATE KEY]");
      // 回环地址与登录用户名路径属于排障常态，必须完好保留。
      expect(context).toContain("/home/deploy_user_xyz/app");
      expect(context).toContain("127.0.0.1:8080");
      // 已登记主机、跨主机地址与代理节点均不得以明文进入上游上下文。
      expect(context).not.toContain("203.0.113.77");
      expect(context).not.toContain("198.51.100.88");
      expect(context).not.toContain("proxy.example.net");
      expect(context).not.toContain("proxypass");
      expect(context).not.toContain("hunter2super");
      expect(context).not.toContain("MIIEsecretkeymaterial");
    }
    // 第三轮上下文包含跨主机与代理报错的掩码结果。
    expect(execToolContext).toContain("[HOST:hk-backup]");
    expect(prompts[2]).toContain("[HOST:hk-backup]");

    // 落库审计预览与模型上下文一致脱敏。
    const execAudit = scenario.runtime.db
      .listHostAuditLogs({ hostId: primary.id })
      .items.find((a) => a.tool_name === "host_exec")!;
    const logAudit = scenario.runtime.db
      .listHostAuditLogs({ hostId: primary.id })
      .items.find((a) => a.tool_name === "host_read_log")!;
    expect(execAudit).toBeTruthy();
    expect(logAudit).toBeTruthy();

    for (const preview of [execAudit.output_preview ?? "", logAudit.output_preview ?? ""]) {
      expect(preview).toContain("[HOST:hk-edge-01]");
      expect(preview).not.toContain("203.0.113.77");
      expect(preview).not.toContain("198.51.100.88");
      expect(preview).not.toContain("proxy.example.net");
      expect(preview).not.toContain("hunter2super");
      expect(preview).not.toContain("MIIEsecretkeymaterial");
    }
    expect(logAudit.output_preview ?? "").toContain("[REDACTED_PROXY]");
  });

  it("runGuardedHostOperation 外层 catch 的连接报错同样脱敏后才进入模型上下文与审计预览", async () => {
    scenario = await createEndpointScenario();
    const host = scenario.runtime.hostManager.createHost({
      name: "hk-edge-01",
      host: "203.0.113.77",
      port: 22222,
      username: "deploy_user_xyz",
      security_profile: "autonomous",
      proxy_url: "socks5h://proxyuser:proxypass@proxy.example.net:1080",
    });

    // 运行器直接抛出代理连接异常（不经 runOnHost 的 catch，直达 HostExtension 外层 catch）。
    scenario.runtime.hostManager.setCustomRunner(async () => {
      throw new ProxyServerUnreachableError(
        "无法连接至代理服务器: 连接 proxy.example.net:1080 超时",
      );
    });

    const prompts: string[] = [];
    scenario.faux.setResponses([
      ((context: any) => {
        prompts.push(transcriptText(context));
        return fauxAssistantMessage(
          [
            fauxToolCall(
              "host_exec",
              { host_id: host.id, command: "systemctl status nginx" },
              { id: "redact_throw" },
            ),
          ],
          { stopReason: "toolUse" },
        );
      }) as FauxResponseStep,
      ((context: any) => {
        prompts.push(transcriptText(context));
        return fauxAssistantMessage([fauxText("已记录连接异常")]);
      }) as FauxResponseStep,
    ]);

    const conv = await submitEndpointPrompt(
      scenario,
      [host.id],
      "检查代理链路",
    );
    await waitEndpointIdle(scenario, conv.durableId);

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("主机命令执行异常");
    expect(prompts[1]).toContain("[REDACTED_PROXY]");
    expect(prompts[1]).not.toContain("proxy.example.net");
    expect(prompts[1]).not.toContain("proxypass");

    const audit = scenario.runtime.db
      .listHostAuditLogs({ hostId: host.id })
      .items.find((a) => a.tool_name === "host_exec")!;
    expect(audit).toBeTruthy();
    expect(audit.verdict).toBe("auto_allowed");
    const preview = audit.output_preview ?? "";
    expect(preview).toContain("无法连接至代理服务器");
    expect(preview).toContain("[REDACTED_PROXY]");
    expect(preview).not.toContain("proxy.example.net");
  });

  it("别名含自身地址时，模型上下文与审计预览均保持单一主机标签而不二次嵌套", async () => {
    scenario = await createEndpointScenario();
    const host = scenario.runtime.hostManager.createHost({
      name: "香港 1.2.3.4",
      host: "1.2.3.4",
      port: 22,
      username: "deploy_user_xyz",
      security_profile: "autonomous",
    });

    scenario.runtime.hostManager.setCustomRunner(async () => ({
      exitCode: 0,
      stdout: ["connect() failed to 1.2.3.4:22", "ssh -p 22 root@1.2.3.4"].join("\n"),
      stderr: "",
    }));

    const prompts: string[] = [];
    scenario.faux.setResponses([
      ((context: any) => {
        prompts.push(transcriptText(context));
        return fauxAssistantMessage(
          [
            fauxToolCall(
              "host_exec",
              { host_id: host.id, command: "ss -tnp" },
              { id: "redact_idempotent" },
            ),
          ],
          { stopReason: "toolUse" },
        );
      }) as FauxResponseStep,
      ((context: any) => {
        prompts.push(transcriptText(context));
        return fauxAssistantMessage([fauxText("排障完成")]);
      }) as FauxResponseStep,
    ]);

    const conv = await submitEndpointPrompt(
      scenario,
      [host.id],
      "看看连接状态",
    );
    await waitEndpointIdle(scenario, conv.durableId);

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("[HOST:香港 1.2.3.4]");
    expect(prompts[1]).not.toContain("[HOST:香港 [HOST:");
    expect(prompts[1]).not.toContain("1.2.3.4:22");
    expect(prompts[1]).not.toContain("root@1.2.3.4");

    const audit = scenario.runtime.db
      .listHostAuditLogs({ hostId: host.id })
      .items.find((a) => a.tool_name === "host_exec")!;
    expect(audit).toBeTruthy();
    const preview = audit.output_preview ?? "";
    expect(preview).toContain("[HOST:香港 1.2.3.4]");
    expect(preview).not.toContain("[HOST:香港 [HOST:");
    expect(preview).not.toContain("1.2.3.4:22");
  });
});



