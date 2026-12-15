#!/usr/bin/env node
// Regression: tool responses link to the human-facing AFFiNE origin
// (AFFINE_PUBLIC_URL) while GraphQL, WebSocket and sign-in traffic keep using
// AFFINE_BASE_URL. Runs offline against an in-process fake AFFiNE.

import "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as Y from "yjs";
import { WebSocketServer } from "ws";

process.env.AFFINE_WS_CONNECT_TIMEOUT_MS = "2000";
process.env.AFFINE_WS_ACK_TIMEOUT_MS = "2000";
// Keep loadConfig away from any real saved config.
process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "affine-links-"));

const { affineDocUrl, affineLinkBaseUrl, affineWorkspaceUrl, validateAffinePublicUrl } = await import("../dist/affineLinks.js");
const { GraphQLClient } = await import("../dist/graphqlClient.js");
const { registerDocTools } = await import("../dist/tools/docs.js");
const { registerWorkspaceTools } = await import("../dist/tools/workspaces.js");
const { wsUrlFromGraphQLEndpoint } = await import("../dist/ws.js");
const { loadConfig } = await import("../dist/config.js");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERNAL = "http://affine.affine.svc.cluster.local";
const PUBLIC = "https://affine.example.com";
const WS_ID = "00000000-0000-4000-8000-000000000001";

