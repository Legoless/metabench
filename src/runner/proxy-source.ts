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

function audit(decision, target) {
  if (!LOG) return;
  try { fs.appendFileSync(LOG, new Date().toISOString() + " " + decision + " " + target + "\n"); } catch (e) { /* best effort */ }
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
  if (!dec.allowed) { audit("DENY", u.host + " (" + dec.reason + ")"); res.writeHead(403); return res.end("forbidden by metabench egress policy"); }
  audit("ALLOW", u.host);
  var up = http.request(
    { host: dec.host, port: dec.port, method: req.method, path: u.pathname + u.search, headers: req.headers },
    function (r) { res.writeHead(r.statusCode || 502, r.headers); r.pipe(res); }
  );
  up.on("error", function () { try { res.writeHead(502); res.end(); } catch (e) {} });
  req.pipe(up);
});

// HTTPS via CONNECT host:port — blind byte pipe after the allowlist check.
server.on("connect", function (req, clientSocket, head) {
  clientSocket.on("error", function () {});
  var dec = checkConnect(req.url, ALLOW);
  if (!dec.allowed) { audit("DENY", req.url + " (" + dec.reason + ")"); return safeEnd(clientSocket, "HTTP/1.1 403 Forbidden\r\n\r\n"); }
  audit("ALLOW", req.url);
  var upstream = net.connect(dec.port, dec.host, function () {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on("error", function () { safeEnd(clientSocket, "HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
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
