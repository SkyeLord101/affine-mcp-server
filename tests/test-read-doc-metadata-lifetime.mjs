// Normal registered read_doc calls against fictional, in-process Yjs fixtures.
// The only transport is an ephemeral loopback Socket.IO fixture; no live server.
import './require-destructive-test-safety.mjs';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { WebSocketServer } from 'ws';
import { z } from 'zod/v3';
import { registerDocTools } from '../dist/tools/docs.js';
import { coordinateTool } from '../dist/toolCoordination.js';
import { seedDocuments, workspaceId, docId } from './support/response-fixture.mjs';

const baseDocs = seedDocuments();
const root = baseDocs.get(workspaceId);
root.getMap('meta').set('lifetime-fixture', true);
const target = baseDocs.get(docId);
const targetRow = root.getMap('meta').get('pages').get(0);
targetRow.set('tags', new Y.Array());
targetRow.get('tags').push(['t1', 'fallback', 't1']);
const properties = new Y.Map(), tags = new Y.Map(), options = new Y.Array();
root.getMap('meta').set('properties', properties);
properties.set('tags', tags);
tags.set('options', options);
options.push([{ id: 't1', value: 'Fictional resolved tag', color: 'blue', createDate: 1, updateDate: 2 }]);
const snapshot = (doc) => ({ missing: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64') });
const normalRoot = snapshot(root), normalTarget = snapshot(target);

const unregistered = new Y.Doc();
Y.applyUpdate(unregistered, Y.encodeStateAsUpdate(root));
unregistered.getMap('meta').get('pages').delete(0, 1);
const unregisteredRoot = snapshot(unregistered);
unregistered.destroy();
const incomplete = new Y.Doc();
const dependentText = incomplete.getText('dependent');
dependentText.insert(0, 'base');
const baseVector = Y.encodeStateVector(incomplete);
dependentText.insert(4, 'fictional change');
const incompleteRoot = { missing: Buffer.from(Y.encodeStateAsUpdate(incomplete, baseVector)).toString('base64') };
incomplete.destroy();
const noPage = new Y.Doc();
noPage.getMap('blocks').set('note', new Y.Map([['sys:id', 'note'], ['sys:flavour', 'affine:note']]));
const noAnchorTarget = snapshot(noPage);
noPage.destroy();
for (const doc of baseDocs.values()) doc.destroy();

const cases = [
  { name: 'normal tags and body', root: normalRoot, target: normalTarget },
  { name: 'unregistered page', root: unregisteredRoot, target: normalTarget },
  { name: 'missing root', root: {}, target: normalTarget },
  { name: 'missing target', root: normalRoot, target: {} },
  { name: 'incomplete root refuses', root: incompleteRoot, target: normalTarget },
  { name: 'incomplete root content-only', root: incompleteRoot, target: normalTarget, allow: true },
  { name: 'incomplete root no page anchor', root: incompleteRoot, target: noAnchorTarget, allow: true },
  { name: 'incomplete root missing target', root: incompleteRoot, target: {}, allow: true },
  { name: 'workspace itself incomplete', root: incompleteRoot, target: normalTarget, allow: true, docId: workspaceId },
  { name: 'malformed root refuses', root: { missing: '/////w==' }, target: normalTarget, allow: true },
  { name: 'malformed target refuses', root: normalRoot, target: { missing: '/////w==' } },
];

async function fixture(register, coordinate, testCase) {
  const events = [];
  let loads = 0;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', socket => {
    socket.send('0{"sid":"synthetic-engine","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
    socket.on('message', message => {
      const packet = String(message);
      if (packet === '2') { socket.send('3'); return; }
      if (packet.startsWith('40')) { socket.send('40{"sid":"synthetic-socket"}'); return; }
      if (!packet.startsWith('42')) return;
      const index = packet.indexOf('['), ackId = packet.slice(2, index);
      const [event] = JSON.parse(packet.slice(index));
      let ack;
      if (event === 'space:join') ack = undefined;
      else if (event === 'space:load-doc') {
        events.push('load:' + ++loads);
        ack = { data: loads === 1 ? testCase.root : testCase.target };
      } else throw new Error('Unexpected synthetic read-only fixture event: ' + event);
      socket.send('43' + ackId + JSON.stringify(ack === undefined ? [] : [ack]));
    });
  });
  await new Promise((resolve, reject) => { wss.once('listening', resolve); wss.once('error', reject); });
  const endpoint = 'http://127.0.0.1:' + wss.address().port + '/graphql';
  const gql = {
    async getConnectionAuth() { return { endpoint }; },
    async request() { throw new Error('Unexpected synthetic GraphQL request'); },
  };
  const handlers = new Map();
  register({ registerTool(name, definition, handler) {
    handlers.set(name, coordinate(name, definition.inputSchema, handler, { gql, endpoint, workspaceId }));
  } }, gql, { workspaceId });
  const oldAllow = process.env.AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT;
  const oldDestroy = Y.Doc.prototype.destroy;
  Y.Doc.prototype.destroy = function (...args) {
    if (this.share.get('meta')?.get?.('lifetime-fixture') === true) events.push('dispose:root');
    else if (this.store.pendingStructs || this.store.pendingDs) events.push('dispose:incomplete');
    else events.push('dispose:other');
    return oldDestroy.apply(this, args);
  };
  let result;
  try {
    if (testCase.allow) process.env.AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT = 'true';
    else delete process.env.AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT;
    const handler = handlers.get('read_doc');
    const response = await handler.handler(z.object(handler.inputSchema).parse({
      workspaceId, docId: testCase.docId ?? docId,
    }));
    assert.equal(response.content[0].text, JSON.stringify(response.structuredContent));
    result = { structured: response.structuredContent, wire: response.content[0].text };
  } catch (error) {
    result = { error: { name: error.constructor.name, code: error.code, reason: error.reason, message: error.message } };
  } finally {
    Y.Doc.prototype.destroy = oldDestroy;
    if (oldAllow === undefined) delete process.env.AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT;
    else process.env.AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT = oldAllow;
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
  }
  return { result, events, loads };
}

for (const item of cases) {
  const { result, events, loads } = await fixture(registerDocTools, coordinateTool, item);
  if (result.error && result.error.code !== 'document_snapshot_unavailable') {
    throw new Error(item.name + ': unexpected error class ' + JSON.stringify(result.error));
  }
  if (item.name === 'normal tags and body') {
    assert.equal(result.structured.exists, true);
    assert.deepEqual(result.structured.tags, ['Fictional resolved tag', 'fallback']);
    assert.match(result.structured.revision, /^[0-9a-f]{64}$/);
    assert.equal(result.structured.totalBlockCount, 62);
    assert.ok(events.indexOf('dispose:root') >= 0 && events.indexOf('dispose:root') < events.indexOf('load:2'));
  } else if (item.name === 'unregistered page' || item.name === 'missing root') {
    assert.equal(result.structured.exists, true);
    assert.match(result.structured.revision, /^[0-9a-f]{64}$/);
    assert.deepEqual(result.structured.tags, []);
  } else if (item.name === 'missing target') {
    assert.equal(result.structured.exists, false);
    assert.equal(result.structured.revision, null);
    assert.ok(events.indexOf('dispose:root') < events.indexOf('load:2'));
  } else if (item.name === 'incomplete root content-only') {
    assert.equal(result.structured.exists, true);
    assert.equal(result.structured.workspaceMetadataAvailable, false);
    assert.equal(result.structured.revision, null);
    assert.ok(!Object.hasOwn(result.structured, 'tags'));
    assert.ok(events.indexOf('dispose:incomplete') >= 0 && events.indexOf('dispose:incomplete') < events.indexOf('load:2'));
  } else {
    assert.equal(result.error.code, 'document_snapshot_unavailable');
    if (item.name === 'incomplete root refuses' || item.name === 'workspace itself incomplete' || item.name === 'malformed root refuses') assert.equal(loads, 1);
  }
  console.log('PASS', item.name);
}
console.log('PASS', cases.length, 'compiled registered-handler read_doc tests');