function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function parse(result) {
  assert.notEqual(result?.isError, true, `tool error: ${result?.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

function collectUrls(value, out = []) {
  if (Array.isArray(value)) value.forEach(item => collectUrls(item, out));
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      if (key === "url" && typeof inner === "string") out.push(inner);
      else collectUrls(inner, out);
    }
  }
  return out;
}

// ---------------------------------------------------------------- unit level

function testValidation() {
  // Valid external HTTPS origin; trailing slashes normalised; host lower-cased.
  assert.equal(validateAffinePublicUrl(`${PUBLIC}/`), PUBLIC);
  assert.equal(validateAffinePublicUrl("https://Affine.Example.com///"), PUBLIC);
  // Base path: kept, trailing slashes removed.
  assert.equal(validateAffinePublicUrl("https://home.example/affine/"), "https://home.example/affine");
  // Loopback development exception.
  assert.equal(validateAffinePublicUrl("http://localhost:3010/"), "http://localhost:3010");
  assert.equal(validateAffinePublicUrl("http://127.0.0.1:3010"), "http://127.0.0.1:3010");
  // Rejections.
  assert.throws(() => validateAffinePublicUrl("not a url"), /not a valid URL/);
  assert.throws(() => validateAffinePublicUrl("ftp://notes.example"), /must use https/);
  assert.throws(() => validateAffinePublicUrl(INTERNAL), /HTTPS for non-loopback/);
  assert.throws(() => validateAffinePublicUrl("https://u:p@notes.example"), /embedded credentials/);
  assert.throws(() => validateAffinePublicUrl("https://notes.example/?a=1"), /query string or fragment/);
  assert.throws(() => validateAffinePublicUrl("https://notes.example/?"), /query string or fragment/);
  assert.throws(() => validateAffinePublicUrl("https://notes.example/#x"), /query string or fragment/);
}

function testLinkBaseAndShape() {
  withEnv({ AFFINE_BASE_URL: undefined, AFFINE_PUBLIC_URL: undefined }, () => {
    const endpoint = `${INTERNAL}/graphql`;
    // Absent: previous behaviour (configured base URL, then endpoint origin).
    assert.equal(affineLinkBaseUrl(endpoint, { baseUrl: INTERNAL }), INTERNAL);
    assert.equal(affineLinkBaseUrl(endpoint), INTERNAL);
    assert.equal(affineLinkBaseUrl(endpoint, { baseUrl: INTERNAL, linkBaseUrl: `${PUBLIC}/` }), PUBLIC);
  });
  withEnv({ AFFINE_PUBLIC_URL: "https://ignored.example" }, () => {
    // No ambient reads: only the validated config value counts.
    assert.equal(affineLinkBaseUrl(`${INTERNAL}/graphql`, { baseUrl: INTERNAL }), INTERNAL);
  });
  assert.equal(affineWorkspaceUrl(`${PUBLIC}/`, WS_ID), `${PUBLIC}/workspace/${WS_ID}`);
  assert.equal(affineDocUrl(PUBLIC, WS_ID, "docExample01"), `${PUBLIC}/workspace/${WS_ID}/docExample01`);
  assert.equal(affineDocUrl("https://home.example/affine", "w", "d"), "https://home.example/affine/workspace/w/d");
  assert.equal(affineDocUrl(PUBLIC, "a/b", "c d?#"), `${PUBLIC}/workspace/a%2Fb/c%20d%3F%23`);
}

function testConfigAndTransportDestinations() {
  const base = { AFFINE_BASE_URL: INTERNAL, AFFINE_ALLOW_INSECURE_HTTP: "true", AFFINE_API_TOKEN: "test-token" };
  withEnv({ ...base, AFFINE_PUBLIC_URL: undefined }, () => {
    const config = loadConfig();
    assert.equal(config.affinePublicUrl, undefined, "absent stays absent");
  });
  withEnv({ ...base, AFFINE_PUBLIC_URL: `${PUBLIC}/` }, () => {
    const config = loadConfig();
    assert.equal(config.affinePublicUrl, PUBLIC);
    // Transport and sign-in destinations are unchanged.
    assert.equal(config.baseUrl, INTERNAL);
    assert.equal(config.graphqlEndpoint, `${INTERNAL}/graphql`);
    assert.equal(wsUrlFromGraphQLEndpoint(config.graphqlEndpoint), "ws://affine.affine.svc.cluster.local");
    const client = new GraphQLClient({ endpoint: config.graphqlEndpoint, baseUrl: config.baseUrl, linkBaseUrl: config.affinePublicUrl });
    assert.equal(client.endpoint, `${INTERNAL}/graphql`);
    assert.equal(client.baseUrl, INTERNAL);
    assert.equal(client.linkBaseUrl, PUBLIC);
  });
  // Internal HTTP opt-in does not extend to the human-facing origin.
  withEnv({ ...base, AFFINE_PUBLIC_URL: "http://notes.example" }, () => {
    assert.throws(() => loadConfig(), /AFFINE_PUBLIC_URL must use HTTPS/);
  });
  withEnv({ ...base, AFFINE_PUBLIC_URL: "::bad::" }, () => {
    assert.throws(() => loadConfig(), /AFFINE_PUBLIC_URL is not a valid URL/);
  });
}

function testNoAdHocLinkConstruction() {
  const offenders = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !["affineLinks.ts", "cli.ts"].includes(entry.name)) {
        fs.readFileSync(full, "utf8").split("\n").forEach((line, index) => {
          if (/\/workspace\/\$\{/.test(line) || /function affineBaseUrl\(/.test(line)) {
            offenders.push(`${path.relative(root, full)}:${index + 1}`);
          }
        });
      }
    }
  };
  walk(path.join(root, "src"));
  assert.deepEqual(offenders, [], `ad-hoc AFFiNE link construction:\n${offenders.join("\n")}`);
}

// ------------------------------------------------------- tool level (fake AFFiNE)

function encodeWorkspaceRoot(pages) {
  const doc = new Y.Doc();
  const list = new Y.Array();
  for (const page of pages) {
    const entry = new Y.Map();
    entry.set("id", page.id);
    entry.set("title", page.title);
    entry.set("createDate", 1);
    list.push([entry]);
  }
  doc.getMap("meta").set("pages", list);
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
}

function encodeParentDoc(childId) {
  const doc = new Y.Doc();
  const blocks = doc.getMap("blocks");
  const page = new Y.Map();
  page.set("sys:flavour", "affine:page");
  page.set("sys:id", "page-block");
  page.set("sys:children", Y.Array.from(["link-block"]));
  blocks.set("page-block", page);
  const link = new Y.Map();
  link.set("sys:flavour", "affine:embed-linked-doc");
  link.set("sys:id", "link-block");
  link.set("prop:pageId", childId);
  link.set("sys:children", new Y.Array());
  blocks.set("link-block", link);
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
}

async function startFakeAffine({ workspaceId, snapshots }) {
  const seen = { wsConnections: 0, graphqlPosts: [], failPushes: false };
  const http = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      seen.graphqlPosts.push(req.url);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { createWorkspace: { id: "ws-new", public: false, createdAt: "2026-12-13T00:00:00.000Z", enableAi: true } } }));
    });
  });
  // One loopback server stands in for the internal AFFiNE Service: HTTP GraphQL + socket.io WebSocket.
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", socket => {
    seen.wsConnections += 1;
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
      if (event === "space:push-doc-update") {
        if (seen.failPushes) {
          return socket.send(`43${ackId}${JSON.stringify([{ error: { name: "SYNC_FAILED", message: "simulated" } }])}`);
        }
        const doc = new Y.Doc();
        const existing = snapshots.get(payload.docId);
        if (existing) Y.applyUpdate(doc, Buffer.from(existing, "base64"));
        Y.applyUpdate(doc, Buffer.from(payload.update, "base64"));
        snapshots.set(payload.docId, Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"));
        doc.destroy();
        return socket.send(`43${ackId}${JSON.stringify([{ data: { timestamp: 2 } }])}`);
      }
      if (event === "space:load-doc") {
        const snap = snapshots.get(payload.docId);
        socket.send(`43${ackId}${JSON.stringify([{ data: snap === undefined ? {} : { missing: snap } }])}`);
      }
    });
  });
  await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
  const port = http.address().port;

  return {
    seen,
    socketEndpoint: `http://127.0.0.1:${port}/graphql`,
    httpEndpoint: `http://127.0.0.1:${port}/graphql`,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => http.close(resolve));
    },
  };
}

