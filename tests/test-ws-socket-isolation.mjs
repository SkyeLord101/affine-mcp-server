#!/usr/bin/env node
// Regression: workspace sockets are per tool call, so connections must be
// isolated and must never be transparently replaced. The server tracks
// space:join per connection: when socket.io-client auto-reconnected a dropped
// connection, the join state was gone and every later emit failed with
// "You should join in Space ... before broadcasting messages." Reconnection
// is therefore disabled — a dropped connection fails the call fast instead.
// Runs offline against an in-process fake AFFiNE socket server.

import "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import { createServer } from "node:http";

import { WebSocketServer } from "ws";

process.env.AFFINE_WS_CONNECT_TIMEOUT_MS = "2000";
process.env.AFFINE_WS_ACK_TIMEOUT_MS = "2000";

const { connectWorkspaceSocket, joinWorkspace, loadDoc } = await import("../dist/ws.js");

const WORKSPACE_ID = "ws-isolation";

// Fake AFFiNE sync server: tracks join state PER CONNECTION, like the real
// server, and rejects space:load-doc from connections that have not joined.
async function startFakeAffineSocketServer() {
  const seen = { connections: 0 };
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", socket => {
    seen.connections += 1;
    const joined = new Set();
    socket.send(`0${JSON.stringify({ sid: "e", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1e6 })}`);
    socket.on("message", message => {
      const packet = String(message);
      if (packet === "2") return socket.send("3");
      if (packet.startsWith("40")) return socket.send(`40${JSON.stringify({ sid: "s" })}`);
      if (!packet.startsWith("42")) return;
      const start = packet.indexOf("[");
      const ackId = packet.slice(2, start);
      const [event, payload = {}] = JSON.parse(packet.slice(start));
      if (event === "space:join") {
        joined.add(payload.spaceId);
        return socket.send(`43${ackId}[]`);
      }
      if (event === "space:load-doc") {
        if (!joined.has(payload.spaceId)) {
          return socket.send(`43${ackId}${JSON.stringify([{
            error: { name: "NOT_IN_SPACE", message: `You should join in Space ${payload.spaceId} before broadcasting messages.` },
          }])}`);
        }
        return socket.send(`43${ackId}${JSON.stringify([{ data: {} }])}`);
      }
    });
  });
  await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
  const port = http.address().port;
  return {
    seen,
    wsUrl: `ws://127.0.0.1:${port}`,
    dropAll() {
      for (const client of wss.clients) client.terminate();
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => http.close(resolve));
    },
  };
}

const server = await startFakeAffineSocketServer();
try {
  // 1. Concurrent connects return distinct sockets over distinct connections.
  const [a, b] = await Promise.all([
    connectWorkspaceSocket(server.wsUrl),
    connectWorkspaceSocket(server.wsUrl),
  ]);
  try {
    assert.notEqual(a, b, "concurrent connectWorkspaceSocket calls returned the same multiplexed socket");
    assert.equal(server.seen.connections, 2, "both sockets must open their own underlying connection");

    // 2. One call finishing (join + disconnect) must not break another
    //    in-flight call's joined socket.
    await Promise.all([joinWorkspace(a, WORKSPACE_ID), joinWorkspace(b, WORKSPACE_ID)]);
    a.disconnect();
    const result = await loadDoc(b, WORKSPACE_ID, "doc-1");
    assert.deepEqual(result, {}, "joined socket must keep working after a sibling call disconnects");
    assert.equal(b.connected, true, "sibling disconnect must not disconnect this socket");
  } finally {
    a.disconnect();
    b.disconnect();
  }

  // 3. The tool-call lifecycle (connect, join, load, disconnect) survives
  //    running concurrently with itself.
  const toolCall = async () => {
    const socket = await connectWorkspaceSocket(server.wsUrl);
    try {
      await joinWorkspace(socket, WORKSPACE_ID);
      return await loadDoc(socket, WORKSPACE_ID, "doc-2");
    } finally {
      socket.disconnect();
    }
  };
  const results = await Promise.all([toolCall(), toolCall(), toolCall()]);
  for (const result of results) assert.deepEqual(result, {});

  // 4. A server-side drop must NOT auto-reconnect: the join state died with
  //    the connection, so a reconnected socket would only produce
  //    "You should join in Space ..." errors on every emit.
  const victim = await connectWorkspaceSocket(server.wsUrl);
  try {
    await joinWorkspace(victim, WORKSPACE_ID);
    const connectionsBeforeDrop = server.seen.connections;
    const disconnected = new Promise(resolve => victim.once("disconnect", resolve));
    server.dropAll();
    await disconnected;
    await new Promise(resolve => setTimeout(resolve, 1500)); // reconnect delay would have fired
    assert.equal(victim.connected, false, "dropped per-call socket must not reconnect");
    assert.equal(server.seen.connections, connectionsBeforeDrop, "no new connection may be opened after a drop");
    await assert.rejects(
      loadDoc(victim, WORKSPACE_ID, "doc-3"),
      /space:load-doc timeout/,
      "an emit after a drop must fail by timeout, not reach the server joinless",
    );
  } finally {
    victim.disconnect();
  }

  console.log("ws socket isolation: ok");
} finally {
  await server.close();
}
