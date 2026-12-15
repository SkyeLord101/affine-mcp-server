#!/usr/bin/env node
// Regression: list_workspace_tree treats doc links as children, and real
// workspaces contain link cycles (docs linking themselves or each other).
// Without a path guard the recursion multiplied every cycle at every depth
// level — one workspace produced 17k nodes from 3.4k docs at the default
// depth and segfaulted the server (exit 139) at higher depths. With the
// guard, a doc never appears inside its own subtree and a fully cyclic
// workspace still returns a non-empty tree.
// Runs offline against an in-process fake AFFiNE.

import "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import { createServer } from "node:http";

import * as Y from "yjs";
import { WebSocketServer } from "ws";

process.env.AFFINE_WS_CONNECT_TIMEOUT_MS = "2000";
process.env.AFFINE_WS_ACK_TIMEOUT_MS = "2000";

const { registerDocTools } = await import("../dist/tools/docs.js");

const WS_ID = "ws-cycles";

function encodeWorkspaceRoot(pages) {
  const doc = new Y.Doc();
  const list = new Y.Array();
  for (const page of pages) {
    const entry = new Y.Map();
    entry.set("id", page.id);
    entry.set("title", page.title);
    entry.set("createDate", 1);
    if (page.trash) entry.set("trash", true);
    list.push([entry]);
  }
  doc.getMap("meta").set("pages", list);
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
}

function encodeDocWithLinks(linkedIds) {
  const doc = new Y.Doc();
  const blocks = doc.getMap("blocks");
  const page = new Y.Map();
  page.set("sys:flavour", "affine:page");
  page.set("sys:id", "page-block");
  page.set("sys:children", Y.Array.from(linkedIds.map((_, i) => `link-${i}`)));
  blocks.set("page-block", page);
  linkedIds.forEach((pageId, i) => {
    const link = new Y.Map();
    link.set("sys:flavour", "affine:embed-linked-doc");
    link.set("sys:id", `link-${i}`);
    link.set("prop:pageId", pageId);
    link.set("sys:children", new Y.Array());
    blocks.set(`link-${i}`, link);
  });
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
}

async function startFakeAffine(snapshots) {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", socket => {
    socket.send(`0${JSON.stringify({ sid: "e", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1e6 })}`);
    socket.on("message", message => {
      const packet = String(message);
      if (packet === "2") return socket.send("3");
      if (packet.startsWith("40")) return socket.send(`40${JSON.stringify({ sid: "s" })}`);
      if (!packet.startsWith("42")) return;
      const start = packet.indexOf("[");
      const ackId = packet.slice(2, start);
      const [event, payload = {}] = JSON.parse(packet.slice(start));
      if (event === "space:join") return socket.send(`43${ackId}[]`);
      if (event === "space:load-doc") {
        const snap = snapshots.get(payload.docId);
        socket.send(`43${ackId}${JSON.stringify([{ data: snap === undefined ? {} : { missing: snap } }])}`);
      }
    });
  });
  await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
  const port = http.address().port;
  return {
    endpoint: `http://127.0.0.1:${port}/graphql`,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => http.close(resolve));
    },
  };
}

function makeGql(endpoint) {
  return {
    endpoint,
    baseUrl: new URL(endpoint).origin,
    async getConnectionAuth() {
      return { endpoint, cookie: "", bearer: "token", headers: {} };
    },
    async request() {
      return { currentUser: { id: "agent-user" } };
    },
  };
}

function registry() {
  const tools = new Map();
  return { tools, registerTool: (name, _def, handler) => tools.set(name, handler) };
}

const parse = result => JSON.parse(result.content[0].text);

function walk(nodes, onNode, ancestors = []) {
  for (const node of nodes) {
    onNode(node, ancestors);
    walk(node.children, onNode, [...ancestors, node.docId]);
  }
}

// A links to itself, B, C and the trashed doc T; B and C link back to A.
// Every live doc is some doc's child, so there is no parentless root at all.
const snapshots = new Map([
  [WS_ID, encodeWorkspaceRoot([
    { id: "A", title: "Self linker" },
    { id: "B", title: "Cycle partner" },
    { id: "C", title: "Also links A" },
    { id: "T", title: "Trashed doc", trash: true },
  ])],
  ["A", encodeDocWithLinks(["A", "B", "C", "T"])],
  ["B", encodeDocWithLinks(["A"])],
  ["C", encodeDocWithLinks(["A"])],
]);

const fake = await startFakeAffine(snapshots);
try {
  const reg = registry();
  registerDocTools(reg, makeGql(fake.endpoint), { workspaceId: WS_ID });

  // Max depth must terminate quickly and stay small despite the cycles.
  const tree = parse(await reg.tools.get("list_workspace_tree")({ workspaceId: WS_ID, depth: 20 }));

  // Cyclic-only workspaces still return a tree (every page as a root).
  assert.equal(tree.rootCount, 3, "fully cyclic workspace must fall back to all pages as roots");

  assert.equal(tree.truncated, false, "small workspace must not hit the node cap");

  let nodeCount = 0;
  const expandedDocs = [];
  walk(tree.tree, (node, ancestors) => {
    nodeCount += 1;
    if (node.seen) {
      assert.equal(node.children.length, 0, "a seen reference must be a leaf");
    } else {
      assert.ok(
        !ancestors.includes(node.docId),
        `doc ${node.docId} expanded inside its own subtree (path: ${ancestors.join(" -> ")})`,
      );
      expandedDocs.push(node.docId);
    }
  });
  // Spanning tree: every doc's children are expanded exactly once, and the
  // trashed doc is excluded by default.
  assert.deepEqual(expandedDocs.slice().sort(), ["A", "B", "C"], "each doc expanded exactly once");
  assert.equal(tree.trashedExcluded, 1, "trashed doc counted as excluded");
  // 3 expanded docs + a handful of seen leaf references.
  assert.ok(nodeCount <= 9, `expected a small deduplicated tree, got ${nodeCount} nodes`);

  // includeTrash: true brings the trashed doc back as A's child.
  const withTrash = parse(await reg.tools.get("list_workspace_tree")({ workspaceId: WS_ID, depth: 20, includeTrash: true }));
  assert.equal(withTrash.trashedExcluded, 0);
  const trashedExpanded = [];
  walk(withTrash.tree, node => { if (node.docId === "T" && !node.seen) trashedExpanded.push(node); });
  assert.equal(trashedExpanded.length, 1, "trashed doc expanded once with includeTrash");
  assert.equal(trashedExpanded[0].inTrash, true, "trashed doc keeps its inTrash flag");

  console.log("workspace tree cycles: ok");
} finally {
  await fake.close();
}
