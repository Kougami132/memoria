import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import net from "node:net";
import { tmpdir } from "node:os";
import ssh2 from "ssh2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
function startMockSshServer(
  onExec: (command: string, stream: any) => void,
  maxLogins = Infinity,
): Promise<number> {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client
      .on("authentication", (ctx) => {
        if (ctx.method === "password" && ctx.password === "pw" && maxLogins > 0) {
          maxLogins--;
          ctx.accept();
        } else ctx.reject(["password"]);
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
  let db: AppDatabase;
  beforeEach(() => {
    db = new AppDatabase(":memory:");
  });
  afterEach(() => db.close());

  it("受限的 Linux SSH 服务拒绝执行 Windows 命令时仍能识别系统", async () => {
    const runner: HostTransportRunner = async (_, command) => {
      if (command !== "uname -sr") throw new Error("Unable to exec");
      return { exitCode: 0, stdout: "Linux 6.1.0\n", stderr: "" };
    };
    const hm = new HostManager(db, { customRunner: runner });
    const host = hm.createHost({ name: "Linux", host: "linux.example" });
    expect(await hm.testConnection(host.id)).toMatchObject({ ok: true, os_info: "Linux 6.1.0" });
  });

  it("首次测试 macOS 使用一次 SSH 登录即可得到 Darwin 版本", async () => {
    const port = await startMockSshServer((command, stream) => {
      if (command === "uname -sr") {
        stream.write("Darwin 24.3.0\n");
        stream.exit(0);
      } else {
        stream.stderr.write("zsh: command not found: cmd\n");
        stream.exit(127);
      }
      stream.end();
    }, 1);
    const hm = new HostManager(db);
    const host = hm.createHost({ name: "Mac", host: "127.0.0.1", port, credential: "pw" });
    expect(await hm.testConnection(host.id)).toMatchObject({ ok: true, os_info: "Darwin 24.3.0" });
  });

  it("Windows 返回带 BOM 的 UTF-16LE 版本时列表显示可读中文", async () => {
    const port = await startMockSshServer((_command, stream) => {
      stream.write(Buffer.from("\ufeffMicrosoft Windows [版本 10.0.22631]\r\n", "utf16le"));
      stream.exit(0);
      stream.end();
    });
    const hm = new HostManager(db);
    const host = hm.createHost({ name: "Win", host: "127.0.0.1", port, credential: "pw" });
    await hm.testConnection(host.id);
    expect(hm.listPublicHosts()[0].os_info).toBe("Microsoft Windows [版本 10.0.22631]");
  });

  it("Windows SSH 未提供退出码时也能识别版本，不能把空输出误存为 Linux", async () => {
    const port = await startMockSshServer((command, stream) => {
      if (command === "cmd /c ver") stream.write(GBK_WINDOWS_VER);
      else stream.stderr.write(GBK_CMD_NOT_FOUND);
      stream.end();
    });
    const hm = new HostManager(db);
    const host = hm.createHost({ name: "Win", host: "127.0.0.1", port, credential: "pw" });
    expect(await hm.testConnection(host.id)).toMatchObject({
      ok: true,
      os_info: "Microsoft Windows [版本 10.0.19045.3803]",
    });
  });

  it("首次测试 Windows 主机时，即使 SSH 拒绝不支持的命令也能取得系统版本", async () => {
    const hm = new HostManager(db, {
      customRunner: async (_host, command) => {
        if (command !== "cmd /c ver") throw new Error(`'${command}' 不是内部或外部命令`);
        return { exitCode: 0, stdout: "\r\nMicrosoft Windows [Version 10.0.26100.1]\r\n", stderr: "" };
      },
    });
    const host = hm.createHost({ name: "Win", host: "win.example" });
    expect(await hm.testConnection(host.id)).toMatchObject({
      ok: true,
      status: "active",
      os_info: "Microsoft Windows [Version 10.0.26100.1]",
    });
  });

  it.runIf(process.platform === "win32")("真实 cmd 登录时先打印欢迎语也只保存 Windows 版本行", async () => {
    const port = await startMockSshServer((command, stream) => {
      if (command === "cmd /c ver") {
        const result = spawnSync("cmd.exe", ["/d", "/c", "ver"], { cwd: tmpdir() });
        stream.write("Welcome to the server!\r\n");
        stream.write(result.stdout);
        stream.exit(result.status ?? 1);
        stream.end();
      } else {
        windowsExec(stream, command);
      }
    });
    const hm = new HostManager(db);
    const host = hm.createHost({ name: "office", host: "127.0.0.1", port, credential: "pw" });
    const result = await hm.testConnection(host.id);
    expect(result.os_info).toMatch(/^Microsoft Windows [^\r\n]*\d+\.\d+[^\r\n]*$/);
  });

  it("受限的 Windows 将 uname 报错写到标准输出且返回零时不能把错误当成系统版本", async () => {
    const hm = new HostManager(db, {
      customRunner: async (_, command) => {
        if (command === "cmd /c ver") return { exitCode: 1, stdout: "", stderr: "拒绝访问。" };
        if (command === "uname -sr") {
          return { exitCode: 0, stdout: "'uname' 不是内部或外部命令，也不是可运行的程序或批处理文件。", stderr: "" };
        }
        return { exitCode: 0, stdout: "Microsoft Windows NT 10.0.20348.0", stderr: "" };
      },
    });
    const host = hm.createHost({ name: "office", host: "win.example" });
    await hm.testConnection(host.id);
    expect(hm.listPublicHosts()[0].os_info).toBe("Microsoft Windows NT 10.0.20348.0");
  });

  it("Windows 禁用 cmd 时仍能通过 PowerShell 获得系统版本", async () => {
    const hm = new HostManager(db, {
      customRunner: async (_host, command) => {
        if (/^powershell/i.test(command)) {
          return { exitCode: 0, stdout: "Microsoft Windows NT 10.0.20348.0\r\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "CommandNotFoundException: 无法识别命令" };
      },
    });
    const host = hm.createHost({ name: "Server", host: "win.example" });
    expect(await hm.testConnection(host.id)).toMatchObject({
      ok: true,
      os_info: "Microsoft Windows NT 10.0.20348.0",
    });
  });

  it("中文 Windows 主机用 cmd /c ver 回报版本并更新列表", async () => {
    const port = await startMockSshServer((command, stream) => windowsExec(stream, command));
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
  });

  it("旧数据误存 Linux 时显示真正的 Windows 探测错误，不再回报 uname 缺失", async () => {
    const hm = new HostManager(db, {
      customRunner: async (_, command) => ({
        exitCode: 1,
        stdout: "",
        stderr: command.startsWith("uname") ? "'uname' 不是内部或外部命令" : "管理员已禁用命令提示符",
      }),
    });
    const host = hm.createHost({ name: "office", host: "win.example" });
    hm.updateHost(host.id, { os_info: "Linux" });
    const result = await hm.testConnection(host.id);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("管理员已禁用命令提示符");
    expect(result.message).not.toContain("uname");
  });

  it("更换主机地址后清除旧系统和连接状态，避免把 Windows 当成原来的 Unix 主机", () => {
    const hm = new HostManager(db);
    const host = hm.createHost({ name: "Server", host: "old.example" });
    hm.updateHost(host.id, { status: "active", os_info: "Darwin 24.3.0" });
    hm.updateHost(host.id, { host: "win.example" });
    expect(hm.listPublicHosts()[0]).toMatchObject({ status: "inactive", os_info: "" });
  });

  it("探测命令全部失败时，失败信息是可读中文而不是乱码", async () => {
    const port = await startMockSshServer((_command, stream) => {
      stream.stderr.write(GBK_CMD_NOT_FOUND);
      stream.exit(1);
      stream.end();
    });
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
  });
});