function makeGql(endpoint, linkBaseUrl) {
  return {
    endpoint,
    baseUrl: new URL(endpoint).origin,
    linkBaseUrl,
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

async function testDocToolsUsePublicOrigin() {
  const parentId = "parent";
  const childId = "child 2"; // forces encoding in tool output
  const snapshots = new Map([
    [WS_ID, encodeWorkspaceRoot([
      { id: parentId, title: "Project notes" },
      { id: childId, title: "Project notes child" },
    ])],
    [parentId, encodeParentDoc(childId)],
    [childId, encodeParentDoc("nonexistent")],
  ]);
  const fake = await startFakeAffine({ workspaceId: WS_ID, snapshots });
  try {
    for (const [linkBase, expectedBase] of [[PUBLIC, PUBLIC], [undefined, new URL(fake.socketEndpoint).origin]]) {
      const reg = registry();
      registerDocTools(reg, makeGql(fake.socketEndpoint, linkBase), { workspaceId: WS_ID });
      const before = fake.seen.wsConnections;

      const search = parse(await reg.tools.get("search_docs")({ workspaceId: WS_ID, query: "Project notes" }));
      const tree = parse(await reg.tools.get("list_workspace_tree")({ workspaceId: WS_ID }));
      const orphans = parse(await reg.tools.get("get_orphan_docs")({ workspaceId: WS_ID }));
      const children = parse(await reg.tools.get("list_children")({ workspaceId: WS_ID, docId: parentId }));

      const parentUrl = `${expectedBase}/workspace/${WS_ID}/${parentId}`;
      const childUrl = `${expectedBase}/workspace/${WS_ID}/child%202`;
      assert.deepEqual(search.results.map(r => r.url).sort(), [childUrl, parentUrl].sort(), "search_docs urls");
      // Tree nodes carry no per-node url; one template stands in for all of them.
      assert.equal(tree.urlTemplate, `${expectedBase}/workspace/${WS_ID}/{docId}`, "list_workspace_tree url template");
      assert.deepEqual(collectUrls(tree.tree), [], "tree nodes must not carry per-node urls");
      assert.deepEqual(orphans.orphans.map(o => o.url), [parentUrl], "get_orphan_docs urls");
      assert.deepEqual(children.children.map(c => c.url), [childUrl], "list_children urls");
      if (linkBase) {
        const all = JSON.stringify([search, tree, orphans, children]);
        assert.ok(!all.includes("127.0.0.1"), "public links never expose the transport host");
      }
      assert.ok(fake.seen.wsConnections > before, "realtime traffic still goes to the transport endpoint");
    }
  } finally {
    await fake.close();
  }
}

async function testWorkspaceToolsUsePublicOrigin() {
  const fake = await startFakeAffine({ workspaceId: WS_ID, snapshots: new Map() });
  try {
    const stubSockets = {
      async connectWorkspaceSocket() { return { disconnect() {} }; },
      async joinWorkspace() {},
      async loadDoc() { return {}; },
    };

    // list_workspaces / get_workspace
    const listGql = {
      ...makeGql(fake.httpEndpoint, PUBLIC),
      async request(query) {
        if (/workspaces\s*\{/.test(query)) return { workspaces: [{ id: WS_ID, public: false, enableAi: true, createdAt: "x" }] };
        return { workspace: { id: WS_ID, public: false, enableAi: true, createdAt: "x", permissions: {} } };
      },
    };
    const reg = registry();
    registerWorkspaceTools(reg, listGql, stubSockets);
    const list = parse(await reg.tools.get("list_workspaces")({ includeProfile: false }));
    assert.equal(list[0].url, `${PUBLIC}/workspace/${WS_ID}`, "list_workspaces url");
    const one = parse(await reg.tools.get("get_workspace")({ id: WS_ID }));
    assert.equal(one.url, `${PUBLIC}/workspace/${WS_ID}`, "get_workspace url");

    // create_workspace: success and partial-success receipts
    // Real socket code against the fake server; "partial" makes the initial sync fail.
    for (const label of ["success", "partial"]) {
      fake.seen.failPushes = label === "partial";
      const createReg = registry();
      registerWorkspaceTools(createReg, makeGql(fake.httpEndpoint, PUBLIC));
      const postsBefore = fake.seen.graphqlPosts.length;
      const connectionsBefore = fake.seen.wsConnections;
      const receipt = parse(await createReg.tools.get("create_workspace")({ name: "Test" }));
      const flat = JSON.stringify(receipt);
      assert.ok(flat.includes(`"url":"${PUBLIC}/workspace/ws-new"`), `create_workspace ${label} url: ${flat}`);
      assert.ok(flat.includes(label === "success" ? '"syncStatus":"success"' : '"syncStatus":"partial"'), `${label} receipt`);
      assert.deepEqual(fake.seen.graphqlPosts.slice(postsBefore), ["/graphql"], "GraphQL mutation still hits the transport endpoint");
      assert.ok(fake.seen.wsConnections > connectionsBefore, "initial sync still uses the transport WebSocket");
    }
  } finally {
    await fake.close();
  }
}

testValidation();
testLinkBaseAndShape();
testConfigAndTransportDestinations();
testNoAdHocLinkConstruction();
await testDocToolsUsePublicOrigin();
await testWorkspaceToolsUsePublicOrigin();
console.log("affine public links: ok");
