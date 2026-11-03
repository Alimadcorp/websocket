const WebSocket = require("ws");
const express = require("express");
const http = require("http");

const port = 8392;
const LOG = false;
const app = express();
const server = http.createServer(app);

const channels = new Map();
const clients = new Map();
const channelState = new Map(); 

const wss = new WebSocket.Server({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  if (req.url === "/socket") {
    socket.destroy();
  } else {
    wss.handleUpgrade(req, socket, head, (ws) => handleClient(ws, req));
  }
});

function logEvent(...args) {
  if (LOG) console.log(new Date().toISOString(), "-", ...args);
}

function clientIP(req) {
  return (
    JSON.stringify(req.headers["x-forwarded-for"]) ||
    req.headers["x-forwarded-for"]?.split(",")[0].trim() ||
    req.socket.remoteAddress
  );
}

function ensureChan(name) {
  if (!channels.has(name)) channels.set(name, new Set());
  return channels.get(name);
}

function ensureChanState(name) {
  if (!channelState.has(name)) channelState.set(name, {});
  return channelState.get(name);
}

function parseChannels(chField) {
  if (!chField) return [];
  if (typeof chField === "string" && chField.trim().startsWith("[")) {
    try {
      return JSON.parse(chField);
    } catch {
      return [];
    }
  }
  return Array.isArray(chField) ? chField : [String(chField)];
}

function subscribe(ws, name) {
  ensureChan(name).add(ws);
  clients.get(ws).subscriptions.add(name);
}

function unsubscribe(ws, name) {
  const set = channels.get(name);
  if (!set) return;
  set.delete(ws);
  clients.get(ws).subscriptions.delete(name);
  if (!set.size) channels.delete(name);
}

function broadcast(fromWs, chNames, payload) {
  const sent = new Set();
  for (const ch of chNames) {
    const set = channels.get(ch);
    if (!set) continue;
    for (const ws of set) {
      if (ws.readyState !== WebSocket.OPEN || sent.has(ws) || ws === fromWs)
        continue;
      sent.add(ws);
      ws.send(
        JSON.stringify({
          type: "broadcast",
          from: clients.get(fromWs)?.ip,
          channel: ch,
          data: payload,
        }),
      );
    }
  }
}

function handleClient(ws, req) {
  const ip = clientIP(req);

  for (const [oldWs, oldInfo] of clients.entries()) {
    if (oldInfo.ip === ip) {
      logEvent("Closing duplicate connection for IP:", ip);
      oldWs.terminate();
      clients.delete(oldWs);
    }
  }

  clients.set(ws, { ip, subscriptions: new Set(), isAlive: true });
  logEvent("Connected:", ip);

  ws.on("pong", () => {
    const info = clients.get(ws);
    if (info) info.isAlive = true;
  });

  ws.on("message", (msgRaw) => {
    let m;
    try {
      m = JSON.parse(msgRaw.toString());
    } catch (e) {
      return ws.send(
        JSON.stringify({
          type: "error",
          reason: "invalid-json",
          received: msgRaw.toString(),
        }),
      );
    }
    const t = m.type;

    if (t === "ping")
      return ws.send(
        JSON.stringify({
          type: "pong",
          time: new Date().toISOString(),
          id: m.id,
        }),
      );
    if (t === "connect" || t === "subscribe") {
      parseChannels(m.channel).forEach((ch) => subscribe(ws, ch));
      return ws.send(
        JSON.stringify({
          type: "connected",
          subscribed: [...clients.get(ws).subscriptions],
        }),
      );
    }
    if (t === "unsubscribe") {
      parseChannels(m.channel).forEach((ch) => unsubscribe(ws, ch));
      return ws.send(
        JSON.stringify({
          type: "unsubscribed",
          subscribed: [...clients.get(ws).subscriptions],
        }),
      );
    }
    if (t === "unsubscribe.all") {
      [...clients.get(ws).subscriptions].forEach((ch) => unsubscribe(ws, ch));
      return ws.send(JSON.stringify({ type: "unsubscribed.all" }));
    }
    if (t === "broadcast") {
      const chs = parseChannels(m.channel);
      if (!chs.length)
        return ws.send(JSON.stringify({ type: "error", reason: "no-channel" }));
      broadcast(ws, chs, m.data);
      return;
    }
    if (t === "state") {
      const chs = parseChannels(m.channel);
      if (!chs.length)
        return ws.send(
          JSON.stringify({
            type: "error",
            reqId: m.reqId,
            reason: "no-channel",
          }),
        );

      let stateResult = null;
      for (const ch of chs) {
        const state = ensureChanState(ch);
        if (m.action === "add") {
          Object.assign(
            state,
            typeof m.data === "object" && !Array.isArray(m.data) ? m.data : {},
          );
        } else if (m.action === "remove") {
          (Array.isArray(m.data) ? m.data : []).forEach((k) => delete state[k]);
        }
        
        if (chs.length === 1) stateResult = state;
        else {
          if (!stateResult) stateResult = {};
          stateResult[ch] = state;
        }
      }
      return ws.send(
        JSON.stringify({
          type: "state",
          action: m.action,
          reqId: m.reqId,
          result: stateResult,
        }),
      );
    }
    ws.send(JSON.stringify({ type: "error", reason: "type-unknown" }));
  });

  ws.on("close", () => {
    const info = clients.get(ws);
    if (info) {
      [...info.subscriptions].forEach((ch) => unsubscribe(ws, ch));
      clients.delete(ws);
      logEvent("Disconnected:", ip);
    }
  });
  ws.on("error", (err) => logEvent("Error from", ip, err.message));

  ws.send(JSON.stringify({ type: "welcome", role: "client", ip }));
}

const interval = setInterval(() => {
  for (const [ws, info] of clients.entries()) {
    if (!info.isAlive) {
      logEvent("Terminating dead connection:", info.ip);
      ws.terminate();
      clients.delete(ws);
      continue;
    }
    info.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(port, () =>
  console.log("HTTP/WebSocket server listening on " + port),
);
