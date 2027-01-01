import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoriaAgentRuntime } from "../src/agent/runtime.ts";
import { AppDatabase } from "../src/db/database.ts";
import type { HostTransportRunner } from "../src/host/executor.ts";
import { MAX_OUTPUT_CHARS } from "../src/host/guard.ts";
import { HOST_TARGET_UNAVAILABLE_TEXT } from "../src/mcp/host-channel.ts";
import { createApp } from "../src/server/app.ts";

interface McpScenario {
  db: AppDatabase;
  runtime: MemoriaAgentRuntime;
  app: ReturnType<typeof createApp>;
  executed: string[];
  /** 替换底层 SSH 传输桩行为（默认为成功回显命令）。 */
  setRunner: (runner: HostTransportRunner) => void;
}

const defaultRunner: HostTransportRunner = async (_host, cmd) => {
  return { exitCode: 0, stdout: `OK: ${cmd}`, stderr: "" };
};

async function createMcpScenario(): Promise<McpScenario> {
  const db = new AppDatabase(":memory:");
  const executed: string[] = [];
  let runner: HostTransportRunner = async (host, cmd) => {
    executed.push(cmd);
    return defaultRunner(host, cmd);
  };
  const runtime = await MemoriaAgentRuntime.create({
    db,
    hostRunner: (host, cmd) => runner(host, cmd),
  });
  return {
    db,
    runtime,
    app: createApp(runtime),
    executed,
    setRunner: (next) => {
      runner = (host, cmd) => {
        executed.push(cmd);
        return next(host, cmd);
      };
    },
  };
}

async function createHost(
  scenario: McpScenario,
  input: Parameters<MemoriaAgentRuntime["hostManager"]["createHost"]>[0],
) {
  return scenario.runtime.hostManager.createHost(input);
}

async function createCredential(
  scenario: McpScenario,
  body: Record<string, unknown>,
): Promise<{ status: number; json: any }> {
  const res = await scenario.app.request("/api/mcp/credentials", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: res.status === 204 ? null : await res.json() };
}

async function listCredentials(scenario: McpScenario): Promise<any[]> {
  const res = await scenario.app.request("/api/mcp/credentials");
  expect(res.status).toBe(200);
  return (await res.json()) as any[];
}

