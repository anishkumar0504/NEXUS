import { messageId } from "../lib/messageId.js";

import { prisma } from "../lib/prisma.js";
import { redisCache } from "../redis/redis.js";
import { Prisma } from "../generated/prisma/client.js";

const CACHE_TTL_SECONDS = 60 * 10;
const CACHE_MAX_MESSAGES = 50;
const BROADCAST_CHANNEL_PREFIX = "group-broadcast:";

export interface PipelineMessage {
  tempId: string;
  groupId: string;
  groupChatId?: string;
  content: string;
  senderType: "USER" | "AGENT" | "SYSTEM";
  userId?: string;
  agentId?: string;
  sources?: {
    image?: string | null;
    citations?: {
      title: string;
      url: string;
      content?: string;
    }[];
    followUpQuestions?: string[];
    mindMapImage?: string | null;
  } | null;
  triggeringUserId?: string;
  createdAt: string;
  id?: string;
  pending?: boolean;
  user?: any;
  agent?: any;
}

function cacheKey(groupId: string) {
  return `group:${groupId}:messages`;
}

export async function cacheMessage(message: PipelineMessage) {
  const key = cacheKey(message.groupId);
  await redisCache.lpush(key, JSON.stringify(message));
  await redisCache.ltrim(key, 0, CACHE_MAX_MESSAGES - 1);
  await redisCache.expire(key, CACHE_TTL_SECONDS);
}

export async function broadcastMessage(message: PipelineMessage) {
  const channel = `${BROADCAST_CHANNEL_PREFIX}${message.groupId}`;
  await redisCache.publish(channel, JSON.stringify(message));
}

async function persistMessage(id: string, message: PipelineMessage) {
  try {
    return await prisma.groupMessage.create({
      data: {
        id,
        tempId: message.tempId,
        content: message.content,
        groupChatId: message.groupId,
        senderType: message.senderType,
        userId: message.userId,
        agentId: message.agentId,
        sources: message.sources ?? Prisma.DbNull,
        triggeringUserId: message.triggeringUserId || null,
      },
    });
  } catch (err) {
    // A stalled job may overlap a retry. Use the record written by the first worker.
    if (
      !(err instanceof Prisma.PrismaClientKnownRequestError) ||
      err.code !== "P2002"
    )
      throw err;
    return prisma.groupMessage.findUniqueOrThrow({ where: { id } });
  }
}

export async function runMessagePipeline(message: PipelineMessage) {
  const id = messageId(
    message.groupId,
    message.senderType,
    message.tempId,
    message.userId,
  );
  let saved = await prisma.groupMessage.findUnique({ where: { id } });

  if (!saved) {
    const pending = {
      ...message,
      id,
      groupChatId: message.groupId,
      pending: true,
    };
    await cacheMessage(pending);
    await broadcastMessage(pending);
    saved = await persistMessage(id, message);
  }

  const fullMessage = await prisma.groupMessage.findUniqueOrThrow({
    where: { id },
    include: { user: true, agent: true },
  });

  const confirmed: PipelineMessage = {
    ...message,
    id,
    groupChatId: saved.groupChatId,
    content: saved.content,
    sources: saved.sources as PipelineMessage["sources"],
    createdAt: saved.createdAt.toISOString(),
    agentId: saved.agentId ?? undefined,
    triggeringUserId: saved.triggeringUserId ?? undefined,
    user: fullMessage.user,
    agent: fullMessage.agent,
    pending: false,
  };

  await cacheMessage(confirmed);
  await broadcastMessage(confirmed);
  return saved;
}
