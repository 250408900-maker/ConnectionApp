const express = require("express");
const crypto = require("crypto");
const http = require("http");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT ?? 3000);
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
// How long a dropped device may take to come back before its channel closes.
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 20000;
// A host that is still waiting for a guest gets longer: on a phone, switching
// apps to share the code is often enough to drop the socket.
const WAITING_GRACE_MS = Number(process.env.WAITING_GRACE_MS) || 5 * 60 * 1000;
const MAX_MESSAGE_CHARS = 4000;
const MAX_CHUNK_CHARS = 80000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILENAME_CHARS = 180;
const SESSION_CODE_RE = /^[A-Z0-9]{6}$/;
const ALLOWED_KINDS = new Set(["image", "file", "voice"]);

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: CORS_ORIGIN === "*" ? "*" : CORS_ORIGIN.split(",").map((value) => value.trim()),
    methods: ["GET", "POST"],
  },
  maxHttpBufferSize: 1e6,
  pingTimeout: 20000,
  pingInterval: 25000,
});

const sessions = {};

function generateCode() {
  const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += characters[crypto.randomInt(characters.length)];
  }
  return code;
}

function parseSessionCode(code) {
  if (typeof code !== "string") return null;
  const cleaned = code.trim().toUpperCase();
  return SESSION_CODE_RE.test(cleaned) ? cleaned : null;
}

function belongsToSession(session, socketId) {
  return session.hostId === socketId || session.guestId === socketId;
}

function getPeerSocketId(session, callerSocketId) {
  const peerId = session.hostId === callerSocketId ? session.guestId : session.hostId;
  return peerId || null;
}

function ackOf(callback) {
  return typeof callback === "function" ? callback : () => {};
}

function endSession(code, reason) {
  const session = sessions[code];
  if (!session) return;

  if (session.timers.host) clearTimeout(session.timers.host);
  if (session.timers.guest) clearTimeout(session.timers.guest);

  io.to(code).emit("session-ended", reason || "closed");
  io.in(code).socketsLeave(code);
  delete sessions[code];

  console.log(`Session ${code} ended (${reason || "closed"})`);
}

function startGraceTimer(code, slot, ms) {
  const { timers } = sessions[code];
  if (timers[slot]) clearTimeout(timers[slot]);
  timers[slot] = setTimeout(() => endSession(code, "timeout"), ms);
}

function clearGraceTimer(session, slot) {
  if (session.timers[slot]) clearTimeout(session.timers[slot]);
  session.timers[slot] = null;
}

// A device is in one channel at a time. Opening or joining another closes the
// previous one, so its peer is told and it does not linger on the server.
function leaveOtherSessions(socket, exceptCode) {
  for (const code of Object.keys(sessions)) {
    if (code === exceptCode || !belongsToSession(sessions[code], socket.id)) continue;
    socket.leave(code);
    endSession(code, "closed");
  }
}

