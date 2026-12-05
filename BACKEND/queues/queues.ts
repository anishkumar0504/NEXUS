import { Queue } from "bullmq";
import { createBullConnection } from "../redis/redis.js";

export interface MessageJobData {
  groupId: string;
  content: string;
  senderType: "USER" | "AGENT";
  userId?: string;
  agentId?: string;
  tempId: string;
  socketId?: string;
}

export interface AgentJobData {
  groupId: string;
  agentName: string;
  prompt: string;
  triggeringUserId: string;
  tempId: string;
  socketId?: string;
}

export const messageQueue = new Queue<MessageJobData>("message-pipeline", {
  connection: createBullConnection(),
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 1000 },
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
});

// Agent calls run separately from user-message processing.
export const agentQueue = new Queue<AgentJobData>("agent-dispatch", {
  connection: createBullConnection(),
  defaultJobOptions: {
    attempts: 1, // failures are handled explicitly in the worker, no blind retry
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
});

// Queue operations still reject on failure without printing connection events.
messageQueue.on("error", () => {});
agentQueue.on("error", () => {});
