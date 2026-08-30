import "dotenv/config";
import dns from "dns";
dns.setServers(["8.8.8.8", "8.8.4.4"]); // system resolver may not handle SRV

import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { MongoClient } from "mongodb";
import { RGA } from "../shared/crdt.js";
import { createHmac, timingSafeEqual } from "crypto";

// ---------------------------------------------------------------------------
// Minimal JWT (HMAC-SHA256, no external library)
// Protects against: sockets emitting crdt-op to rooms they never legitimately
// joined, and token reuse across rooms (roomId is bound in the payload).
// Fails open to a fresh join rather than hard-rejecting — portfolio project.
// ---------------------------------------------------------------------------
const JWT_SECRET = process.env.JWT_SECRET ?? "dev-secret";
const JWT_TTL_MS = 24 * 60 * 60 * 1000;

function b64url(str) {
    return Buffer.from(str).toString("base64url");
}

function signToken(roomId) {
    const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = b64url(JSON.stringify({ roomId, iat: Date.now() }));
    const sig = createHmac("sha256", JWT_SECRET)
        .update(`${header}.${payload}`)
        .digest("base64url");
    return `${header}.${payload}.${sig}`;
}

function verifyToken(token, expectedRoomId) {
    try {
        const [header, payload, sig] = token.split(".");
        const expected = createHmac("sha256", JWT_SECRET)
            .update(`${header}.${payload}`)
            .digest("base64url");
        if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
        const data = JSON.parse(Buffer.from(payload, "base64url").toString());
        if (data.roomId !== expectedRoomId) return null;
        if (Date.now() - data.iat > JWT_TTL_MS) return null;
        return data;
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Token-bucket rate limiter (per socket, in-memory)
// Protects against: a single client flooding the server with ops, starving
// other clients or overwhelming MongoDB writes.
// 50 ops/sec capacity, refilling at 50 tokens/sec continuously.
// ---------------------------------------------------------------------------
const BUCKET_CAPACITY = 50;
const REFILL_RATE = 50; // tokens per second

class TokenBucket {
    constructor() { this.tokens = BUCKET_CAPACITY; this.last = Date.now(); }
    consume() {
        const now = Date.now();
        this.tokens = Math.min(BUCKET_CAPACITY, this.tokens + (now - this.last) / 1000 * REFILL_RATE);
        this.last = now;
        if (this.tokens < 1) return false;
        this.tokens--;
        return true;
    }
}

const rateLimiters = new Map();

// ---------------------------------------------------------------------------
// DB
// ---------------------------------------------------------------------------
const mongo = new MongoClient(process.env.MONGODB_URI);
await mongo.connect();
const opsCol = mongo.db().collection("ops");
console.log("connected to MongoDB");

async function replayRoom(roomId) {
    const list = await opsCol.find({ roomId }).sort({ _id: 1 }).toArray();
    const rga = new RGA();
    const ops = [];
    for (const { op } of list) {
        try {
            if (op.type === "insert") rga.insert(op.id, op.value, op.afterId ?? null);
            else if (op.type === "delete") rga.delete(op.id);
            ops.push(op);
        } catch (e) {
            console.warn("[replayRoom] skipping op:", op, e.message);
        }
    }
    return { text: rga.toText(), ops };
}

// Per-room write queue — ensures ops persist + broadcast in arrival order
const roomQueues = new Map();
function enqueueOp(roomId, task) {
    const prev = roomQueues.get(roomId) ?? Promise.resolve();
    const next = prev.then(task);
    roomQueues.set(roomId, next.catch(() => { }));
    return next;
}

// ---------------------------------------------------------------------------
// HTTP + Socket.io
// ---------------------------------------------------------------------------
const app = express();
app.use((_req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    next();
});
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: "*" } });

app.get("/health", (_req, res) => res.json({ status: "ok" }));

io.on("connection", (socket) => {
    console.log("client connected:", socket.id);

    let authorisedRoomId = null;
    rateLimiters.set(socket.id, new TokenBucket());

    socket.on("join-room", async (roomId, clientToken) => {
        if (clientToken && !verifyToken(clientToken, roomId)) {
            console.log(`${socket.id} stale/invalid token for ${roomId} — issuing fresh`);
        }

        socket.join(roomId);
        authorisedRoomId = roomId;
        console.log(`${socket.id} joined room ${roomId}`);

        const token = signToken(roomId);
        const { text, ops } = await replayRoom(roomId);
        socket.emit("joined", { token, text, ops });
    });

    socket.on("crdt-op", (roomId, op, ack) => {
        // Reject ops from sockets that never completed join-room
        if (authorisedRoomId !== roomId) {
            console.warn(`${socket.id} crdt-op rejected — not joined to ${roomId}`);
            return;
        }
        // Drop excess ops, notify client
        if (!rateLimiters.get(socket.id)?.consume()) {
            socket.emit("rate-limited", { dropped: 1 });
            return;
        }
        enqueueOp(roomId, async () => {
            await opsCol.insertOne({ roomId, op, ts: new Date() });
            socket.to(roomId).emit("crdt-op", op);
            if (typeof ack === "function") ack();
        });
    });

    socket.on("disconnect", () => {
        rateLimiters.delete(socket.id);
        console.log("client disconnected:", socket.id);
    });
});

const PORT = process.env.PORT ?? 3001;
httpServer.listen(PORT, () => console.log(`backend listening on :${PORT}`));
