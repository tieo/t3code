import * as NodeEvents from "node:events";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert";
import { attach, Budget } from "./flow.mjs";

// A socket whose teardown method is recorded, so a test can tell a clean FIN
// (destroy) from a reset (resetAndDestroy) without a real TCP peer.
function fakeSocket() {
  const socket = new NodeEvents.EventEmitter();
  socket.readableLength = 0;
  socket.teardown = null;
  socket.destroy = () => {
    socket.teardown ??= "destroy";
  };
  socket.resetAndDestroy = () => {
    socket.teardown ??= "resetAndDestroy";
  };
  socket.read = () => null;
  socket.write = () => true;
  socket.end = () => {};
  return socket;
}

function attachWith(reason) {
  const socket = fakeSocket();
  const flow = attach({
    budget: new Budget(1),
    token: Buffer.from("t"),
    initiate: true,
    pendingSocket: socket,
  });
  flow.closed.catch(() => {});
  flow.close(reason);
  return socket;
}

NodeTest.test("a cut stream resets the local socket", () => {
  NodeAssert.strict.equal(attachWith("relay error").teardown, "resetAndDestroy");
});

NodeTest.test("a stream both sides ended closes the local socket cleanly", () => {
  NodeAssert.strict.equal(attachWith("both streams ended").teardown, "destroy");
});

NodeTest.test("progress timeouts separate setup from unacknowledged bytes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const budget = new Budget(2);
  const socket = fakeSocket();
  const options = { budget, token: Buffer.from("private"), initiate: true, deadlineMs: 100 };
  const setup = attach(options);
  const data = attach({ ...options, pendingSocket: socket });
  data.start({
    isOpen: () => true,
    securityMode: () => "protected",
    send: async () => {},
    close() {},
  });
  await data.message("ready");
  socket.readableLength = 7;
  socket.read = () => {
    socket.readableLength = 0;
    return Buffer.alloc(7);
  };
  socket.emit("readable");
  t.mock.timers.tick(100);
  for (const flow of [setup, data]) {
    NodeAssert.strict.equal(await flow.closed, "progress timeout");
    NodeAssert.match(flow.stats.streamId, /^[0-9a-f-]{36}$/);
    NodeAssert.ok(Number.isFinite(flow.stats.timeout.elapsedMs));
    NodeAssert.deepEqual(Object.keys(flow.stats.timeout).sort(), [
      "elapsedMs",
      "outstandingBytes",
      "phase",
    ]);
  }
  NodeAssert.notStrictEqual(setup.stats.streamId, data.stats.streamId);
  NodeAssert.strict.equal(setup.stats.timeout.phase, "handshake");
  NodeAssert.strict.equal(setup.stats.timeout.outstandingBytes, 0);
  NodeAssert.strict.equal(data.stats.timeout.phase, "await-ack");
  NodeAssert.strict.equal(data.stats.timeout.outstandingBytes, 7);
  NodeAssert.strict.equal(budget.active, 0);
});

function fakeChannel(sent) {
  return {
    isOpen: () => true,
    securityMode: () => "protected",
    send: async (data) => {
      sent.push(data);
    },
    close: () => {},
  };
}

async function readyFlow(deadlineMs = 100) {
  const socket = fakeSocket();
  socket.endedByUs = false;
  socket.end = () => {
    socket.endedByUs = true;
  };
  const sent = [];
  const budget = new Budget(4);
  const flow = attach({
    budget,
    token: Buffer.from("t"),
    initiate: true,
    pendingSocket: socket,
    deadlineMs,
  });
  flow.closed.catch(() => {});
  flow.start(fakeChannel(sent));
  await flow.message("ready");
  return { socket, sent, budget, flow };
}

NodeTest.test("a half-closed stream is reaped when the peer never finishes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { socket, sent, budget, flow } = await readyFlow();
  socket.emit("end");
  NodeAssert.ok(sent.includes("fin"));
  t.mock.timers.tick(100);
  NodeAssert.strict.equal(await flow.closed, "progress timeout");
  NodeAssert.strict.equal(budget.active, 0);
});

NodeTest.test("a remote fin without socket close is reaped on the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { socket, budget, flow } = await readyFlow();
  await flow.message("fin");
  NodeAssert.strict.equal(socket.endedByUs, true);
  t.mock.timers.tick(100);
  NodeAssert.strict.equal(await flow.closed, "progress timeout");
  NodeAssert.strict.equal(budget.active, 0);
});

NodeTest.test("busy and lastActiveAt track in-flight data for cap eviction", async () => {
  const { socket, flow } = await readyFlow(60_000);
  NodeAssert.strict.equal(flow.busy(), false);
  const before = flow.lastActiveAt();
  let reads = 0;
  socket.readableLength = 3;
  socket.read = () => (++reads === 1 ? Buffer.from("abc") : null);
  socket.emit("readable");
  NodeAssert.strict.equal(flow.busy(), true);
  NodeAssert.ok(flow.lastActiveAt() >= before);
  flow.close("test done");
});
