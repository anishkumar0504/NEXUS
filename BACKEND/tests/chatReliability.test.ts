import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeGroupMessages } from "../../frontend/src/lib/mergeGroupMessages.js";
import type { GroupMessage } from "../../frontend/src/lib/groupchat.js";
import { runMessagePipeline } from "../workers/messagePipeline.js";
import { messageId } from "../lib/messageId.js";
import "../workers/messageWorker.js";

const { processors, findUnique, findUniqueOrThrow, create, publish, enqueue } =
  vi.hoisted(() => ({
    processors: new Map<string, (job: { data: unknown }) => Promise<unknown>>(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    create: vi.fn(),
    publish: vi.fn(),
    enqueue: vi.fn(),
  }));

vi.mock("bullmq", () => ({
  Worker: class {
    constructor(
      name: string,
      run: (job: { data: unknown }) => Promise<unknown>,
    ) {
      processors.set(name, run);
    }
    on() {}
  },
}));

vi.mock("../queues/queues.js", () => ({ agentQueue: { add: enqueue } }));
vi.mock("../lib/agentDispatcher.js", () => ({
  extractMentions: () => ["nexus", "research"],
}));
vi.mock("../lib/prisma.js", () => ({
  prisma: { groupMessage: { findUnique, findUniqueOrThrow, create } },
}));
vi.mock("../redis/redis.js", () => ({
  redisCache: { publish, lpush: vi.fn(), ltrim: vi.fn(), expire: vi.fn() },
  createBullConnection: vi.fn(),
}));

const message = {
  tempId: "client-id",
  groupId: "group-id",
  senderType: "USER" as const,
  userId: "user-id",
  content: "@nexus @research Question",
  createdAt: "2026-05-01T00:00:00.000Z",
};

describe("Message retries", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const rows = new Map();
    findUnique.mockImplementation(
      async ({ where }) => rows.get(where.id) ?? null,
    );
    findUniqueOrThrow.mockImplementation(async ({ where }) => {
      const saved = rows.get(where.id);
      if (!saved) throw new Error("Missing message");
      return { ...saved, user: null, agent: null };
    });
    create.mockImplementation(async ({ data }) => {
      const saved = {
        ...data,
        sources: null,
        createdAt: new Date(message.createdAt),
      };
      rows.set(data.id, saved);
      return saved;
    });
    publish.mockResolvedValue(1);
    enqueue.mockResolvedValue({});
  });

  it("reuses a committed message after confirmation fails to publish", async () => {
    publish
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("Unreachable Redis"));
    await expect(runMessagePipeline(message)).rejects.toThrow(
      "Unreachable Redis",
    );

    const saved = await runMessagePipeline({
      ...message,
      content: "Retried with different content",
    });
    expect(saved.tempId).toBe(message.tempId);
    expect(create).toHaveBeenCalledTimes(1);
    expect(JSON.parse(publish.mock.calls.at(-1)![1])).toMatchObject({
      id: saved.id,
      tempId: message.tempId,
      content: message.content,
      pending: false,
    });
  });

  it("reuses agent job IDs when dispatch fails after an earlier agent was queued", async () => {
    enqueue
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("Queue unavailable"));
    const run = processors.get("message-pipeline")!;
    await expect(run({ data: message })).rejects.toThrow("Queue unavailable");
    await run({ data: message });

    expect(create).toHaveBeenCalledTimes(1);
    const first = enqueue.mock.calls[0][2].jobId;
    const second = enqueue.mock.calls[1][2].jobId;
    expect(first).not.toBe(second);
    expect(
      enqueue.mock.calls.map(([, data, options]) => [
        data.tempId,
        options.jobId,
      ]),
    ).toEqual([
      [first, first],
      [second, second],
      [first, first],
      [second, second],
    ]);
  });

  it("does not reuse another sender's message ID", () => {
    const id = messageId(
      message.groupId,
      "USER",
      message.tempId,
      message.userId,
    );
    expect(
      messageId(message.groupId, "USER", message.tempId, "another-user"),
    ).not.toBe(id);
    expect(
      messageId("another-group", "USER", message.tempId, message.userId),
    ).not.toBe(id);
  });
});

describe("Reconnect reconciliation", () => {
  const optimistic: GroupMessage = {
    id: message.tempId,
    tempId: message.tempId,
    groupChatId: message.groupId,
    senderType: "USER",
    userId: message.userId,
    content: message.content,
    createdAt: message.createdAt,
    sources: null,
    agentId: null,
    user: null,
    pending: true,
  };
  const saved = { ...optimistic, id: "saved-id", pending: false };

  it("merges persisted history and ignores a late pending event", () => {
    const history = mergeGroupMessages([optimistic], [saved]);
    expect(history).toEqual([saved]);
    expect(mergeGroupMessages(history, [optimistic])).toEqual([saved]);
  });

  it("keeps messages from other senders that use the same client ID", () => {
    const other = { ...saved, id: "another-id", userId: "another-user" };
    expect(mergeGroupMessages([optimistic], [other, saved])).toHaveLength(2);
  });
});