io.on("connection", (socket) => {
  console.log("Device connected:", socket.id);

  // Payloads come from the network, so never assume their shape: a handler
  // that destructures a missing payload would otherwise take down the process.
  const onPayload = (event, handler) => {
    socket.on(event, (...args) => {
      const callback = args.find((arg) => typeof arg === "function");
      const payload = args[0] && typeof args[0] === "object" ? args[0] : {};
      try {
        handler(payload, callback);
      } catch (error) {
        console.error(`Handler for ${event} failed:`, error);
      }
    });
  };

  socket.on("create-session", () => {
    leaveOtherSessions(socket);

    let code = generateCode();
    while (sessions[code]) {
      code = generateCode();
    }

    sessions[code] = {
      hostId: socket.id,
      guestId: null,
      hostOnline: true,
      guestOnline: false,
      tokens: { host: crypto.randomUUID(), guest: null },
      timers: { host: null, guest: null },
    };

    socket.join(code);
    socket.emit("session-created", code, { token: sessions[code].tokens.host });
    console.log(`${socket.id} created session ${code}`);
  });

  socket.on("join-session", (code) => {
    const cleanedCode = parseSessionCode(code);
    if (!cleanedCode) {
      socket.emit("join-error", "Enter a valid 6-character channel code.");
      return;
    }

    const session = sessions[cleanedCode];

    if (!session) {
      socket.emit("join-error", "Session not found.");
      return;
    }

    if (session.hostId === socket.id) {
      socket.emit("join-error", "You already created this session. Join from another device.");
      return;
    }

    if (session.guestId && session.guestOnline) {
      socket.emit("join-error", "Session is already full.");
      return;
    }

    leaveOtherSessions(socket, cleanedCode);

    session.guestId = socket.id;
    session.guestOnline = true;
    session.tokens.guest = crypto.randomUUID();
    clearGraceTimer(session, "guest");
    socket.join(cleanedCode);

    socket.emit("join-success", cleanedCode, { token: session.tokens.guest });
    if (session.hostOnline) {
      io.to(cleanedCode).emit("session-connected", cleanedCode);
    } else {
      socket.emit("peer-offline");
    }
    console.log(`${socket.id} joined session ${cleanedCode}`);
  });

  onPayload("call-user", ({ sessionCode, offer }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id) || !offer) return;
    const peerId = getPeerSocketId(session, socket.id);
    if (!peerId || !io.sockets.sockets.has(peerId)) {
      socket.emit("call-ended");
      return;
    }
    io.to(peerId).emit("incoming-call", { offer });
  });

  onPayload("call-accepted", ({ sessionCode, answer }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id) || !answer) return;
    const peerId = getPeerSocketId(session, socket.id);
    if (!peerId) return;
    io.to(peerId).emit("call-accepted", { answer });
  });

  onPayload("call-declined", ({ sessionCode }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id)) return;
    const peerId = getPeerSocketId(session, socket.id);
    if (!peerId) return;
    io.to(peerId).emit("call-declined");
  });

  onPayload("call-ice-candidate", ({ sessionCode, candidate }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id) || !candidate) return;
    const peerId = getPeerSocketId(session, socket.id);
    if (!peerId) return;
    io.to(peerId).emit("call-ice-candidate", { candidate });
  });

  onPayload("call-ended", ({ sessionCode }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id)) return;
    const peerId = getPeerSocketId(session, socket.id);
    if (!peerId) return;
    io.to(peerId).emit("call-ended");
  });

  onPayload("rejoin-session", ({ sessionCode, role, token }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    if (!cleanedCode) {
      socket.emit("rejoin-error", "That channel is no longer available.");
      return;
    }

    const session = sessions[cleanedCode];
    if (!session) {
      socket.emit("rejoin-error", "That channel is no longer available.");
      return;
    }

    if (role !== "host" && role !== "guest") {
      socket.emit("rejoin-error", "Invalid role.");
      return;
    }

    const idKey = `${role}Id`;
    const onlineKey = `${role}Online`;
    const ownsSlot = Boolean(token) && token === session.tokens[role];

    if (token && !ownsSlot) {
      socket.emit("rejoin-error", "Your place in that channel was taken.");
      return;
    }

    // After a network switch the new socket often arrives before the old one
    // has timed out. The token proves it is the same device, so let it take over.
    if (session[onlineKey] && !ownsSlot) {
      socket.emit("rejoin-error", role === "host" ? "Host slot already active." : "Guest slot already active.");
      return;
    }

    const previousId = session[idKey];
    session[idKey] = socket.id;
    session[onlineKey] = true;
    clearGraceTimer(session, role);
    if (previousId && previousId !== socket.id) {
      io.sockets.sockets.get(previousId)?.disconnect(true);
    }

    socket.join(cleanedCode);
    socket.emit("rejoin-success", {
      sessionCode: cleanedCode,
      peerOnline: role === "host" ? session.guestOnline : session.hostOnline,
    });
    socket.to(cleanedCode).emit("peer-reconnected");
    console.log(`${socket.id} rejoined session ${cleanedCode} as ${role}`);
  });

  onPayload("end-session", ({ sessionCode }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id)) return;
    endSession(cleanedCode, "closed");
  });

  onPayload("send-message", ({ sessionCode, message, messageId }, callback) => {
    const ack = ackOf(callback);
    const cleanedCode = parseSessionCode(sessionCode);
    const cleanedMessage = typeof message === "string" ? message.trim() : "";
    const session = cleanedCode ? sessions[cleanedCode] : null;

    if (!session) {
      ack({ ok: false, messageId, error: "Session not found." });
      return;
    }

    if (!cleanedMessage) {
      ack({ ok: false, messageId, error: "Message cannot be empty." });
      return;
    }

    if (cleanedMessage.length > MAX_MESSAGE_CHARS) {
      ack({ ok: false, messageId, error: "Message is too long." });
      return;
    }

    if (!belongsToSession(session, socket.id)) {
      ack({ ok: false, messageId, error: "You are not part of this session." });
      return;
    }

    const peerOnline = session.hostId === socket.id ? session.guestOnline : session.hostOnline;
    if (!peerOnline) {
      ack({ ok: false, messageId, error: "Peer is not connected." });
      return;
    }

    socket.to(cleanedCode).emit("receive-message", cleanedMessage);
    ack({ ok: true, messageId });
    console.log(`Message sent in ${cleanedCode} (${cleanedMessage.length} chars)`);
  });

  onPayload("typing", ({ sessionCode }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id)) return;
    socket.to(cleanedCode).emit("peer-typing");
  });

  onPayload("stop-typing", ({ sessionCode }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id)) return;
    socket.to(cleanedCode).emit("peer-stop-typing");
  });

  onPayload(
    "file-transfer-start",
    ({ sessionCode, transferId, name, size, mimeType, totalChunks, kind, durationMs }, callback) => {
      const ack = ackOf(callback);
      const cleanedCode = parseSessionCode(sessionCode);
      const session = cleanedCode ? sessions[cleanedCode] : null;

      if (!session || !belongsToSession(session, socket.id)) {
        ack({ ok: false, error: "Session not found." });
        return;
      }

      const peerOnline = session.hostId === socket.id ? session.guestOnline : session.hostOnline;
      if (!peerOnline) {
        ack({ ok: false, error: "Peer is not connected." });
        return;
      }

      const fileName = typeof name === "string" ? name.slice(0, MAX_FILENAME_CHARS) : "";
      const fileSize = Number(size);
      const chunks = Number(totalChunks);

      if (typeof transferId !== "string" || !transferId || !fileName || !Number.isFinite(fileSize) || fileSize < 0 || fileSize > MAX_FILE_BYTES) {
        ack({ ok: false, error: "Invalid file." });
        return;
      }

      if (!Number.isInteger(chunks) || chunks < 1 || chunks > 2000) {
        ack({ ok: false, error: "Invalid transfer." });
        return;
      }

      if (kind && !ALLOWED_KINDS.has(kind)) {
        ack({ ok: false, error: "Invalid kind." });
        return;
      }

      socket.to(cleanedCode).emit("file-transfer-start", {
        transferId,
        fileName,
        fileSize,
        mimeType,
        totalChunks: chunks,
        kind,
        durationMs,
      });

      console.log(`File transfer started in ${cleanedCode}: "${fileName}" (${fileSize} bytes, ${chunks} chunks)`);
      ack({ ok: true });
    }
  );

  onPayload("file-transfer-chunk", ({ sessionCode, transferId, index, data }, callback) => {
    const ack = ackOf(callback);
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;

    if (!session || !belongsToSession(session, socket.id) || !transferId || typeof data !== "string") {
      ack({ ok: false });
      return;
    }

    if (data.length > MAX_CHUNK_CHARS) {
      ack({ ok: false });
      return;
    }

    if (!Number.isInteger(index) || index < 0) {
      ack({ ok: false });
      return;
    }

    const peerId = getPeerSocketId(session, socket.id);
    const peerSocket = peerId ? io.sockets.sockets.get(peerId) : null;
    if (!peerSocket) {
      ack({ ok: false });
      return;
    }

    peerSocket.emit("file-transfer-chunk", { transferId, index, data }, (peerAck) => {
      ack(peerAck && peerAck.ok ? { ok: true } : { ok: false });
    });
  });

  onPayload("file-transfer-end", ({ sessionCode, transferId }, callback) => {
    const ack = ackOf(callback);
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;

    if (!session) {
      ack({ ok: false, error: "Session not found" });
      return;
    }

    if (!belongsToSession(session, socket.id) || !transferId) {
      ack({ ok: false, error: "Not part of this session" });
      return;
    }

    socket.to(cleanedCode).emit("file-transfer-end", { transferId });
    ack({ ok: true });
    console.log(`File transfer finished in ${cleanedCode}: ${transferId}`);
  });

  onPayload("file-transfer-cancel", ({ sessionCode, transferId }) => {
    const cleanedCode = parseSessionCode(sessionCode);
    const session = cleanedCode ? sessions[cleanedCode] : null;
    if (!session || !belongsToSession(session, socket.id) || !transferId) return;
    socket.to(cleanedCode).emit("file-transfer-cancel", { transferId });
  });

  socket.on("disconnect", () => {
    console.log("Device disconnected:", socket.id);

    for (const code of Object.keys(sessions)) {
      const session = sessions[code];

      if (session.hostId === socket.id && session.hostOnline) {
        session.hostOnline = false;

        socket.to(code).emit("peer-offline");
        startGraceTimer(code, "host", session.guestId ? RECONNECT_GRACE_MS : WAITING_GRACE_MS);
        break;
      }

      if (session.guestId === socket.id && session.guestOnline) {
        session.guestOnline = false;
        socket.to(code).emit("peer-offline");
        startGraceTimer(code, "guest", RECONNECT_GRACE_MS);
        break;
      }
    }
  });
});

app.get("/", (req, res) => {
  res.send("ConnectionApp server is running.");
});

app.get("/health", (req, res) => {
  res.json({ ok: true, sessions: Object.keys(sessions).length });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${server.address().port}`);
});
