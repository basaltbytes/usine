// A logging forward proxy for the build probes. It writes one JSON line per
// CONNECT tunnel or plain HTTP request to the log file, and either allows every
// destination or only those of an allowlist in the format of
// infra/hetzner/gateway/egress-allowlist: `host` or `*.domain`, optionally with
// `:port`; without a port a rule permits 443 and 80; an IP literal is refused.
// It doesn't check the TLS ClientHello or the resolved address, which the
// gateway's proxy does.
//   node proxy.mjs <port> <log file> [allowlist file]
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";

const [port, logFile, allowlistFile] = process.argv.slice(2);
const rules =
  allowlistFile === undefined
    ? undefined
    : readFileSync(allowlistFile, "utf8")
        .split("\n")
        .map((line) => line.replace(/#.*/u, "").trim())
        .filter((line) => line.length > 0)
        .map((line) => {
          const [, wildcard, host, rulePort] = /^(\*\.)?([^:]+)(?::(\d+))?$/u.exec(line);
          return {
            host: host.toLowerCase(),
            subdomains: wildcard !== undefined,
            ports: rulePort === undefined ? [443, 80] : [Number(rulePort)],
          };
        });

const decide = (host, destinationPort) => {
  if (rules === undefined) return "allowed";
  const name = host.toLowerCase().replace(/\.$/u, "");
  if (net.isIP(name) !== 0) return "address-literal";
  const covering = rules.filter((rule) =>
    rule.subdomains ? name.endsWith(`.${rule.host}`) : name === rule.host,
  );
  if (covering.length === 0) return "host-not-allowed";
  return covering.some((rule) => rule.ports.includes(destinationPort))
    ? "allowed"
    : "port-not-allowed";
};

const log = (entry) =>
  appendFileSync(logFile, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);

const server = http.createServer((request, response) => {
  // A plain HTTP request in absolute form, such as apt's.
  let url;
  try {
    url = new URL(request.url);
  } catch {
    response.writeHead(400).end();
    return;
  }
  const destinationPort = Number(url.port || 80);
  const decision = decide(url.hostname, destinationPort);
  log({ kind: "http", host: url.hostname, port: destinationPort, decision, client: request.socket.remoteAddress });
  if (decision !== "allowed") {
    response.writeHead(403, { "content-type": "text/plain" }).end(`refused: ${decision}\n`);
    return;
  }
  const headers = { ...request.headers };
  delete headers["proxy-connection"];
  const upstream = http.request(
    { host: url.hostname, port: destinationPort, method: request.method, path: url.pathname + url.search, headers },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  upstream.on("error", () => response.writeHead(502).end());
  request.pipe(upstream);
});

server.on("connect", (request, socket, head) => {
  const [host, portText] = request.url.split(/:(?=\d+$)/u);
  const destinationPort = Number(portText);
  const decision = decide(host, destinationPort);
  log({ kind: "connect", host, port: destinationPort, decision, client: socket.remoteAddress });
  if (decision !== "allowed") {
    socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nrefused: ${decision}\n`);
    return;
  }
  const upstream = net.connect(destinationPort, host, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});

server.listen(Number(port), "0.0.0.0", () => console.log(`proxy listening on ${port}`));
