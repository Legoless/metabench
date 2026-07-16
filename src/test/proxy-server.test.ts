import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PROXY_SOURCE } from "../runner/proxy-source.js";

// The proxy tunnels CONNECT as a blind byte pipe. The regression these tests
// guard: once the tunnel is established, a later upstream error must NEVER write
// an HTTP 502 into the client socket — that injects raw bytes into a live
// TLS/WebSocket stream and corrupts it (how codex's wss://.../v1/responses
// streaming silently died). Before establishment, 502 IS the correct response.
//
// The real handler is exercised by running PROXY_SOURCE with injected fakes for
// net/http/fs, capturing the registered "connect" handler, and driving the
// socket lifecycle by hand — hermetic, no ports, no network.

interface FakeSocket extends EventEmitter {
  written: string[];
  destroyed: boolean;
  setKeepAlive(): void;
  setNoDelay(): void;
  write(chunk: unknown): boolean;
  pipe(dest: unknown): unknown;
  destroy(): void;
}

function makeSocket(): FakeSocket {
  const s = new EventEmitter() as FakeSocket;
  s.written = [];
  s.destroyed = false;
  s.setKeepAlive = () => {};
  s.setNoDelay = () => {};
  s.write = (chunk: unknown) => { s.written.push(String(chunk)); return true; };
  s.pipe = (dest: unknown) => dest;
  s.destroy = () => { s.destroyed = true; s.emit("close"); };
  return s;
}

interface Upstream { socket: FakeSocket; connectCb?: () => void }

interface Harness {
  connect(req: { url: string }, client: FakeSocket, head: Buffer): void;
  audits: string[];
  upstreams: Upstream[];
}

function loadProxy(allow: string): Harness {
  const audits: string[] = [];
  const upstreams: Upstream[] = [];
  const handlers: Record<string, (...a: unknown[]) => void> = {};

  const fakeNet = {
    connect(_opts: unknown, cb?: () => void): FakeSocket {
      const socket = makeSocket();
      upstreams.push({ socket, connectCb: cb });
      return socket;
    },
  };
  const fakeServer = {
    on(event: string, fn: (...a: unknown[]) => void) { handlers[event] = fn; return fakeServer; },
    listen(...args: unknown[]) { const cb = args.find((a) => typeof a === "function") as (() => void) | undefined; if (cb) cb(); return fakeServer; },
    close() {},
  };
  const fakeHttp = {
    createServer(_reqHandler: unknown) { return fakeServer; },
    request() { return makeSocket(); },
  };
  const fakeFs = { appendFileSync(_path: string, line: string) { audits.push(line.trim()); } };
  const fakeProcess = {
    env: { METABENCH_PROXY_ALLOW: allow, METABENCH_PROXY_PORT: "8888", METABENCH_PROXY_LOG: "audit.log" },
    on() {},
  };
  const fakeRequire = (m: string): unknown =>
    ({ http: fakeHttp, net: fakeNet, fs: fakeFs } as Record<string, unknown>)[m];

  const run = new Function("require", "process", "console", "URL", PROXY_SOURCE) as (
    require: unknown, process: unknown, console: unknown, url: unknown,
  ) => void;
  run(fakeRequire, fakeProcess, console, URL);

  return { connect: handlers.connect as Harness["connect"], audits, upstreams };
}

test("established tunnel: upstream reset tears down WITHOUT writing 502 into the stream", () => {
  const h = loadProxy("localhost");
  const client = makeSocket();
  h.connect({ url: "localhost:443" }, client, Buffer.alloc(0));

  const up = h.upstreams[0];
  assert.ok(up, "proxy dialed upstream for an allowed host");
  up.connectCb!(); // upstream connects -> "200 Connection Established" is sent
  assert.ok(client.written.join("").includes("200 Connection Established"));

  up.socket.emit("error", { code: "ECONNRESET" }); // idle stream reset mid-turn

  assert.ok(!client.written.join("").includes("502"), "no 502 bytes injected into the live tunnel");
  assert.ok(client.destroyed, "client tunnel torn down");
  assert.ok(h.audits.some((l) => l.includes("RESET") && l.includes("ECONNRESET")));
});

test("pre-connect failure: upstream error before establishment returns 502", () => {
  const h = loadProxy("localhost");
  const client = makeSocket();
  h.connect({ url: "localhost:443" }, client, Buffer.alloc(0));

  h.upstreams[0].socket.emit("error", { code: "ECONNREFUSED" }); // fails before connect cb

  assert.ok(client.written.join("").includes("502 Bad Gateway"), "502 is correct pre-establishment");
  assert.ok(h.audits.some((l) => l.includes("ERROR") && l.includes("ECONNREFUSED")));
});

test("disallowed host is denied with 403 and never dialed", () => {
  const h = loadProxy("localhost");
  const client = makeSocket();
  const credentialAuthority = "fake-exact-credential.invalid:443";
  h.connect({ url: credentialAuthority }, client, Buffer.alloc(0));

  assert.equal(h.upstreams.length, 0, "no upstream connection for a denied host");
  assert.ok(client.written.join("").includes("403 Forbidden"));
  assert.ok(h.audits.some((l) => l.includes("DENY") && l.includes("not-in-allowlist")));
  assert.equal(h.audits.join("\n").includes(credentialAuthority), false, "audit log must not persist authorities");
});
