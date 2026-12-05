import { messageId } from "../lib/messageId.js";
import { Worker } from "bullmq";
import { createBullConnection } from "../redis/redis.js";
import { runMessagePipeline } from "./messagePipeline.js";
import { AgentJobData } from "../queues/queues.js";
import { runAgent, AGENT_NAMES, AgentName } from "../lib/agentDispatcher.js";
import { prisma } from "../lib/prisma.js";
import { getIO } from "../server/socketBridge.js";
import {
  runResearch,
  type ResearchCallbacks,
} from "../lib/researchPipeline.js";

function isValidAgentName(name: string): name is AgentName {
  return AGENT_NAMES.includes(name as AgentName);
}

export const agentWorker = new Worker<AgentJobData>(
  "agent-dispatch",
  async (job) => {
    const { groupId, agentName, prompt, tempId, triggeringUserId } = job.data;

    if (!isValidAgentName(agentName)) {
      throw new Error(
        `Invalid agent name: ${agentName}. Must be one of: ${AGENT_NAMES.join(", ")}`,
      );
    }

    const existing = await prisma.groupMessage.findUnique({
      where: { id: messageId(groupId, "AGENT", tempId) },
    });
    if (existing) {
      return runMessagePipeline({
        tempId,
        groupId,
        content: existing.content,
        senderType: "AGENT",
        triggeringUserId,
        createdAt: existing.createdAt.toISOString(),
      });
    }

    let content: string;
    let agentId: string | undefined;
    type MessageSources = {
      image?: string | null;
      citations?: {
        title: string;
        url: string;
        content?: string;
      }[];
      followUpQuestions?: string[];
      mindMapImage?: string | null;
    };

    let sources: MessageSources | null = null;
    try {
      if (agentName === "research") {
        const io = getIO();

        const callbacks: ResearchCallbacks = {
          onStep: (step) => {
            io.to(`group:${groupId}`).emit("research:step", {
              jobId: job.id,
              ...step,
            });
          },
          onComplete: (result) => {
            io.to(`group:${groupId}`).emit("research:complete", {
              jobId: job.id,
              result,
            });
          },
          onError: (error) => {
            io.to(`group:${groupId}`).emit("research:error", {
              jobId: job.id,
              error,
            });
          },
        };

        const result = await runResearch(prompt, callbacks);
        content = result.answer;
        sources = result.mindMapImageUrl
          ? { image: result.mindMapImageUrl }
          : null;

        const agent = await prisma.agent.findUnique({
          where: { name: "research" },
        });
        agentId = agent?.id;
      } else {
        const result = await runAgent(
          agentName,
          groupId,
          prompt,
          triggeringUserId,
        );
        content = result.content;
        agentId = result.agentId;
        sources = result.sources || null;
      }
    } catch (err: any) {
      content = `Agent @${agentName} failed: ${err.message}`;
      const agent = await prisma.agent.findUnique({
        where: { name: agentName },
      });
      agentId = agent?.id;
    }

    return runMessagePipeline({
      tempId,
      groupId,
      content,
      senderType: "AGENT",
      agentId,
      sources,
      triggeringUserId,
      createdAt: new Date().toISOString(),
    });
  },
  { connection: createBullConnection(), concurrency: 5 },
);

// BullMQ retains job failures; connection errors need no console handler.
agentWorker.on("error", () => {});
