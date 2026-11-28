const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { canonicalizeHeaderNames, createProxy } = require("./ws-header-proxy.js");

// Listens on a free port and resolves with it
function listen(server) {
    return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

// Closes servers without waiting for idle keep-alive connections
function closeAll(...servers) {
    for (const server of servers) {
        server.close();
        server.closeAllConnections?.();
    }
}

// Sends raw bytes to a port and resolves with everything received until `until` matches
function rawExchange(port, text, until) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => socket.write(text));
        let received = "";
        socket.on("data", chunk => {
            received += chunk.toString("latin1");
            if (until.test(received)) {
                socket.destroy();
                resolve(received);
            }
        });
        socket.on("error", reject);
    });
}

test("canonicalizeHeaderNames restores Sec-WebSocket-* casing only", () => {
    const raw = ["Host", "a.example", "Sec-Websocket-Key", "k", "sec-websocket-version", "13", "Origin", "https://a.example"];
    assert.deepEqual(canonicalizeHeaderNames(raw),
        ["Host", "a.example", "Sec-WebSocket-Key", "k", "Sec-WebSocket-Version", "13", "Origin", "https://a.example"]);
    assert.deepEqual(raw[2], "Sec-Websocket-Key"); // input not mutated
});

test("upgrade requests reach the origin with canonical Sec-WebSocket-* names and stay piped", async () => {
    let originHead = "";
    // Fake origin: records the request head, answers 101, then echoes the bytes after the head
    const origin = net.createServer(socket => {
        let buffered = "";
        let upgraded = false;
        socket.on("data", chunk => {
            // After the 101, everything is stream data to echo
            if (upgraded) {
                socket.write(chunk);
                return;
            }
            buffered += chunk.toString("latin1");
            const end = buffered.indexOf("\r\n\r\n");
            if (end === -1) return;
            originHead = buffered.slice(0, end + 4);
            upgraded = true;
            socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
            socket.write(buffered.slice(end + 4), "latin1");
        });
    });
    const originPort = await listen(origin);
    const proxy = createProxy(originPort);
    const proxyPort = await listen(proxy);
    try {
        const reply = await rawExchange(proxyPort,
            "GET /signal HTTP/1.1\r\nHost: a.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
            "Sec-Websocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-Websocket-Version: 13\r\nOrigin: https://a.example\r\n\r\nPING",
            /PING$/);
        assert.match(reply, /^HTTP\/1\.1 101 /);
        assert.match(originHead, /^GET \/signal HTTP\/1\.1\r\n/);
        assert.match(originHead, /\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n/);
        assert.match(originHead, /\r\nSec-WebSocket-Version: 13\r\n/);
        assert.match(originHead, /\r\nOrigin: https:\/\/a\.example\r\n/);
    } finally {
        closeAll(proxy, origin);
    }
});

test("plain requests pass through with status, headers and body", async () => {
    // Fake origin: a redirect with a cookie, like the OAuth callback
    const origin = http.createServer((request, response) => {
        let body = "";
        request.on("data", chunk => { body += chunk; });
        request.on("end", () => {
            response.writeHead(302, { "Set-Cookie": "bsl_session=abc; Path=/", Location: "/", "X-Echo": request.headers.origin || "" });
            response.end(`${request.method} ${request.url} ${body}`);
        });
    });
    const originPort = await listen(origin);
    const proxy = createProxy(originPort);
    const proxyPort = await listen(proxy);
    try {
        const response = await fetch(`http://127.0.0.1:${proxyPort}/logout?x=1`, {
            method: "POST", body: "hello", redirect: "manual", headers: { Origin: "https://a.example" }
        });
        assert.equal(response.status, 302);
        assert.equal(response.headers.get("set-cookie"), "bsl_session=abc; Path=/");
        assert.equal(response.headers.get("x-echo"), "https://a.example");
        assert.equal(await response.text(), "POST /logout?x=1 hello");
    } finally {
        closeAll(proxy, origin);
    }
});

test("plain requests get 502 when the origin is down", async () => {
    const probe = net.createServer();
    const deadPort = await listen(probe);
    probe.close();
    const proxy = createProxy(deadPort);
    const proxyPort = await listen(proxy);
    try {
        const response = await fetch(`http://127.0.0.1:${proxyPort}/`);
        assert.equal(response.status, 502);
    } finally {
        closeAll(proxy);
    }
});
