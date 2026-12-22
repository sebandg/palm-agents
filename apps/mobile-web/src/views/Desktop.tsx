// Desktop tab: the Mac's whole screen over VNC (noVNC), relayed by the service to macOS Screen
// Sharing. View only until "Control" is on. The sign-in goes to macOS; the app keeps it in memory
// only (never in storage) so it can reconnect after the phone was away, until the app reloads.
import RFB from "@novnc/novnc";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api.ts";
import { settingsOpen } from "../state.ts";

type Status =
  | { kind: "connecting" }
  | { kind: "connected"; name: string }
  | { kind: "credentials"; username: boolean }
  | { kind: "closed"; reason: string };
interface Info { enabled: boolean; vncListening: boolean }

// X11 keysyms (what VNC sends for keys).
const K = { Escape: 0xff1b, Tab: 0xff09, Enter: 0xff0d, Backspace: 0xff08, Left: 0xff51, Up: 0xff52, Right: 0xff53, Down: 0xff54 } as const;
type KeyName = keyof typeof K;
const KEY_ROW: Array<[string, KeyName]> = [["Esc", "Escape"], ["Tab", "Tab"], ["⏎", "Enter"], ["⌫", "Backspace"], ["←", "Left"], ["↑", "Up"], ["↓", "Down"], ["→", "Right"]];
// Modifier buttons. Each holds for the next key or character, then lets go. Apple's Screen Sharing
// reads Command from Meta; Super is pressed too, for servers that use that instead.
const MODS = { cmd: [0xffe7, 0xffeb], opt: [0xffe9], ctrl: [0xffe3] } as const;
type Mod = keyof typeof MODS;
const MOD_ROW: Array<[string, Mod]> = [["⌘", "cmd"], ["⌥", "opt"], ["⌃", "ctrl"]];
/** Zoom steps, as multiples of "the whole screen fits". */
const ZOOMS = [1, 1.5, 2, 3];
/** The last sign-in that worked, for reconnecting. Module memory: gone when the app reloads. */
let remembered: { username?: string; password: string } | null = null;

/** Latin-1 characters are their own keysym; anything else is 0x01000000 + its code point. */
const charKeysym = (ch: string) => { const cp = ch.codePointAt(0)!; return cp < 0x100 ? cp : 0x01000000 + cp; };

