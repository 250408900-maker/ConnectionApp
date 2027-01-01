const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { after, afterEach, before, test } = require("node:test");
const { io } = require("socket.io-client");

const GRACE_MS = 300;
const WAITING_MS = 900;
let relay;
let url;
const clients = [];

before(async () => {
  relay = spawn(process.execPath, [path.join(__dirname, "..", "index.js")], {
    env: { ...process.env, PORT: "0", RECONNECT_GRACE_MS: `${GRACE_MS}`, WAITING_GRACE_MS: `${WAITING_MS}` },
  });
  relay.stderr.pipe(process.stderr);
  const port = await new Promise((resolve, reject) => {
    relay.once("exit", () => reject(new Error("relay exited")));
    relay.stdout.on("data", (data) => {
      const match = /running on port (\d+)/.exec(data);
      if (match) resolve(match[1]);
    });
  });
  url = `http://127.0.0.1:${port}`;
});
after(() => relay.kill());
afterEach(() => clients.splice(0).forEach((client) => client.disconnect()));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function next(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no "${event}" event`)), 2000);
    socket.once(event, (...args) => {
      clearTimeout(timer);
      resolve(args);
    });
  });
}

async function connect() {
  const socket = io(url, { transports: ["websocket"], forceNew: true, reconnection: false });
  clients.push(socket);
  await next(socket, "connect");
  return socket;
}

async function open(host) {
  const created = next(host, "session-created");
  host.emit("create-session");
  const [code, { token }] = await created;
  return { code, token };
}

async function join(guest, code) {
  const joined = next(guest, "join-success");
  guest.emit("join-session", code);
  const [, { token }] = await joined;
  return token;
}

async function pair() {
  const host = await connect();
  const guest = await connect();
  const { code, token: hostToken } = await open(host);
  const hostSaw = next(host, "session-connected");
  const guestToken = await join(guest, code);
  await hostSaw;
  return { host, guest, code, hostToken, guestToken };
}

const ack = (socket, event, payload) => socket.timeout(2000).emitWithAck(event, payload);

test("malformed payloads do not take the relay down", async () => {
  const socket = await connect();
  const events = [
    "join-session", "rejoin-session", "end-session", "send-message", "typing", "stop-typing",
    "call-user", "call-accepted", "call-declined", "call-ice-candidate", "call-ended",
    "file-transfer-start", "file-transfer-chunk", "file-transfer-end", "file-transfer-cancel",
  ];
  for (const event of events) {
    socket.emit(event);
    socket.emit(event, null);
    socket.emit(event, 7);
    socket.emit(event, { toString: 1, sessionCode: { toString: 1 }, message: { toString: 1 }, name: { toString: 1 } });
  }
  await open(socket);
});

test("a guest can join with a lowercase code, and messages are relayed", async () => {
  const host = await connect();
  const guest = await connect();
  const { code } = await open(host);
  assert.match(code, /^[A-Z0-9]{6}$/);
  await join(guest, ` ${code.toLowerCase()} `);

  const received = next(guest, "receive-message");
  assert.deepEqual(await ack(host, "send-message", { sessionCode: code, message: " hi ", messageId: "1" }), {
    ok: true,
    messageId: "1",
  });
  assert.deepEqual(await received, ["hi"]);
});

test("rejects unknown codes, full channels, outsiders and bad messages", async () => {
  const { host, code } = await pair();
  const outsider = await connect();
  for (const [attempt, expected] of [["ZZZZZZ", /not found/], ["12", /valid/], [code, /full/]]) {
    const error = next(outsider, "join-error");
    outsider.emit("join-session", attempt);
    assert.match((await error)[0], expected);
  }
  assert.equal((await ack(outsider, "send-message", { sessionCode: code, message: "x" })).ok, false);
  assert.equal((await ack(host, "send-message", { sessionCode: code, message: "  " })).ok, false);
  assert.equal((await ack(host, "send-message", { sessionCode: code, message: "x".repeat(4001) })).ok, false);
});

test("relays a file and its cancellation, and refuses oversized files", async () => {
  const { host, guest, code } = await pair();
  const base = { sessionCode: code, transferId: "t1" };
  const meta = { ...base, name: "a.txt", size: 3, mimeType: "text/plain", totalChunks: 1, kind: "file" };

  guest.on("file-transfer-chunk", (chunk, reply) => reply({ ok: chunk.data === "YWJj" }));
  const started = next(guest, "file-transfer-start");
  assert.equal((await ack(host, "file-transfer-start", meta)).ok, true);
  assert.equal((await started)[0].fileName, "a.txt");
  assert.equal((await ack(host, "file-transfer-chunk", { ...base, index: 0, data: "YWJj" })).ok, true);
  const ended = next(guest, "file-transfer-end");
  assert.equal((await ack(host, "file-transfer-end", base)).ok, true);
  await ended;

  const cancelled = next(guest, "file-transfer-cancel");
  host.emit("file-transfer-cancel", base);
  assert.deepEqual(await cancelled, [{ transferId: "t1" }]);
  assert.equal((await ack(host, "file-transfer-start", { ...meta, size: 26 * 1024 * 1024 })).ok, false);
});

test("relays call signalling, and ends a call to an absent peer", async () => {
  const lonely = await connect();
  const { code: emptyCode } = await open(lonely);
  const ended = next(lonely, "call-ended");
  lonely.emit("call-user", { sessionCode: emptyCode, offer: { sdp: "o" } });
  await ended;

  const { host, guest, code } = await pair();
  const incoming = next(guest, "incoming-call");
  host.emit("call-user", { sessionCode: code, offer: { sdp: "o" } });
  assert.deepEqual(await incoming, [{ offer: { sdp: "o" } }]);
  const accepted = next(host, "call-accepted");
  guest.emit("call-accepted", { sessionCode: code, answer: { sdp: "a" } });
  assert.deepEqual(await accepted, [{ answer: { sdp: "a" } }]);
});

test("a device can take back its place before its old connection times out", async () => {
  const { guest, host, code, hostToken } = await pair();
  const replacement = await connect();

  const refused = next(replacement, "rejoin-error");
  replacement.emit("rejoin-session", { sessionCode: code, role: "host" });
  await refused;
  const wrong = next(replacement, "rejoin-error");
  replacement.emit("rejoin-session", { sessionCode: code, role: "host", token: "nope" });
  await wrong;

  const success = next(replacement, "rejoin-success");
  const oldDropped = next(host, "disconnect");
  replacement.emit("rejoin-session", { sessionCode: code, role: "host", token: hostToken });
  assert.deepEqual(await success, [{ sessionCode: code, peerOnline: true }]);
  await oldDropped;

  await sleep(GRACE_MS + 150);
  const received = next(guest, "receive-message");
  assert.equal((await ack(replacement, "send-message", { sessionCode: code, message: "back" })).ok, true);
  assert.deepEqual(await received, ["back"]);
});

test("a channel survives when a new guest replaces one who dropped", async () => {
  const { host, guest, code } = await pair();
  const offline = next(host, "peer-offline");
  guest.disconnect();
  await offline;
  const second = await connect();
  await join(second, code);
  await sleep(GRACE_MS + 150);
  assert.equal((await ack(host, "send-message", { sessionCode: code, message: "hi" })).ok, true);
});

test("a paired channel closes when a device does not come back", async () => {
  const { host, guest } = await pair();
  const ended = next(host, "session-ended");
  guest.disconnect();
  assert.deepEqual(await ended, ["timeout"]);
});

test("a waiting host can drop, be joined, and come back", async () => {
  const host = await connect();
  const { code, token } = await open(host);
  host.disconnect();
  await sleep(GRACE_MS + 150);

  const guest = await connect();
  const hostAway = next(guest, "peer-offline");
  await join(guest, code);
  await hostAway;

  const back = await connect();
  const guestSaw = next(guest, "peer-reconnected");
  const success = next(back, "rejoin-success");
  back.emit("rejoin-session", { sessionCode: code, role: "host", token });
  assert.equal((await success)[0].peerOnline, true);
  await guestSaw;
});

test("opening a new channel closes the previous one", async () => {
  const { host, guest } = await pair();
  const ended = next(guest, "session-ended");
  host.once("session-ended", () => assert.fail("the host chose this, so it should not be told"));
  await open(host);
  await ended;
});