async function mcpRequest(
  scenario: McpScenario,
  token: string | null,
  body?: unknown,
  init?: { method?: string; headers?: Record<string, string> },
): Promise<{ status: number; text: string; json: any }> {
  const headers: Record<string, string> = {
    ...(token !== null ? { Authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(init?.headers ?? {}),
  };
  const res = await scenario.app.request("/mcp", {
    method: init?.method ?? "POST",
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

async function callTool(
  scenario: McpScenario,
  token: string,
  name: string,
  args: Record<string, unknown>,
  id: string | number = "call_1",
): Promise<{ text: string; isError: boolean; result: any }> {
  const res = await mcpRequest(scenario, token, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  expect(res.json.error).toBeUndefined();
  const result = res.json.result ?? {};
  return {
    text: String(result.content?.[0]?.text ?? ""),
    isError: Boolean(result.isError),
    result,
  };
}

describe("工单02：外部接入凭证生命周期与单向存储安全", () => {
  let scenario: McpScenario;

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("系统零凭证时 /mcp 默认全封闭，凭证列表为空", async () => {
    scenario = await createMcpScenario();
    expect(await listCredentials(scenario)).toEqual([]);

    const res = await mcpRequest(scenario, "mem_mcp_anytoken", {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    expect(res.status).toBe(401);
  });

  it("创建校验：名称非空；subset 必须绑定真实存在的受控主机；all 无需主机", async () => {
    scenario = await createMcpScenario();
    const host = await createHost(scenario, {
      name: "hk-edge-01",
      host: "203.0.113.77",
      port: 22222,
      username: "deploy_user_xyz",
      security_profile: "guarded",
    });

    // 名称为空
    expect((await createCredential(scenario, { name: "  ", host_ids: [host.id] })).status).toBe(400);
    // subset（默认）空主机列表
    expect((await createCredential(scenario, { name: "empty-subset", host_ids: [] })).status).toBe(400);
    expect((await createCredential(scenario, { name: "missing-subset" })).status).toBe(400);
    // subset 仅含不存在的受控主机 ID
    expect(
      (await createCredential(scenario, { name: "ghost", host_ids: ["host_not_exist"] })).status,
    ).toBe(400);

    // 合法 subset（缺省模式）
    const subset = await createCredential(scenario, {
      name: "codex-laptop",
      host_ids: [host.id],
    });
    expect(subset.status).toBe(201);
    expect(subset.json.scope_mode).toBe("subset");
    expect(subset.json.host_ids).toEqual([host.id]);
    expect(subset.json.token.startsWith("mem_mcp_")).toBe(true);

    // 合法 all 模式：即使传入主机 ID 也以动态全量模式存储
    const all = await createCredential(scenario, {
      name: "claude-all",
      scope_mode: "all",
    });
    expect(all.status).toBe(201);
    expect(all.json.scope_mode).toBe("all");
    expect(all.json.host_ids).toEqual([]);

    // 列表倒序返回且绝不返回明文令牌
    const listed = await listCredentials(scenario);
    expect(listed.map((c) => c.name)).toEqual(["claude-all", "codex-laptop"]);
    for (const item of listed) {
      expect(item).not.toHaveProperty("token");
      expect(item).not.toHaveProperty("token_hash");
      expect(item.token_mask).toContain("****");
    }
  });

  it("创建响应仅一次返回明文令牌；数据库仅落盘 SHA-256 哈希与掩码，绝无明文", async () => {
    scenario = await createMcpScenario();
    const host = await createHost(scenario, {
      name: "hk-edge-01",
      host: "203.0.113.77",
      username: "deploy_user_xyz",
      security_profile: "guarded",
    });

    const created = await createCredential(scenario, { name: "codex", host_ids: [host.id] });
    expect(created.status).toBe(201);
    const token: string = created.json.token;
    expect(token).toMatch(/^mem_mcp_[A-Za-z0-9_-]{16,}$/);
    expect(created.json.token_mask).toMatch(/^mem_mcp_.{4}\*{4}.{4}$/);
    expect(created.json.token_mask).not.toBe(token);
    expect(created.json.last_used_at).toBeNull();

    const rows = scenario.db.raw.prepare("SELECT * FROM mcp_credentials").all() as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(1);
    const rowText = JSON.stringify(rows[0]);
    expect(rowText).not.toContain(token);
    const rawTokenBody = token.slice("mem_mcp_".length);
    expect(rowText).not.toContain(rawTokenBody);
    expect(rows[0].token_hash).toBe(createHash("sha256").update(token, "utf8").digest("hex"));
    expect(rows[0].token_mask).toBe(created.json.token_mask);

    // 列表接口后续也绝不返回明文或哈希
    const listed = await listCredentials(scenario);
    const listedText = JSON.stringify(listed);
    expect(listedText).not.toContain(token);
    expect(listedText).not.toContain(String(rows[0].token_hash));
  });

  it("在线 PATCH / PUT 修改名称与范围而不轮换令牌；不存在返回 404；吊销立即失效", async () => {
    scenario = await createMcpScenario();
    const prod = await createHost(scenario, {
      name: "prod-api",
      host: "203.0.113.10",
      username: "ops",
      security_profile: "guarded",
    });
    const lab = await createHost(scenario, {
      name: "lab-box",
      host: "203.0.113.20",
      username: "ops",
      security_profile: "autonomous",
    });

    const created = await createCredential(scenario, { name: "codex", host_ids: [prod.id] });
    const id: string = created.json.id;
    const token: string = created.json.token;

    // PATCH 改名 + 切换主机范围
    const patched = await scenario.app.request(`/api/mcp/credentials/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "codex-renamed", scope_mode: "subset", host_ids: [prod.id, lab.id] }),
    });
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as any;
    expect(patchedJson.name).toBe("codex-renamed");
    expect(patchedJson.host_ids).toEqual([prod.id, lab.id]);
    expect(patchedJson).not.toHaveProperty("token");

    // PUT 同样兼容：切到 all 模式
    const put = await scenario.app.request(`/api/mcp/credentials/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope_mode: "all" }),
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as any).scope_mode).toBe("all");

    // subset 空主机列表被拒绝
    const badPatch = await scenario.app.request(`/api/mcp/credentials/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope_mode: "subset", host_ids: [] }),
    });
    expect(badPatch.status).toBe(400);

    // 不存在的凭证
    const missing = await scenario.app.request("/api/mcp/credentials/mcpcred_missing", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(missing.status).toBe(404);
    expect((await scenario.app.request("/api/mcp/credentials/mcpcred_missing", { method: "DELETE" })).status).toBe(404);

    // 原令牌在编辑后依然有效
    const pingBeforeRevoke = await mcpRequest(scenario, token, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(pingBeforeRevoke.status).toBe(200);

    // 吊销后物理删除且令牌立即 401
    const del = await scenario.app.request(`/api/mcp/credentials/${id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(await listCredentials(scenario)).toEqual([]);
    expect((await mcpRequest(scenario, token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await scenario.app.request(`/api/mcp/credentials/${id}`, { method: "DELETE" })).status).toBe(404);
  });

  it("列表与可见集合自动剔除已被删除的失效受控主机 ID", async () => {
    scenario = await createMcpScenario();
    const kept = await createHost(scenario, {
      name: "prod-api",
      host: "203.0.113.10",
      username: "ops",
      security_profile: "guarded",
    });
    const doomed = await createHost(scenario, {
      name: "lab-box",
      host: "203.0.113.20",
      username: "ops",
      security_profile: "autonomous",
    });

    const created = await createCredential(scenario, {
      name: "codex",
      host_ids: [kept.id, doomed.id],
    });
    expect(created.json.host_ids).toEqual([kept.id, doomed.id]);

    expect(scenario.db.deleteHost(doomed.id)).toBe(true);

    const listed = await listCredentials(scenario);
    expect(listed[0].host_ids).toEqual([kept.id]);
  });
});

describe("工单02：Streamable HTTP MCP 协议与鉴权边界", () => {
  let scenario: McpScenario;
  let token: string;
  let hostId: string;

  beforeEach(async () => {
    scenario = await createMcpScenario();
    const host = await createHost(scenario, {
      name: "hk-edge-01",
      host: "203.0.113.77",
      port: 22222,
      username: "deploy_user_xyz",
      description: "香港边缘节点",
      tags: ["edge", "hk"],
      security_profile: "guarded",
    });
    hostId = host.id;
    const created = await createCredential(scenario, { name: "codex", host_ids: [host.id] });
    token = created.json.token;
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("Bearer 鉴权：缺头 / 格式错误 / 伪造令牌 / 已吊销均返回 401；鉴权成功刷新 last_used_at", async () => {
    const before = (await listCredentials(scenario))[0];
    expect(before.last_used_at).toBeNull();

    // 缺 Authorization
    expect((await mcpRequest(scenario, null, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    // 非 Bearer 格式
    expect(
      (
        await mcpRequest(scenario, token, { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { Authorization: "Basic abc" } })
      ).status,
    ).toBe(401);
    // 伪造令牌
    expect((await mcpRequest(scenario, "mem_mcp_forged_token_xyz", { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);

    // 有效令牌
    const ok = await mcpRequest(scenario, token, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

    const after = (await listCredentials(scenario))[0];
    expect(after.last_used_at).not.toBeNull();
  });

  it("GET / DELETE /mcp 鉴权后返回 405，且全程无 Mcp-Session-Id 状态签发", async () => {
    const get = await mcpRequest(scenario, token, undefined, { method: "GET" });
    expect(get.status).toBe(405);
    const del = await mcpRequest(scenario, token, undefined, { method: "DELETE" });
    expect(del.status).toBe(405);

    const init = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex", version: "1" } },
    });
    expect(init.status).toBe(200);
    const res = await scenario.app.request("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it("initialize 协商协议版本并返回能力、服务信息与脱敏/确认 instructions", async () => {
    const init = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      id: "init_1",
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex", version: "1" } },
    });
    expect(init.status).toBe(200);
    expect(init.json.id).toBe("init_1");
    const result = init.json.result;
    expect(result.protocolVersion).toBe("2025-03-26");
    expect(result.capabilities).toEqual({ tools: {} });
    expect(typeof result.serverInfo.name).toBe("string");
    expect(typeof result.serverInfo.version).toBe("string");
    expect(result.instructions).toContain("list_hosts");
    expect(result.instructions).toContain("脱敏");
    expect(result.instructions).toContain("确认");
    // 握手中不得泄露任何受控主机实例信息或连接标识。
    expect(init.text).not.toContain("hk-edge-01");
    expect(init.text).not.toContain("203.0.113.77");

    // 客户端请求未知版本时回落到服务端支持的最新版本
    const unknown = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(unknown.status).toBe(200);
    expect(unknown.json.result.protocolVersion).toBe("2025-06-18");
  });

  it("纯通知（notifications/initialized）返回 202 空响应体；批量报文正确聚合", async () => {
    const note = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(note.status).toBe(202);
    expect(note.text).toBe("");

    const batch = await mcpRequest(scenario, token, [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 7, method: "ping" },
      { jsonrpc: "2.0", id: 8, method: "no/such/method" },
    ]);
    expect(batch.status).toBe(200);
    expect(Array.isArray(batch.json)).toBe(true);
    expect(batch.json).toHaveLength(2);
    expect(batch.json[0]).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect(batch.json[1].error.code).toBe(-32601);

    const allNotes = await mcpRequest(scenario, token, [
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
    expect(allNotes.status).toBe(202);
    expect(allNotes.text).toBe("");
  });

  it("标准 JSON-RPC 错误：-32700 解析错误、-32600 非法报文、-32601 未知方法、-32602 未知工具", async () => {
    const parseErr = await mcpRequest(scenario, token, "{ not valid json");
    expect(parseErr.status).toBe(400);
    expect(parseErr.json.error.code).toBe(-32700);

    const invalid = await mcpRequest(scenario, token, { jsonrpc: "2.0", id: 3, method: 123 });
    expect(invalid.status).toBe(400);
    expect(invalid.json.error.code).toBe(-32600);

    const emptyBatch = await mcpRequest(scenario, token, []);
    expect(emptyBatch.status).toBe(400);
    expect(emptyBatch.json.error.code).toBe(-32600);

    const unknownMethod = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      id: 4,
      method: "resources/list",
    });
    expect(unknownMethod.status).toBe(200);
    expect(unknownMethod.json.error.code).toBe(-32601);

    const unknownTool = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "kb_search", arguments: {} },
    });
    expect(unknownTool.status).toBe(200);
    expect(unknownTool.json.error.code).toBe(-32602);
  });

  it("显式非字符串/非数字 id（含 id: null）按 Invalid Request 返回 400 与 -32600；纯通知仍为 202", async () => {
    for (const rawId of [null, true, { nested: 1 }, [1]]) {
      const res = await mcpRequest(scenario, token, {
        jsonrpc: "2.0",
        id: rawId,
        method: "ping",
      });
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    }

    // 无 id 属性仍为合法纯通知
    const notification = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notification.status).toBe(202);
    expect(notification.text).toBe("");
  });

  it("tools/list 固定暴露三个受控主机原语且不含任何受控主机实例信息", async () => {
    const res = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      id: "tools_1",
      method: "tools/list",
    });
    expect(res.status).toBe(200);
    const tools = res.json.result.tools as any[];
    expect(tools.map((t) => t.name)).toEqual(["list_hosts", "host_read_log", "host_exec"]);

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.list_hosts.annotations.readOnlyHint).toBe(true);
    expect(byName.host_read_log.annotations.readOnlyHint).toBe(true);
    expect(byName.host_exec.annotations.readOnlyHint).toBe(false);
    expect(byName.host_exec.annotations.destructiveHint).toBe(true);

    // 静态 Schema 零实例信息
    for (const secret of [hostId, "hk-edge-01", "203.0.113.77", "22222", "deploy_user_xyz"]) {
      expect(res.text).not.toContain(secret);
    }
  });
});

describe("工单02：可见主机范围与 ID / 别名双模寻址", () => {
  let scenario: McpScenario;

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("subset 仅见已绑定主机；all 动态跟随新增主机；列表严格脱敏", async () => {
    scenario = await createMcpScenario();
    const prod = await createHost(scenario, {
      name: "prod-api",
      host: "203.0.113.10",
      port: 2201,
      username: "ops_user",
      description: "生产 API",
      tags: ["prod"],
      security_profile: "guarded",
      proxy_url: "socks5h://pu:pp@proxy.example.net:1080",
    });
    const hidden = await createHost(scenario, {
      name: "personal-store",
      host: "203.0.113.20",
      username: "storage",
      security_profile: "autonomous",
    });

    const subsetCred = await createCredential(scenario, {
      name: "codex-subset",
      host_ids: [prod.id],
    });
    const allCred = await createCredential(scenario, { name: "claude-all", scope_mode: "all" });

    const subsetTool = await callTool(scenario, subsetCred.json.token, "list_hosts", {});
    expect(subsetTool.text).toContain(prod.id);
    expect(subsetTool.text).toContain("prod-api");
    expect(subsetTool.text).toContain("生产 API");
    expect(subsetTool.text).toContain("tags=prod");
    expect(subsetTool.text).toContain("securityProfile=guarded");
    expect(subsetTool.text).toContain("确认");
    expect(subsetTool.text).not.toContain(hidden.id);
    expect(subsetTool.text).not.toContain("personal-store");

    // 严格连接标识脱敏（ADR-0011）。
    for (const secret of ["203.0.113.10", "2201", "ops_user", "proxy.example.net", "pp"]) {
      expect(subsetTool.text).not.toContain(secret);
    }

    // 后续新增主机：all 动态可见，subset 不自动暴露。
    const later = await createHost(scenario, {
      name: "new-lab",
      host: "203.0.113.30",
      username: "lab",
      security_profile: "autonomous",
    });
    const allTool = await callTool(scenario, allCred.json.token, "list_hosts", {});
    expect(allTool.text).toContain(prod.id);
    expect(allTool.text).toContain(hidden.id);
    expect(allTool.text).toContain(later.id);

    const subsetAgain = await callTool(scenario, subsetCred.json.token, "list_hosts", {}, "c2");
    expect(subsetAgain.text).not.toContain(later.id);
    expect(subsetAgain.text).not.toContain("new-lab");

    // subset 绑定的主机被删除后不再可见，空目录给出明确提示。
    expect(scenario.db.deleteHost(prod.id)).toBe(true);
    const emptyTool = await callTool(scenario, subsetCred.json.token, "list_hosts", {}, "c3");
    expect(emptyTool.text).toContain("未绑定任何可用的受控主机");
    expect(emptyTool.text).not.toContain("prod-api");
  });

  it("按 id 与唯一别名均可寻址；未授权与不存在返回完全一致且不回显主机名的拒绝文本", async () => {
    scenario = await createMcpScenario();
    const allowed = await createHost(scenario, {
      name: "prod-api",
      host: "203.0.113.10",
      username: "ops",
      security_profile: "guarded",
    });
    const unauthorized = await createHost(scenario, {
      name: "secret-prod",
      host: "203.0.113.20",
      username: "ops",
      security_profile: "autonomous",
    });
    const cred = await createCredential(scenario, { name: "codex", host_ids: [allowed.id] });
    const token = cred.json.token;

    // id 寻址
    const byId = await callTool(scenario, token, "host_read_log", {
      host_id: allowed.id,
      path: "/var/log/nginx/error.log",
    });
    expect(byId.isError).toBe(false);
    expect(scenario.executed.some((cmd) => cmd.includes('tail -n 100 "/var/log/nginx/error.log"'))).toBe(true);

    // 别名寻址（含首尾空白）
    const byAlias = await callTool(scenario, token, "host_exec", {
      host_id: "  prod-api  ",
      command: "uptime",
    }, "c2");
    expect(byAlias.isError).toBe(false);
    expect(scenario.executed.some((cmd) => cmd.includes("uptime"))).toBe(true);

    // 未授权主机 vs 不存在主机：拒绝文本完全一致且不回显未授权主机信息。
    const deniedUnauthorized = await callTool(scenario, token, "host_exec", {
      host_id: unauthorized.id,
      command: "uptime",
    }, "c3");
    const deniedMissing = await callTool(scenario, token, "host_exec", {
      host_id: "host_not_exist_xyz",
      command: "uptime",
    }, "c4");
    expect(deniedUnauthorized.isError).toBe(true);
    expect(deniedMissing.isError).toBe(true);
    expect(deniedUnauthorized.text).toBe(deniedMissing.text);
    expect(deniedUnauthorized.text).not.toContain("secret-prod");
    expect(deniedUnauthorized.text).not.toContain(unauthorized.id);
    expect(deniedUnauthorized.text).not.toContain("host_not_exist_xyz");

    // 未授权主机名作为别名传入也不会泄露其存在性。
    const deniedAlias = await callTool(scenario, token, "host_exec", {
      host_id: "secret-prod",
      command: "uptime",
    }, "c5");
    expect(deniedAlias.text).toBe(deniedMissing.text);
  });

  it("未授权主机上传入 mutate / forbidden 命令仍返回统一拒绝文案，但审计如实记录词法 riskTier", async () => {
    scenario = await createMcpScenario();
    const allowed = await createHost(scenario, {
      name: "prod-api",
      host: "203.0.113.10",
      username: "ops",
      security_profile: "guarded",
    });
    const hidden = await createHost(scenario, {
      name: "secret-prod",
      host: "203.0.113.20",
      username: "ops",
      security_profile: "autonomous",
    });
    const cred = await createCredential(scenario, { name: "codex", host_ids: [allowed.id] });
    const token = cred.json.token;

    const mutate = await callTool(scenario, token, "host_exec", {
      host_id: hidden.id,
      command: "systemctl restart nginx",
    }, "c_mutate");
    expect(mutate.isError).toBe(true);
    expect(mutate.text).toBe(HOST_TARGET_UNAVAILABLE_TEXT);

    const forbidden = await callTool(scenario, token, "host_exec", {
      host_id: hidden.id,
      command: "rm -rf /",
    }, "c_forbidden");
    expect(forbidden.isError).toBe(true);
    expect(forbidden.text).toBe(HOST_TARGET_UNAVAILABLE_TEXT);

    const audits = scenario.db.listHostAuditLogs({ channel: "mcp", limit: 10 });
    const mutateAudit = audits.items.find(
      (a) => a.tool_name === "host_exec" && a.command.includes("systemctl restart nginx"),
    );
    expect(mutateAudit?.risk_tier).toBe("mutate");
    expect(mutateAudit?.verdict).toBe("blocked_policy");
    const forbiddenAudit = audits.items.find((a) => a.command.includes("rm -rf /"));
    expect(forbiddenAudit?.risk_tier).toBe("forbidden");
    expect(forbiddenAudit?.verdict).toBe("blocked_policy");
    expect(scenario.executed).toHaveLength(0);
  });

  it("可见范围内同名主机别名歧义时拒绝执行并列出候选 id，按 id 仍可正常调用", async () => {
    scenario = await createMcpScenario();
    const first = await createHost(scenario, {
      name: "prod-api",
      host: "203.0.113.10",
      username: "ops",
      security_profile: "guarded",
    });
    const second = await createHost(scenario, {
      name: "prod-api",
      host: "203.0.113.11",
      username: "ops",
      security_profile: "guarded",
    });
    const cred = await createCredential(scenario, {
      name: "codex",
      host_ids: [first.id, second.id],
    });
    const token = cred.json.token;

    const ambiguous = await callTool(scenario, token, "host_exec", {
      host_id: "prod-api",
      command: "uptime",
    });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("多台可见受控主机");
    expect(ambiguous.text).toContain(first.id);
    expect(ambiguous.text).toContain(second.id);
    expect(scenario.executed).toHaveLength(0);

    const byId = await callTool(scenario, token, "host_exec", {
      host_id: second.id,
      command: "uptime",
    }, "c2");
    expect(byId.isError).toBe(false);
    expect(scenario.executed).toHaveLength(1);
  });
});

describe("工单02：3×3 主机安全画像 × 词法风险矩阵与无交互 Fail-Closed 裁决", () => {
  let scenario: McpScenario;
  let token: string;
  let observeHost: any;
  let guardedHost: any;
  let autonomousHost: any;

  beforeEach(async () => {
    scenario = await createMcpScenario();
    observeHost = await createHost(scenario, {
      name: "prod-observe",
      host: "203.0.113.10",
      username: "ops",
      security_profile: "observe_only",
    });
    guardedHost = await createHost(scenario, {
      name: "prod-guarded",
      host: "203.0.113.20",
      username: "ops",
      security_profile: "guarded",
    });
    autonomousHost = await createHost(scenario, {
      name: "lab-autonomous",
      host: "203.0.113.30",
      username: "ops",
      security_profile: "autonomous",
    });
    const cred = await createCredential(scenario, { name: "codex-all", scope_mode: "all" });
    token = cred.json.token;
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("MCP 在只读 Windows 主机上允许原生命令和明确的 PowerShell 查询，拒绝变更", async () => {
    scenario.runtime.hostManager.updateHost(observeHost.id, { os_info: "Microsoft Windows [版本 10.0.22631]" });
    const query = 'powershell.exe -NoProfile -NonInteractive -Command "Get-Service -Name sshd"';
    const exec = (command: string) => callTool(scenario, token, "host_exec", { host_id: observeHost.id, command });
    expect(await exec(query)).toMatchObject({ isError: false, text: `OK: ${query}` });
    expect((await exec("ipconfig /all")).isError).toBe(false);
    expect((await exec("ipconfig /release")).isError).toBe(true);
    expect((await exec("Restart-Service sshd")).isError).toBe(true);
    expect(scenario.executed).toEqual([query, "ipconfig /all"]);
  });

  it("主机目录按已探测的系统提示命令用法，原始版本回显不进入 MCP", async () => {
    const hm = scenario.runtime.hostManager;
    hm.updateHost(observeHost.id, { os_info: "Microsoft Windows [版本 10.0.22631]\r\nprivate-banner" });
    hm.updateHost(guardedHost.id, { os_info: "Darwin 24.3.0" });
    hm.updateHost(autonomousHost.id, { os_info: "Linux 6.1.0" });
    const directory = await callTool(scenario, token, "list_hosts", {});
    expect(directory.text).toMatch(/prod-observe.*Windows/);
    expect(directory.text).toMatch(/prod-guarded.*macOS/);
    expect(directory.text).toMatch(/lab-autonomous.*Linux/);
    expect(directory.text).toContain("PowerShell");
    expect(directory.text).not.toContain("private-banner");
  });

  // 仅用测试生成的临时路径，让真实 Windows Shell 处理 host_read_log 发出的命令。
  async function readWindowsLog(
    filename: string,
    data: Buffer | string,
    lines: number,
    shell: "cmd" | "powershell" = "cmd",
  ) {
    const dir = mkdtempSync(join(tmpdir(), "memoria-log-"));
    const path = join(dir, filename);
    writeFileSync(path, data);
    try {
      scenario.setRunner(async (_, command) => {
        const options = { cwd: dir, encoding: "utf8", timeout: 10000 } as const;
        const result = shell === "cmd"
          ? spawnSync(command, { ...options, shell: true })
          : spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], options);
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      });
      return await callTool(scenario, token, "host_read_log", { host_id: observeHost.id, path, lines });
    } finally {
      unlinkSync(path);
      rmdirSync(dir);
    }
  }

  it.runIf(process.platform === "win32")("Windows 只读主机通过真实 cmd 读取特殊路径的日志末尾并脱敏", async () => {
    scenario.runtime.hostManager.updateHost(observeHost.id, { os_info: "Microsoft Windows [版本 10.0.22631]" });
    const log = await readWindowsLog(
      "中文 [1] O'Brien & $test %PATH%.log",
      "首行\r\n末尾记录\r\nDB_PASSWORD=testsecret\r\n",
      2,
    );
    expect(log.text.split(/\r?\n/)).toEqual(["末尾记录", "DB_PASSWORD=[REDACTED]"]);
    expect(log.isError).toBe(false);
  });

  it.runIf(process.platform === "win32")("中文 Windows 的 GBK 日志读回时保留中文", async (ctx) => {
    const codePage = spawnSync("powershell.exe", ["-NoProfile", "-Command", "[Text.Encoding]::Default.CodePage"], {
      encoding: "utf8",
    });
    if (codePage.stdout.trim() !== "936") ctx.skip();
    // “第一行\r\n中文日志\r\n”的 GBK 字节。
    const gbk = Buffer.from("b5dad2bbd0d00d0ad6d0cec4c8d5d6be0d0a", "hex");
    expect(await readWindowsLog("app.log", gbk, 1)).toMatchObject({ isError: false, text: "中文日志" });
  });

  it.runIf(process.platform === "win32")("尚未测试连接时也能在 PowerShell 下按盘符路径读取日志", async () => {
    const data = Buffer.from("\ufefffirst\r\nlast\r\n", "utf16le");
    const log = await readWindowsLog("记录 [today] $(test).log", data, 1, "powershell");
    expect(log).toMatchObject({ isError: false, text: "last" });
  });

  it("三档画像的只读查询（host_read_log / 复合只读排障命令）均自动放行并记审计", async () => {
    for (const host of [observeHost, guardedHost, autonomousHost]) {
      const log = await callTool(scenario, token, "host_read_log", {
        host_id: host.id,
        path: "/var/log/app/app.log",
        lines: 50,
      }, `log_${host.id}`);
      expect(log.isError).toBe(false);
      expect(scenario.executed.some((cmd) => cmd.includes('tail -n 50 "/var/log/app/app.log"'))).toBe(true);

      const compound = await callTool(scenario, token, "host_exec", {
        host_id: host.id,
        command: "cd /srv/app && docker compose ps && tail -n 50 app.log",
      }, `ps_${host.id}`);
      expect(compound.isError).toBe(false);
      expect(
        scenario.executed.some((cmd) =>
          cmd.includes("cd /srv/app && docker compose ps && tail -n 50 app.log"),
        ),
      ).toBe(true);
    }

    const audits = scenario.db.listHostAuditLogs({ channel: "mcp", limit: 50 });
    expect(audits.items.filter((a) => a.verdict === "auto_allowed")).toHaveLength(6);
    for (const host of [observeHost, guardedHost, autonomousHost]) {
      expect(
        audits.items.some(
          (a) => a.host_id === host.id && a.effective_profile === host.security_profile && a.channel === "mcp",
        ),
      ).toBe(true);
    }
  });

  it("「标准受控」主机的变更操作 0 等待立即拒绝：不调用 SSH、不建审批单、审计记 blocked_policy", async () => {
    const started = Date.now();
    const res = await callTool(scenario, token, "host_exec", {
      host_id: guardedHost.id,
      command: "docker compose restart api",
    });
    const elapsed = Date.now() - started;

    expect(res.isError).toBe(true);
    expect(elapsed).toBeLessThan(3000);
    expect(res.text).toContain("标准受控");
    expect(res.text).toContain("全权自治");
    expect(res.text).toContain("只读查询");
    // 零 SSH 调用、零审批单（不挂起、不推送 Web/QQ）。
    expect(scenario.executed).toHaveLength(0);
    const approvalCount = scenario.db.raw
      .prepare("SELECT COUNT(*) AS c FROM host_approvals")
      .get() as { c: number };
    expect(Number(approvalCount.c)).toBe(0);

    const audits = scenario.db.listHostAuditLogs({ channel: "mcp" });
    const item = audits.items[0];
    expect(item.verdict).toBe("blocked_policy");
    expect(item.risk_tier).toBe("mutate");
    expect(item.effective_profile).toBe("guarded");
    expect(item.host_id).toBe(guardedHost.id);
    expect(item.approval_id).toBeNull();
  });

  it("「只读观测」主机的变更操作立即拒绝；「全权自治」主机的常规变更自动放行", async () => {
    const observeDeny = await callTool(scenario, token, "host_exec", {
      host_id: observeHost.id,
      command: "systemctl restart nginx",
    }, "c_observe");
    expect(observeDeny.isError).toBe(true);
    expect(observeDeny.text).toContain("只读观测");
    expect(scenario.executed).toHaveLength(0);

    const autoAllow = await callTool(scenario, token, "host_exec", {
      host_id: autonomousHost.id,
      command: "systemctl restart nginx",
    }, "c_auto");
    expect(autoAllow.isError).toBe(false);
    expect(scenario.executed).toHaveLength(1);

    const audits = scenario.db.listHostAuditLogs({ channel: "mcp", limit: 10 });
    expect(
      audits.items.some(
        (a) => a.host_id === observeHost.id && a.verdict === "blocked_policy" && a.risk_tier === "mutate",
      ),
    ).toBe(true);
    expect(
      audits.items.some(
        (a) =>
          a.host_id === autonomousHost.id &&
          a.verdict === "auto_allowed" &&
          a.risk_tier === "mutate",
      ),
    ).toBe(true);
  });

  it("红线禁令与交互阻塞指令在三档画像（含全权自治）上一律硬拦截且不到达 SSH", async () => {
    const forbiddenCommands = [
      "rm -rf /",
      "reboot",
      "echo 'ssh-rsa AAAA' >> /root/.ssh/authorized_keys",
    ];
    const interactiveCommands = ["top", "vim /etc/nginx/nginx.conf", "ping 8.8.8.8"];

    for (const host of [observeHost, guardedHost, autonomousHost]) {
      for (const command of forbiddenCommands) {
        const res = await callTool(scenario, token, "host_exec", { host_id: host.id, command }, `f_${host.id}_${command}`);
        expect(res.isError).toBe(true);
        expect(res.text).toContain("红线禁令");
      }
      for (const command of interactiveCommands) {
        const res = await callTool(scenario, token, "host_exec", { host_id: host.id, command }, `i_${host.id}_${command}`);
        expect(res.isError).toBe(true);
        expect(res.text).toContain("批处理");
      }
    }

    expect(scenario.executed).toHaveLength(0);
    const audits = scenario.db.listHostAuditLogs({ channel: "mcp", limit: 100 });
    expect(audits.items.filter((a) => a.verdict === "blocked_forbidden")).toHaveLength(9);
    expect(audits.items.filter((a) => a.verdict === "blocked_interactive")).toHaveLength(9);
  });

  it("超长被阻断命令的错误回显同样经过最大字符截断保护", async () => {
    const hugeCommand = `systemctl restart ${'x'.repeat(MAX_OUTPUT_CHARS + 400)}`;
    const res = await callTool(scenario, token, "host_exec", {
      host_id: guardedHost.id,
      command: hugeCommand,
    }, "c_huge");
    expect(res.isError).toBe(true);
    expect(res.text.length).toBeLessThan(hugeCommand.length);
    expect(res.text.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS + 200);
    expect(res.text).toContain("characters omitted] ...");
    expect(scenario.executed).toHaveLength(0);

    // 红线死令与寻址失败的拒绝文本同样截断。
    const hugeForbidden = `rm -rf / ${'y'.repeat(MAX_OUTPUT_CHARS + 400)}`;
    const forbiddenRes = await callTool(scenario, token, "host_exec", {
      host_id: guardedHost.id,
      command: hugeForbidden,
    }, "c_huge_forbidden");
    expect(forbiddenRes.isError).toBe(true);
    expect(forbiddenRes.text).toContain("characters omitted] ...");

    const unresolvedRes = await callTool(scenario, token, "host_exec", {
      host_id: `host_missing_${'z'.repeat(MAX_OUTPUT_CHARS + 400)}`,
      command: `systemctl restart ${'w'.repeat(MAX_OUTPUT_CHARS + 400)}`,
    }, "c_huge_unresolved");
    expect(unresolvedRes.isError).toBe(true);
    expect(unresolvedRes.text).toBe(HOST_TARGET_UNAVAILABLE_TEXT);
    // 寻址失败时审计 host_id / host_name 不允许原样落库超长标识。
    const unresolvedAudit = scenario.db
      .listHostAuditLogs({ channel: "mcp", limit: 10 })
      .items.find((a) => a.command.includes("systemctl restart www"));
    expect(unresolvedAudit).toBeTruthy();
    expect(unresolvedAudit!.host_id.length).toBeLessThanOrEqual(120);
    expect(unresolvedAudit!.host_name.length).toBeLessThanOrEqual(120);
  });
});

describe("工单02：全链路双层脱敏与主机操作审计落库", () => {
  let scenario: McpScenario;

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("标准输出与连接异常均完成凭据+连接标识双层脱敏并落审计预览与 MCP 文本", async () => {
    scenario = await createMcpScenario();
    const host = await createHost(scenario, {
      name: "prod-ops",
      host: "203.0.113.77",
      port: 22222,
      username: "deploy_user_xyz",
      security_profile: "autonomous",
      proxy_url: "socks5h://proxyuser:proxypass@proxy.example.net:1080",
    });
    const cred = await createCredential(scenario, { name: "codex-laptop", host_ids: [host.id] });
    const token = cred.json.token;
    const credId: string = cred.json.id;

    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretkeymaterial\n-----END RSA PRIVATE KEY-----";
    scenario.setRunner(async (_host, cmd) => {
      if (cmd.includes("explode")) {
        throw new Error(
          "connect ECONNREFUSED 203.0.113.77:22222 via proxy.example.net:1080 API_KEY=supersecretkey",
        );
      }
      return {
        exitCode: 0,
        stdout: [
          "eth0 inet 203.0.113.77/24",
          "sshd listening 203.0.113.77:22222",
          "proxy socks5h://proxyuser:proxypass@proxy.example.net:1080",
          "DB_PASSWORD=hunter2super",
          pem,
          "cwd /home/deploy_user_xyz/app",
          "local 127.0.0.1:8080 ok",
        ].join("\n"),
        stderr: "",
      };
    });

    const execResult = await callTool(scenario, token, "host_exec", {
      host_id: host.id,
      command: "systemctl status nginx",
    });
    expect(execResult.isError).toBe(false);
    expect(execResult.text).toContain("[HOST:prod-ops]");
    expect(execResult.text).toContain("[REDACTED_PROXY]");
    expect(execResult.text).toContain("[REDACTED]");
    // 回环地址与家目录路径保留原样，不破坏排障上下文。
    expect(execResult.text).toContain("127.0.0.1:8080");
    expect(execResult.text).toContain("/home/deploy_user_xyz/app");
    for (const secret of [
      "203.0.113.77",
      "22222",
      "proxy.example.net",
      "proxypass",
      "hunter2super",
      "MIIEsecretkeymaterial",
    ]) {
      expect(execResult.text).not.toContain(secret);
    }

    // 连接异常（自定义 runner 抛出）同样双层脱敏。
    const errResult = await callTool(scenario, token, "host_exec", {
      host_id: host.id,
      command: "explode-connection",
    }, "c_err");
    expect(errResult.isError).toBe(true);
    expect(errResult.text).toContain("[HOST:prod-ops]");
    expect(errResult.text).toContain("[REDACTED_PROXY]");
    expect(errResult.text).toContain("API_KEY=[REDACTED]");
    expect(errResult.text).not.toContain("203.0.113.77");
    expect(errResult.text).not.toContain("supersecretkey");

    // 审计查询接口按 channel=mcp 过滤，能看到凭证归属与脱敏后的预览。
    const auditRes = await scenario.app.request("/api/logs/hosts?channel=mcp");
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as any;
    expect(auditJson.items.length).toBeGreaterThanOrEqual(2);
    const sessionId = `mcp:codex-laptop (${credId})`;
    for (const item of auditJson.items) {
      expect(item.channel).toBe("mcp");
      expect(item.session_id).toBe(sessionId);
      expect(item.verdict).toBe("auto_allowed");
      expect(item.effective_profile).toBe("autonomous");
    }
    const statusAudit = auditJson.items.find((i: any) => i.command.includes("systemctl status nginx"));
    expect(statusAudit.risk_tier).toBe("observe");
    const previews = auditJson.items.map((i: any) => String(i.output_preview ?? "")).join("\n");
    expect(previews).toContain("[HOST:prod-ops]");
    expect(previews).toContain("[REDACTED_PROXY]");
    expect(previews).not.toContain("203.0.113.77");
    expect(previews).not.toContain("hunter2super");
    expect(previews).not.toContain("supersecretkey");

    // 支持在审计搜索框按凭证名称检索凭证归属。
    const searchRes = await scenario.app.request(
      `/api/logs/hosts?channel=mcp&search=${encodeURIComponent("codex-laptop")}`,
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as any;
    expect(searchJson.items.length).toBeGreaterThanOrEqual(2);
    expect(
      ((await (await scenario.app.request("/api/logs/hosts?channel=web")).json()) as any).items,
    ).toHaveLength(0);
  });

  it("阻断操作与别名拒绝同样记录 mcp 渠道与凭证归属", async () => {
    scenario = await createMcpScenario();
    const host = await createHost(scenario, {
      name: "prod-guarded",
      host: "203.0.113.20",
      username: "ops",
      security_profile: "guarded",
    });
    const cred = await createCredential(scenario, { name: "codex-guarded", host_ids: [host.id] });

    await callTool(scenario, cred.json.token, "host_exec", {
      host_id: host.id,
      command: "systemctl restart nginx",
    });
    await callTool(scenario, cred.json.token, "host_exec", {
      host_id: "host_missing",
      command: "uptime",
    }, "c_missing");

    const auditJson = (await (await scenario.app.request("/api/logs/hosts?channel=mcp")).json()) as any;
    expect(auditJson.items).toHaveLength(2);
    for (const item of auditJson.items) {
      expect(item.channel).toBe("mcp");
      expect(item.verdict).toBe("blocked_policy");
      expect(item.session_id).toBe(`mcp:codex-guarded (${cred.json.id})`);
    }
  });
});


// 工单 02 回归：内置智能体的工具结果卸载不改变外部 MCP 主机通道的清单、截断与审计约定。
describe("工单02回归：MCP 主机通道不返回结果路径", () => {
  let scenario: McpScenario;
  let token: string;
  let host: any;

  beforeEach(async () => {
    scenario = await createMcpScenario();
    host = await createHost(scenario, {
      name: "prod-mcp",
      host: "203.0.113.40",
      username: "ops",
      security_profile: "autonomous",
    });
    const cred = await createCredential(scenario, { name: "codex-mcp", scope_mode: "all" });
    token = cred.json.token;
  });

  afterEach(async () => {
    await scenario?.runtime.close();
  });

  it("工具清单保持原样，超长输出仍按原上限截断且不出现卸载路径", async () => {
    const listed = await mcpRequest(scenario, token, {
      jsonrpc: "2.0",
      id: "tools_list",
      method: "tools/list",
      params: {},
    });
    expect(listed.status).toBe(200);
    const names = (listed.json.result?.tools ?? []).map((tool: any) => tool.name).sort();
    expect(names).toEqual(["host_exec", "host_read_log", "list_hosts"]);

    scenario.setRunner(async () => ({
      exitCode: 0,
      stdout: `MCP开头${"Q".repeat(MAX_OUTPUT_CHARS + 5_000)}MCP结尾`,
      stderr: "",
    }));
    const res = await callTool(scenario, token, "host_exec", {
      host_id: host.id,
      command: "cat /var/log/app.log",
    }, "mcp_long");
    expect(res.isError).toBe(false);
    expect(res.text).toContain("MCP开头");
    expect(res.text).not.toContain("MCP结尾");
    expect(res.text).toContain("characters omitted] ...");
    expect(res.text).not.toContain("[工具结果已卸载]");
    expect(res.text).not.toContain("read_tool_result");
    expect(res.text).not.toContain("res_");
    expect(scenario.executed).toHaveLength(1);

    const audit = scenario.db.listHostAuditLogs({ channel: "mcp", limit: 5 }).items[0];
    expect(audit.output_preview?.length ?? 0).toBeLessThanOrEqual(MAX_OUTPUT_CHARS + 100);
  });
});