export function DesktopView() {
  const scroller = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const kbd = useRef<HTMLInputElement>(null);
  const rfb = useRef<RFB | null>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "connecting" });
  const [control, setControl] = useState(false);
  const [zoom, setZoom] = useState(0); // index into ZOOMS
  const [box, setBox] = useState({ w: 0, h: 0 }); // the visible area, for sizing the zoomed picture
  const [attempt, setAttempt] = useState(0);
  const [user, setUser] = useState(remembered?.username ?? "");
  const [pass, setPass] = useState("");
  const [mods, setMods] = useState<Mod[]>([]);
  const modsRef = useRef(mods);
  modsRef.current = mods;
  const signInTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tried = useRef<{ username?: string; password: string } | null>(null); // sent on this connection
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(() => {
    setErr(null);
    api.get<Info>("/api/desktop").then(setInfo, (e) => setErr((e as Error).message));
  }, [attempt]);

  // Back from the background (or another app): reconnect if the connection was dropped meanwhile.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible" && statusRef.current.kind === "closed" && remembered) setAttempt((n) => n + 1); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [info]);

  const clearSignInTimer = () => { if (signInTimer.current) clearTimeout(signInTimer.current); signInTimer.current = null; };
  const send = (r: RFB, creds: { username?: string; password: string }) => {
    tried.current = creds;
    r.sendCredentials(creds);
    setStatus({ kind: "connecting" });
    // macOS answers a wrong password without the reason text noVNC waits for, so it would hang here.
    clearSignInTimer();
    signInTimer.current = setTimeout(() => {
      remembered = null;
      setStatus({ kind: "closed", reason: "Sign-in failed. Check the Mac account name (short name) and password, and that your user may use Screen Sharing." });
      rfb.current?.disconnect();
    }, 10_000);
  };

  // One VNC connection while the tab is open and the Desktop is on.
  useEffect(() => {
    if (!info?.enabled || !info.vncListening || !screen.current) return;
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/desktop/vnc`;
    const r = new RFB(screen.current, url, { shared: true });
    rfb.current = r;
    tried.current = null;
    r.background = "#0b1020";
    r.showDotCursor = true;
    r.focusOnClick = false; // our own text box brings up the iOS keyboard
    r.qualityLevel = 6;
    r.compressionLevel = 2;
    r.scaleViewport = true; // the picture fills the (zoomed) box; the box is what zoom changes
    r.viewOnly = !control;
    setStatus({ kind: "connecting" });
    r.addEventListener("connect", () => {
      clearSignInTimer();
      if (tried.current) remembered = tried.current;
      setStatus({ kind: "connected", name: "" });
    });
    r.addEventListener("desktopname", (e) => setStatus({ kind: "connected", name: (e as CustomEvent<{ name: string }>).detail.name }));
    r.addEventListener("credentialsrequired", (e) => {
      const username = (e as CustomEvent<{ types: string[] }>).detail.types.includes("username");
      // Reconnecting: use the sign-in that worked before, once; ask again only if it fails.
      if (remembered && !tried.current && (!username || remembered.username)) return send(r, remembered);
      setStatus({ kind: "credentials", username });
    });
    // The relay only reaches 127.0.0.1, so the server is this Mac's own Screen Sharing.
    r.addEventListener("serververification", () => r.approveServer());
    r.addEventListener("securityfailure", (e) => {
      clearSignInTimer();
      remembered = null;
      const reason = (e as CustomEvent<{ reason?: string }>).detail.reason;
      setStatus({ kind: "closed", reason: `Sign-in failed${reason ? `: ${reason}` : ""}` });
    });
    r.addEventListener("disconnect", (e) => {
      rfb.current = null;
      setStatus((s) => (s.kind === "closed" ? s : { kind: "closed", reason: (e as CustomEvent<{ clean: boolean }>).detail.clean ? "Disconnected" : "Connection lost" }));
    });
    return () => { clearSignInTimer(); rfb.current = null; r.disconnect(); };
  }, [info, attempt]);

  useEffect(() => { if (rfb.current) rfb.current.viewOnly = !control; }, [control]);

  // Zoom around the middle of what is visible now.
  const changeZoom = (next: number) => {
    const el = scroller.current;
    if (!el || next === zoom) return;
    const cx = (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth;
    const cy = (el.scrollTop + el.clientHeight / 2) / el.scrollHeight;
    setZoom(next);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      el.scrollLeft = cx * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = cy * el.scrollHeight - el.clientHeight / 2;
    }));
  };

  /** One key press, with any latched modifiers held around it; the modifiers then let go. */
  const press = (keysym: number) => {
    const r = rfb.current;
    if (!r) return;
    const held = modsRef.current.flatMap((m) => MODS[m]);
    for (const m of held) r.sendKey(m, null, true);
    r.sendKey(keysym, null);
    for (const m of held.slice().reverse()) r.sendKey(m, null, false);
    if (held.length) { modsRef.current = []; setMods([]); }
  };
  const key = (name: KeyName) => press(K[name]);
  const toggleMod = (m: Mod) => setMods((cur) => (cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m]));
  const signIn = (e: Event) => {
    e.preventDefault();
    if (rfb.current) send(rfb.current, status.kind === "credentials" && status.username ? { username: user, password: pass } : { password: pass });
    setPass("");
  };
  // Typing: a hidden text box holds the iOS keyboard; each character goes to the Mac as a key.
  const onBeforeInput = (e: InputEvent) => {
    e.preventDefault();
    if (e.inputType === "deleteContentBackward") key("Backspace");
    else if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") key("Enter");
    else if (e.data) for (const ch of e.data) press(charKeysym(ch));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const map: Record<string, KeyName> = { Enter: "Enter", Backspace: "Backspace", Escape: "Escape", Tab: "Tab", ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down" };
    const k = map[e.key];
    if (k) { e.preventDefault(); key(k); }
  };

  if (err) return <div class="card">Desktop: {err} <div class="toolbar"><button class="secondary" onClick={() => setAttempt((n) => n + 1)}>Retry</button></div></div>;
  if (!info) return <p class="muted">Loading…</p>;
  if (!info.enabled) return (
    <div class="card">
      <b>Desktop is off</b>
      <div class="muted">Shows the Mac's whole screen here, and lets you click and type on it. Turn it on in Settings. The Mac also needs Screen Sharing on (System Settings → General → Sharing).</div>
      <div class="toolbar"><button onClick={() => (settingsOpen.value = true)}>Open Settings</button></div>
    </div>
  );
  if (!info.vncListening) return (
    <div class="card">
      <b>Screen Sharing is off on the Mac</b>
      <div class="muted">On the Mac: System Settings → General → Sharing → Screen Sharing. Its ⓘ button can set a VNC password; otherwise sign in with your Mac account.</div>
      <div class="toolbar"><button class="secondary" onClick={() => setAttempt((n) => n + 1)}>Check again</button></div>
    </div>
  );

  const z = ZOOMS[zoom]!;
  return (
    <div class="desktop">
      <div class="row frame-tools">
        <button class={control ? "" : "secondary"} onClick={() => setControl(!control)} title="Off: look only. On: taps click, the keyboard types on the Mac.">{control ? "Control on" : "View only"}</button>
        <button class="secondary" disabled={zoom === 0} onClick={() => changeZoom(zoom - 1)} aria-label="Zoom out">−</button>
        <span class="muted small" style="flex:0 0 auto">{z === 1 ? "Fit" : `${z}×`}</span>
        <button class="secondary" disabled={zoom === ZOOMS.length - 1} onClick={() => changeZoom(zoom + 1)} aria-label="Zoom in">+</button>
        {control && <button class="secondary" onClick={() => kbd.current?.focus()}>Keyboard</button>}
        <span class="muted ellipsis" style="flex:1">{status.kind === "connected" ? status.name || "Connected" : status.kind === "connecting" ? "Connecting…" : status.kind === "credentials" ? "Sign in" : status.reason}</span>
      </div>
      {control && <div class="desktop-keys">{MOD_ROW.map(([label, m]) => <button key={m} type="button" class={mods.includes(m) ? "" : "secondary"} aria-pressed={mods.includes(m)} title="Holds for the next key or letter" onMouseDown={(e) => e.preventDefault()} onClick={() => toggleMod(m)}>{label}</button>)}{KEY_ROW.map(([label, k]) => <button key={k} type="button" class="secondary" onClick={() => key(k)}>{label}</button>)}</div>}
      <input ref={kbd} class="offscreen" aria-label="Type on the Mac" autoCapitalize="off" autoCorrect="off" autoComplete="off" spellcheck={false} onBeforeInput={(e) => onBeforeInput(e as InputEvent)} onKeyDown={(e) => onKeyDown(e as KeyboardEvent)} />
      <div class="desktop-frame">
        {/* In View only, touches pass through the picture to this box, which scrolls like any page. */}
        <div class={`desktop-scroll${control ? "" : " pan"}`} ref={scroller}>
          <div class="desktop-screen" ref={screen} style={box.w ? `width:${Math.round(box.w * z)}px;height:${Math.round(box.h * z)}px` : "width:100%;height:100%"} />
        </div>
        {status.kind === "credentials" && (
          <form class="desktop-signin card" onSubmit={signIn}>
            <b>Sign in to the Mac's Screen Sharing</b>
            <div class="muted">{status.username ? "Your Mac account name (short name) and password." : "The VNC password set in Screen Sharing's settings."} It goes to macOS only. The app keeps it in memory to reconnect, never in storage.</div>
            {status.username && <input autoComplete="username" placeholder="Mac account name" value={user} autoCapitalize="off" autoCorrect="off" onInput={(e) => setUser((e.target as HTMLInputElement).value)} />}
            <input type="password" autoComplete="current-password" placeholder="Password" value={pass} onInput={(e) => setPass((e.target as HTMLInputElement).value)} />
            <button type="submit">Sign in</button>
          </form>
        )}
        {status.kind === "closed" && (
          <div class="overlay"><div>{status.reason}<div class="toolbar"><button onClick={() => setAttempt((n) => n + 1)}>Reconnect</button></div></div></div>
        )}
      </div>
      <div class="muted small">{control ? `Tap clicks, long press right-clicks, two fingers scroll on the Mac.${z > 1 ? " To move around, switch to View only." : ""}` : z > 1 ? "Drag to move around." : "Switch on Control to click and type."}</div>
    </div>
  );
}
