import { MATCHER_SOURCE } from "./proxy-allowlist.js";

// The forward-proxy server. Dependency-free CommonJS run as `node /proxy/proxy.js`
// inside a node:22-slim container (no npm install, no custom image). It tunnels
// CONNECT (end-to-end TLS, no MITM) and proxies absolute-form plain HTTP, both
// gated by the shared `checkConnect` allowlist (default-deny), and appends every
// ALLOW/DENY decision to an audit log mounted on the host. Crash-safety: an
// `error` handler on every socket (an unhandled socket error would kill the
// proxy and fail the run closed), plus a live-socket set destroyed on shutdown.
const SERVER_SOURCE = String.raw`
"use strict";
var http = require("http");
var net = require("net");
var fs = require("fs");

var ALLOW = (process.env.METABENCH_PROXY_ALLOW || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
var PORT = parseInt(process.env.METABENCH_PROXY_PORT || "8888", 10);
var LOG = process.env.METABENCH_PROXY_LOG || "";
var live = new Set();

function audit(decision, detail) {
  if (!LOG) return;
  // Never persist request authorities. An agent controls them and could embed an
  // exact credential value in a hostname; decision/reason is sufficient for the
  // audit trail and proxy_denied count.
  try { fs.appendFileSync(LOG, new Date().toISOString() + " " + decision + (detail ? " " + detail : "") + "\n"); } catch (e) { /* best effort */ }
}
function rememberSocket(sock) { live.add(sock); sock.on("close", function () { live.delete(sock); }); }
function safeEnd(sock, msg) { try { sock.write(msg); } catch (e) {} try { sock.destroy(); } catch (e) {} }

// Absolute-form plain HTTP (GET http://host/path). Rare here (most traffic is
// HTTPS via CONNECT) but registries occasionally redirect over plain HTTP.
var server = http.createServer(function (req, res) {
  var u;
  try { u = new URL(req.url); } catch (e) { res.writeHead(400); return res.end("bad request"); }
  var authority = u.host.indexOf(":") >= 0 ? u.host : u.hostname + ":80";
  var dec = checkConnect(authority, ALLOW);
  if (!dec.allowed) { audit("DENY", dec.reason); res.writeHead(403); return res.end("forbidden by metabench egress policy"); }
  audit("ALLOW", "");
  var up = http.request(
    { host: dec.host, port: dec.port, method: req.method, path: u.pathname + u.search, headers: req.headers },
    function (r) { res.writeHead(r.statusCode || 502, r.headers); r.pipe(res); }
  );
  up.on("error", function () { try { res.writeHead(502); res.end(); } catch (e) {} });
  req.pipe(up);
});

// HTTPS via CONNECT host:port — blind byte pipe after the allowlist check.
// Long-lived tunnels (e.g. codex's wss://.../v1/responses streaming) must survive
// a whole turn. Two things matter: keepalive so an idle stream is not dropped, and
// — critically — once the tunnel is established we must NEVER write an HTTP 502 into
// it on a later upstream error. That injects raw "HTTP/1.1 502" bytes into an active
// TLS/WebSocket stream and corrupts it (the client sees "stream disconnected"). The
// 502 is a valid response only BEFORE "200 Connection Established" is sent, so gate
// it on the established flag; after that an upstream error just tears the tunnel down.
server.on("connect", function (req, clientSocket, head) {
  clientSocket.on("error", function () {});
  var dec = checkConnect(req.url, ALLOW);
  if (!dec.allowed) { audit("DENY", dec.reason); return safeEnd(clientSocket, "HTTP/1.1 403 Forbidden\r\n\r\n"); }
  audit("ALLOW", "");
  var established = false;
  var upstream = net.connect({ port: dec.port, host: dec.host, autoSelectFamily: true }, function () {
    established = true;
    upstream.setKeepAlive(true, 30000);
    upstream.setNoDelay(true);
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on("error", function (e) {
    var code = (e && (e.code || e.message)) || "unknown";
    if (established) { audit("RESET", code); try { clientSocket.destroy(); } catch (_) {} }
    else { audit("ERROR", code); safeEnd(clientSocket, "HTTP/1.1 502 Bad Gateway\r\n\r\n"); }
  });
  rememberSocket(clientSocket);
  rememberSocket(upstream);
});

server.on("clientError", function (e, sock) { try { sock.end("HTTP/1.1 400 Bad Request\r\n\r\n"); } catch (_) {} });
server.on("error", function (e) { console.error("metabench-proxy error: " + (e && e.message)); process.exit(1); });

function shutdown() {
  for (var s of live) { try { s.destroy(); } catch (e) {} }
  try { server.close(); } catch (e) {}
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, "0.0.0.0", function () { console.log("metabench-proxy listening " + PORT); });
`;

// One source of truth for the allowlist matcher: the proxy validates with the
// exact `checkConnect` the host-side tests exercise (proxy-allowlist.ts).
export const PROXY_SOURCE = `${MATCHER_SOURCE}\n${SERVER_SOURCE}`;
