// Reverse proxy between cloudflared and bonezegei, used by `npm run online:linux`.
//
// cloudflared (Go) forwards WebSocket upgrades with Go's canonical header casing,
// `Sec-Websocket-Key`, but the Linux build of the Bonezegei http package matches
// `Sec-WebSocket-Key` case-sensitively and drops the connection. HTTP header names
// are case-insensitive (RFC 9110, section 5.1), so this proxy restores the casing
// the package expects on upgrades. Every other request passes through unchanged.
//
// Usage: node scripts/ws-header-proxy.js <listenPort> <targetPort>
const http = require("node:http");
const net = require("node:net");

const TARGET_HOST = "127.0.0.1";

// Returns a copy of a rawHeaders array with Sec-WebSocket-* names in their usual casing
function canonicalizeHeaderNames(rawHeaders) {
    return rawHeaders.map((value, index) => {
        // Odd indexes are values; only names are renamed
        if (index % 2 === 1) return value;
        const match = /^sec-websocket-(.+)$/i.exec(value);
        if (!match) return value;
        // Sec-WebSocket-Key, -Version, -Extensions, -Protocol: each later word capitalised
        const rest = match[1].split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
        return "Sec-WebSocket-" + rest.join("-");
    });
}

// Builds the HTTP/1.1 request head for an upgrade, with canonical header names
function upgradeHead(request) {
    const headers = canonicalizeHeaderNames(request.rawHeaders);
    const lines = [`${request.method} ${request.url} HTTP/1.1`];
    // rawHeaders is a flat [name, value, name, value, ...] list
    for (let i = 0; i < headers.length; i += 2) lines.push(`${headers[i]}: ${headers[i + 1]}`);
    return lines.join("\r\n") + "\r\n\r\n";
}

// Forwards a WebSocket upgrade as raw bytes, then pipes both directions
function forwardUpgrade(targetPort, request, clientSocket, head) {
    const originSocket = net.connect(targetPort, TARGET_HOST, () => {
        originSocket.write(upgradeHead(request));
        // Bytes the client sent after its request head belong to the WebSocket stream
        if (head.length > 0) originSocket.write(head);
        originSocket.pipe(clientSocket);
        clientSocket.pipe(originSocket);
    });
    // Either side failing or closing ends both, so no half-open socket is left behind
    originSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => originSocket.destroy());
    originSocket.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => originSocket.destroy());
}

// Forwards a plain HTTP request with its original header casing and streams the reply back
function forwardRequest(targetPort, request, response) {
    const upstream = http.request({
        host: TARGET_HOST,
        port: targetPort,
        method: request.method,
        path: request.url,
        headers: request.rawHeaders
    }, originResponse => {
        response.writeHead(originResponse.statusCode, originResponse.statusMessage, originResponse.rawHeaders);
        originResponse.pipe(response);
    });
    upstream.on("error", () => {
        // Origin down or reset: answer 502 if nothing was sent yet
        if (response.headersSent) {
            response.destroy();
            return;
        }
        response.writeHead(502, { "Content-Type": "text/plain" });
        response.end("Bad gateway: the app server is not answering.");
    });
    request.pipe(upstream);
}

// Creates the proxy server; call .listen() on it
function createProxy(targetPort) {
    const server = http.createServer((request, response) => forwardRequest(targetPort, request, response));
    server.on("upgrade", (request, socket, head) => forwardUpgrade(targetPort, request, socket, head));
    return server;
}

// Reads a TCP port argument, exiting with a usage message if it isn't one
function parsePort(text) {
    const port = Number(text);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        console.error("Usage: node scripts/ws-header-proxy.js <listenPort> <targetPort>");
        process.exit(2);
    }
    return port;
}

// Run as a program: listen on localhost only, since cloudflared connects locally
if (require.main === module) {
    const listenPort = parsePort(process.argv[2]);
    const targetPort = parsePort(process.argv[3]);
    createProxy(targetPort).listen(listenPort, TARGET_HOST);
}

module.exports = { canonicalizeHeaderNames, createProxy };
