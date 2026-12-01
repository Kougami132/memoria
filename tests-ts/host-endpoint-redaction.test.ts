import net from "node:net";
import { describe, expect, it } from "vitest";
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

  it("主机别名含原地址片段时单遍替换不产生嵌套污染", () => {
    const targets: HostEndpointTarget[] = [{ name: "hk-1.2.3.4", host: "1.2.3.4", port: 2222 }];
    expect(redactHostEndpoints("1.2.3.4:2222 / 1.2.3.4", targets)).toBe(
      "[HOST:hk-1.2.3.4] / [HOST:hk-1.2.3.4]",
    );
    // 别名中的 `$&` 等替换模板字符不得被当作模式展开
    const dollarTargets: HostEndpointTarget[] = [{ name: "edge-$&", host: "9.9.9.9", port: 22 }];
    expect(redactHostEndpoints("9.9.9.9:22", dollarTargets)).toBe("[HOST:edge-$&]");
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
  it("组合 L1 凭据脱敏与连接标识脱敏（含加密代理地址解密）", () => {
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

describe("redactHostOutput 既有 L1 规则保持不变", () => {
  it("仅脱敏凭据，不脱敏主机地址与用户名", () => {
    expect(redactHostOutput("ssh root@203.0.113.9:2222")).toBe("ssh root@203.0.113.9:2222");
    expect(redactHostOutput("PASSWORD=x")).toBe("PASSWORD=[REDACTED]");
  });
});
