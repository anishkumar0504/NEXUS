import { Worker } from "bullmq";
import { createBullConnection } from "../redis/redis.js";
import { runMessagePipeline } from "./messagePipeline.js";
import { agentQueue, MessageJobData } from "../queues/queues.js";
import { extractMentions } from "../lib/agentDispatcher.js";

export const messageWorker = new Worker<MessageJobData>(
  "message-pipeline",
  async (job) => {
    const { groupId, content, senderType, userId, agentId, tempId } = job.data;

    const saved = await runMessagePipeline({
      tempId,
      groupId,
      content,
      senderType,
      userId,
      agentId,
      createdAt: new Date().toISOString(),
    });

    // Only the user's own message can trigger an agent — avoids agents
    // re-triggering each other off of @mentions inside their own replies.
    if (senderType === "USER") {
      const mentions = extractMentions(saved.content);
      for (const agentName of mentions) {
        const invocationId = `agent-${saved.id}-${agentName}`;
        await agentQueue.add(
          "dispatch-agent",
          {
            groupId,
            agentName,
            prompt: saved.content,
            triggeringUserId: userId!,
            tempId: invocationId,
          },
          { jobId: invocationId },
        );
      }
    }

    return saved;
  },
  { connection: createBullConnection(), concurrency: 10 },
);

// BullMQ retains job failures; connection errors need no console handler.
messageWorker.on("error", () => {});
