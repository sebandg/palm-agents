// Desktop tab: the phone's noVNC speaks VNC to the Mac's own Screen Sharing server through this
// WebSocket relay. The relay only moves bytes: VNC's own sign-in (the Mac password or the
// Screen Sharing VNC password) happens between the phone and macOS, and nothing of it is logged.
// Off until the owner turns it on in Settings; turning it off drops open connections.
import net from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { Logger } from "./log.ts";

export const DESKTOP_WS_PATH = "/api/desktop/vnc";

export interface DesktopOptions {
  vncHost: string;
  vncPort: number;
  enabled: () => boolean;
  /** Checks Host, Origin and the session cookie of an upgrade request: the session id, or why not. */
  authorize: (req: IncomingMessage) => { ok: true; sessionId: string; label: string } | { ok: false; status: number; reason: string };
  /** False once the paired session was revoked or expired. */
  sessionValid: (sessionId: string) => boolean;
  log: Logger;
}

interface Conn { ws: WebSocket; tcp: net.Socket; sessionId: string }

export class DesktopRelay {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false });
  private readonly conns = new Set<Conn>();
  private checker: NodeJS.Timeout | null = null;

  constructor(private readonly opts: DesktopOptions) {}

  /** For the HTTP server's "upgrade" event. Returns false when the path is not ours. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (new URL(req.url ?? "/", "http://x").pathname !== DESKTOP_WS_PATH) return false;
    const refuse = (status: number, reason: string) => {
      this.opts.log("warn", `desktop: refused connection (${reason})`);
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (!this.opts.enabled()) { refuse(403, "Desktop is off"); return true; }
    const a = this.opts.authorize(req);
    if (!a.ok) { refuse(a.status, a.reason); return true; }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.relay(ws, a.sessionId, a.label));
    return true;
  }

  private relay(ws: WebSocket, sessionId: string, label: string) {
    const started = Date.now();
    const tcp = net.connect({ host: this.opts.vncHost, port: this.opts.vncPort });
    tcp.setNoDelay(true);
    const conn: Conn = { ws, tcp, sessionId };
    this.conns.add(conn);
    let failed: string | null = null;
    let paused = false;
    tcp.on("connect", () => this.opts.log("info", `desktop: ${label} connected`));
    tcp.on("data", (d) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(d);
      // A slow phone: stop reading from VNC until the WebSocket has drained.
      if (!paused && ws.bufferedAmount > 8 * 1024 * 1024) {
        paused = true;
        tcp.pause();
        const t = setInterval(() => { if (ws.bufferedAmount < 1024 * 1024 || ws.readyState !== ws.OPEN) { clearInterval(t); paused = false; tcp.resume(); } }, 50);
      }
    });
    ws.on("message", (d, isBinary) => { if (isBinary) tcp.write(d as Buffer); });
    const close = () => {
      if (!this.conns.delete(conn)) return;
      tcp.destroy();
      // 4000+: application codes, shown by the phone as the reason.
      if (ws.readyState === ws.OPEN) ws.close(failed ? 4001 : 1000, failed ?? "");
      this.opts.log("info", `desktop: ${label} disconnected after ${Math.round((Date.now() - started) / 1000)}s${failed ? ` (${failed})` : ""}`);
    };
    tcp.on("error", (e: NodeJS.ErrnoException) => { failed = e.code === "ECONNREFUSED" ? "Screen Sharing is off on the Mac" : `VNC: ${e.code ?? e.message}`; close(); });
    tcp.on("close", close);
    ws.on("close", close);
    ws.on("error", close);
    if (!this.checker) this.checker = setInterval(() => this.recheck(), 15_000);
  }

  /** Drops connections whose session was revoked, or all when the tab was turned off. */
  recheck() {
    const on = this.opts.enabled();
    for (const c of [...this.conns]) if (!on || !this.opts.sessionValid(c.sessionId)) { c.ws.close(4003, on ? "Session revoked" : "Desktop was turned off"); c.tcp.destroy(); }
    if (!this.conns.size && this.checker) { clearInterval(this.checker); this.checker = null; }
  }

  get connections(): number { return this.conns.size; }

  /** Whether the Mac's VNC server answers (Screen Sharing or Remote Management on). */
  probe(timeoutMs = 1000): Promise<boolean> {
    return new Promise((resolve) => {
      const s = net.connect({ host: this.opts.vncHost, port: this.opts.vncPort });
      const done = (ok: boolean) => { s.destroy(); resolve(ok); };
      s.setTimeout(timeoutMs, () => done(false));
      s.once("connect", () => done(true));
      s.once("error", () => done(false));
    });
  }

  stop() {
    for (const c of [...this.conns]) { c.ws.close(1001, "Service stopping"); c.tcp.destroy(); }
    this.conns.clear();
    if (this.checker) clearInterval(this.checker);
    this.checker = null;
    this.wss.close();
  }
}
