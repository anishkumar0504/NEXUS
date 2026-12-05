import { Server as HttpServer } from "http";
import { Server as SocketIOServer } from "socket.io";
import { authenticateUser } from "../middleware/middleware.js";
import { prisma } from "../lib/prisma.js";
import { redisSub } from "../redis/redis.js";

let io: SocketIOServer;

export function initSocketBridge(httpServer: HttpServer) {
  io = new SocketIOServer(httpServer, {
    cors: { origin: "*" }, // tighten for production
  });

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== "string" || !token) {
      return next(new Error("Authentication required"));
    }

    try {
      const userId = await authenticateUser(token);
      if (!userId) return next(new Error("Authentication required"));
      socket.data.userId = userId;
      next();
    } catch (err) {
      console.error("[socketBridge] Could not authenticate connection", err);
      next(new Error("Authentication failed"));
    }
  });

  io.on("connection", (socket) => {
    type Reply = (result: { ok: boolean; error?: string }) => void;

    socket.on("join-group", async (groupId: unknown, reply?: Reply) => {
      const respond = typeof reply === "function" ? reply : () => {};
      if (typeof groupId !== "string" || !groupId || groupId.length > 128) {
        return respond({ ok: false, error: "Invalid group" });
      }

      try {
        const member = await prisma.groupMember.findUnique({
          where: { groupChatId_userId: { groupChatId: groupId, userId: socket.data.userId } },
          select: { id: true },
        });
        if (!member) return respond({ ok: false, error: "Not a member of this group" });

        if (!socket.connected) return;
        await socket.join(`group:${groupId}`);
        respond({ ok: true });
      } catch (err) {
        console.error("[socketBridge] Could not join group", err);
        respond({ ok: false, error: "Could not join group" });
      }
    });
    socket.on("leave-group", (groupId: unknown) => {
      if (typeof groupId === "string") void socket.leave(`group:${groupId}`);
    });
  });

  // One subscription covers every group's channel. This is what lets the
  // worker process (which has no socket connections of its own) broadcast
  // to clients connected to the API process — same bridge pattern as
  // StreamForge's Redis pub/sub -> WebSocket relay.
  redisSub.psubscribe("group-broadcast:*");
  redisSub.on(
  "pmessage",
  (_pattern: string, channel: string, raw: string) => {
    const groupId = channel.replace("group-broadcast:", "");
    try {
      const message = JSON.parse(raw);
      io.to(`group:${groupId}`).emit("new-message", message);
    } catch (err) {
      console.error("[socketBridge] failed to parse broadcast payload", err);
    }
  });

  return io;
}

export function getIO() {
  if (!io) throw new Error("Socket.IO not initialized — call initSocketBridge first");
  return io;
}