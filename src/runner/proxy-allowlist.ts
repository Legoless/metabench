// The egress proxy's CONNECT/host allowlist matcher. It is parser-differential
// hardened (the bypass class that hostname allowlists are famous for): it
// validates AND connects to the SAME canonicalized host, rejects userinfo /
// control chars / IP literals / unbracketed IPv6, and matches wildcards
// label-wise (NOT endsWith, which would allow `evilexample.com` for
// `example.com`).
//
// The logic lives ONCE, as a JS source string, so the copy that runs inside the
// proxy container (proxy-source.ts) and the copy exercised by the host-side unit
// tests are byte-identical — there is no second implementation to drift. The host
// side materializes it via `new Function`; the container embeds the same string.

export interface ConnectDecision {
  allowed: boolean;
  host: string; // canonicalized host to dial (valid when allowed)
  port: number | null;
  reason: string;
}

// Self-contained JS (no imports; uses only the `URL` global). Appended verbatim
// into the proxy bundle and eval'd here. Keep it ES5-ish and dependency-free.
export const MATCHER_SOURCE = String.raw`
function checkConnect(authority, allow) {
  function deny(host, port, reason) { return { allowed: false, host: host, port: port, reason: reason }; }
  if (typeof authority !== "string" || authority.length === 0) return deny("", null, "empty");
  for (var i = 0; i < authority.length; i++) {
    var cc = authority.charCodeAt(i);
    if (cc <= 0x20 || cc === 0x7f) return deny(authority, null, "control-char");
  }
  if (authority.indexOf("@") >= 0) return deny(authority, null, "userinfo");
  var host, portStr, bracketed = false;
  if (authority.charAt(0) === "[") {
    var end = authority.indexOf("]");
    if (end < 0) return deny(authority, null, "bad-ipv6");
    host = authority.slice(1, end);
    var rest = authority.slice(end + 1);
    if (rest.charAt(0) !== ":") return deny(host, null, "no-port");
    portStr = rest.slice(1);
    bracketed = true;
  } else {
    var idx = authority.lastIndexOf(":");
    if (idx < 0) return deny(authority, null, "no-port");
    host = authority.slice(0, idx);
    portStr = authority.slice(idx + 1);
    if (host.indexOf(":") >= 0) return deny(host, null, "ambiguous-ipv6");
  }
  if (!/^[0-9]{1,5}$/.test(portStr)) return deny(host, null, "bad-port");
  var port = parseInt(portStr, 10);
  if (port < 1 || port > 65535) return deny(host, port, "bad-port");
  if (port !== 80 && port !== 443) return deny(host, port, "port-not-allowed");
  if (host.length === 0 || host.charAt(host.length - 1) === ".") return deny(host, port, "empty-or-trailing-dot");
  if (bracketed || _isIpLiteral(host)) return deny(host, port, "ip-literal");
  var canon;
  try { canon = new URL("http://" + host).hostname; } catch (e) { return deny(host, port, "unparseable"); }
  if (!canon || !/^[a-z0-9.-]+$/.test(canon)) return deny(host, port, "bad-host");
  if (canon.charAt(0) === "." || canon.charAt(canon.length - 1) === "." || canon.indexOf("..") >= 0) return deny(canon, port, "bad-host");
  if (_isIpLiteral(canon)) return deny(canon, port, "ip-literal");
  if (_hostMatches(canon, allow)) return { allowed: true, host: canon, port: port, reason: "allow" };
  return { allowed: false, host: canon, port: port, reason: "not-in-allowlist" };
}
function _isIpLiteral(h) {
  if (/^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(h)) {
    var p = h.split(".");
    for (var i = 0; i < 4; i++) if (parseInt(p[i], 10) > 255) return false;
    return true;
  }
  return h.indexOf(":") >= 0; // bare IPv6
}
function _labelsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function _hostMatches(host, allow) {
  if (!allow || !allow.length) return false;
  var hl = host.split(".");
  for (var k = 0; k < allow.length; k++) {
    var pat = String(allow[k] == null ? "" : allow[k]).trim().toLowerCase();
    if (!pat) continue;
    if (pat.charAt(0) === "*" && pat.charAt(1) === ".") {
      var suf = pat.slice(2).split(".");
      if (hl.length > suf.length && _labelsEqual(hl.slice(hl.length - suf.length), suf)) return true;
    } else if (_labelsEqual(hl, pat.split("."))) {
      return true;
    }
  }
  return false;
}
`;

// Materialize the embedded matcher for host-side use (tests, and any caller that
// wants to pre-validate). Exactly the function the proxy runs.
const matcher = new Function(`${MATCHER_SOURCE}\nreturn checkConnect;`)() as (
  authority: string,
  allow: string[],
) => ConnectDecision;

export function checkConnect(authority: string, allow: string[]): ConnectDecision {
  return matcher(authority, allow);
}
