import { generateKeyPairSync } from "node:crypto";
import net from "node:net";
import ssh2 from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { AppDatabase } from "../src/db/database.ts";
import { HostManager, executeSshCommand } from "../src/host/executor.ts";
import type { HostTransportRunner } from "../src/host/executor.ts";

// 中文 Windows 控制台（CP936）输出的原始字节，用于验证远端输出解码。
// `'uname' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n`
const GBK_CMD_NOT_FOUND = Buffer.from(
  "27756e616d652720b2bbcac7c4dab2bfbbf2cde2b2bfc3fcc1eea3acd2b2b2bbcac7bfc9d4cbd0d0b5c4b3ccd0f20d0abbf2c5fab4a6c0edcec4bcfea1a30d0a",
  "hex",
);
// `Microsoft Windows [版本 10.0.19045.3803]\r\n`
const GBK_WINDOWS_VER = Buffer.from(
  "4d6963726f736f66742057696e646f7773205bb0e6b1be2031302e302e31393034352e333830335d0d0a",
  "hex",
);

const servers: ssh2.Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    try {
      server.close();
    } catch {
      // ignore
    }
  }
});

/** 起一个只认口令 `pw` 的本地 SSH 服务，exec 请求交给 onExec 决定如何回写。 */
function startMockSshServer(onExec: (command: string, stream: any) => void): Promise<number> {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client
      .on("authentication", (ctx) => {
        if (ctx.method === "password" && ctx.password === "pw") ctx.accept();
        else ctx.reject(["password"]);
      })
      .on("ready", () => {
        client.on("session", (accept) => {
          const session = accept();
          session.on("exec", (acceptExec, _rejectExec, info) => {
            const stream = acceptExec();
            stream.on("error", () => {
              /* 客户端主动关闭时忽略 */
            });
            onExec(info.command, stream);
          });
        });
      });
  });
  servers.push(server);
  return new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
}

/** 模拟中文 Windows OpenSSH：cmd.exe 没有 uname，`cmd /c ver` 输出 GBK 版本信息。 */
function windowsExec(stream: any, command: string) {
  if (command.trim().startsWith("uname")) {
    stream.stderr.write(GBK_CMD_NOT_FOUND);
    stream.exit(1);
  } else if (command.includes("ver")) {
    stream.write(GBK_WINDOWS_VER);
    stream.exit(0);
  } else {
    stream.stderr.write(Buffer.from(`${command}: command not found\r\n`, "utf8"));
    stream.exit(1);
  }
  stream.end();
}

describe("远端输出解码", () => {
  it("Windows 中文控制台（GBK）的 stderr 按可读中文返回", async () => {
    const port = await startMockSshServer((command, stream) => windowsExec(stream, command));

    const res = await executeSshCommand(
      { host: "127.0.0.1", port, username: "kougami", auth_type: "password", credential: "pw" },
      "uname -sr",
      8000,
    );

    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("不是内部或外部命令");
    expect(res.stderr).not.toContain("\ufffd");
  });

  it("多字节字符被网络分包切断时仍完整解码", async () => {
    const port = await startMockSshServer((_command, stream) => {
      const payload = Buffer.from("你好，世界\n", "utf8");
      // 前 3 字节是「你」的完整 UTF-8，第 4 字节是「好」的首字节。
      stream.write(payload.subarray(0, 4));
      setTimeout(() => {
        stream.write(payload.subarray(4));
        stream.exit(0);
        stream.end();
      }, 30);
    });

    const res = await executeSshCommand(
      { host: "127.0.0.1", port, username: "kougami", auth_type: "password", credential: "pw" },
      "echo hi",
      8000,
    );

    expect(res.stdout).toBe("你好，世界\n");
  });
});

describe("连接测试", () => {
  it("Windows 主机没有 uname 时回退到 cmd /c ver 并回报系统版本", async () => {
    const port = await startMockSshServer((command, stream) => windowsExec(stream, command));
    const db = new AppDatabase(":memory:");
    try {
      const hm = new HostManager(db);
      const host = hm.createHost({
        name: "TY",
        host: "127.0.0.1",
        port,
        username: "kougami",
        auth_type: "password",
        credential: "pw",
      });

      const res = await hm.testConnection(host.id);

      expect(res.ok).toBe(true);
      expect(res.status).toBe("active");
      expect(res.os_info).toBe("Microsoft Windows [版本 10.0.19045.3803]");
      expect(hm.listPublicHosts()[0].status).toBe("active");
      expect(hm.listPublicHosts()[0].os_info).toBe("Microsoft Windows [版本 10.0.19045.3803]");
    } finally {
      db.close();
    }
  });

  it("探测命令全部失败时，失败信息是可读中文而不是乱码", async () => {
    const port = await startMockSshServer((_command, stream) => {
      stream.stderr.write(GBK_CMD_NOT_FOUND);
      stream.exit(1);
      stream.end();
    });
    const db = new AppDatabase(":memory:");
    try {
      const hm = new HostManager(db);
      const host = hm.createHost({
        name: "Old Box",
        host: "127.0.0.1",
        port,
        username: "kougami",
        auth_type: "password",
        credential: "pw",
      });

      const res = await hm.testConnection(host.id);

      expect(res.ok).toBe(false);
      expect(res.status).toBe("error");
      expect(res.message).toContain("不是内部或外部命令");
      expect(res.message).not.toContain("\ufffd");
      expect(hm.listPublicHosts()[0].status).toBe("error");
    } finally {
      db.close();
    }
  });
});
