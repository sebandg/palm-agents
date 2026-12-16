// Desktop tab: the WebSocket relay to the Mac's VNC server. A fake VNC server stands in for
// macOS Screen Sharing. Checks that it is off by default, refuses unpaired / cross-origin /
// disabled connections, relays bytes both ways, and drops open connections when turned off.
import net, { type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { bootTestEnv, client, waitFor, type TestEnv } from "./helpers.ts";

let env: TestEnv;
let vnc: net.Server;
const received: Buffer[] = [];

beforeAll(async () => {
  vnc = net.createServer((s) => {
    s.write("RFB 003.008\n");
    s.on("data", (d) => { received.push(d); s.write(Buffer.concat([Buffer.from("echo:"), d])); });
    s.on("error", () => {});
  });
  await new Promise<void>((r) => vnc.listen(0, "127.0.0.1", r));
  env = await bootTestEnv({ browser: false, env: { PALM_AGENTS_VNC_PORT: String((vnc.address() as AddressInfo).port) } });
}, 30_000);
afterAll(async () => {
  await env.cleanup();
  await new Promise<void>((r) => vnc.close(() => r()));
});

const wsUrl = () => `${env.base.replace("http", "ws")}/api/desktop/vnc`;
/** Opens a WebSocket; resolves with it once open, or with the HTTP status it was refused with. */
function open(headers: Record<string, string>): Promise<{ ws?: WebSocket; status?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl(), { headers });
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => resolve({ status: res.statusCode }));
    ws.once("error", () => {});
  });
}
const nextMessage = (ws: WebSocket) => new Promise<Buffer>((r) => ws.once("message", (d) => r(d as Buffer)));

describe("desktop relay (VNC)", () => {
  it("is off by default and refuses connections then", async () => {
    const info = (await (await client(env).get("/api/desktop")).json()) as { enabled: boolean; vncListening: boolean };
    expect(info).toMatchObject({ enabled: false, vncListening: true });
    expect((await open({ cookie: env.cookie, origin: env.origin })).status).toBe(403);
  });

  it("when on, refuses unpaired and cross-origin connections", async () => {
    expect((await client(env).post("/api/desktop", { enabled: true })).status).toBe(200);
    expect((await open({ origin: env.origin })).status).toBe(401);
    expect((await open({ cookie: env.cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await open({ cookie: "pa_session=not-a-real-session-token", origin: env.origin })).status).toBe(401);
  });

  it("relays bytes both ways, and drops the connection when turned off", async () => {
    const { ws } = await open({ cookie: env.cookie, origin: env.origin });
    expect(ws).toBeDefined();
    expect((await nextMessage(ws!)).toString()).toBe("RFB 003.008\n");
    const reply = nextMessage(ws!);
    ws!.send(Buffer.from("RFB 003.008\n"));
    expect((await reply).toString()).toBe("echo:RFB 003.008\n");
    expect(Buffer.concat(received).toString()).toContain("RFB 003.008\n");

    const closed = new Promise<number>((r) => ws!.once("close", (code) => r(code)));
    await client(env).post("/api/desktop", { enabled: false });
    expect(await closed).toBe(4003);
    await waitFor(() => env.app.desktop.connections === 0);
    expect(env.app.desktop.connections).toBe(0);
  });

  it("logs connections without their content", async () => {
    const lines = ((await (await client(env).get("/api/diagnostics")).json()) as { recentLog: string[] }).recentLog;
    expect(lines.some((l) => l.includes("desktop: test connected"))).toBe(true);
    expect(lines.join("\n")).not.toContain("RFB 003.008");
  });
});
