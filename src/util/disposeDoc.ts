import * as Y from "yjs";

/**
 * Dispose a short-lived snapshot Y.Doc without yjs's per-subdoc teardown.
 *
 * Y.Doc.destroy() destroys every subdoc first, and each subdoc destroy opens
 * a transaction on the PARENT doc (yjs Doc.destroy -> transact(item.parent.doc)).
 * Every transaction recomputes the parent's state vector, so destroying a
 * workspace root doc costs O(subdocs x store clients). On a real workspace
 * (thousands of page subdocs, long edit history) this blocked the event loop
 * for 10s+ per tool call and, in Kubernetes, starved liveness probes until the
 * kubelet SIGKILLed the server.
 *
 * The docs this server builds from WebSocket snapshots are private,
 * short-lived and observer-free: nothing listens on them or their subdoc
 * stubs, and none of the subdocs were ever loaded. Clearing the subdoc set
 * before destroy() skips the quadratic teardown; the stubs are garbage
 * collected with the parent. destroy() still runs to detach the doc's own
 * handlers and mark it destroyed.
 */
export function disposeSnapshotDoc(doc: Y.Doc): void {
  doc.subdocs.clear();
  doc.destroy();
}
