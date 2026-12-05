import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  beforeAll,
  afterAll,
} from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { io, type Socket } from "socket.io-client";
import { app } from "../server/app.js";
import { initSocketBridge } from "../server/socketBridge.js";

const { mockGetUser, mockPrisma, mockTavilySearch, mockGenerateContentStream } =
  vi.hoisted(() => ({
    mockGetUser: vi.fn(),
    mockPrisma: {
      user: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
      conversation: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
        create: vi.fn(),
        delete: vi.fn(),
      },
      message: { createMany: vi.fn(), deleteMany: vi.fn() },
      groupMember: { findUnique: vi.fn() },
      $transaction: vi.fn(),
    },
    mockTavilySearch: vi.fn(),
    mockGenerateContentStream: vi.fn(),
  }));

vi.mock("../lib/client.js", () => ({
  supabase: { auth: { getUser: mockGetUser } },
}));
vi.mock("../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("@tavily/core", () => ({
  tavily: () => ({ search: mockTavilySearch }),
}));
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContentStream: mockGenerateContentStream };
  },
}));
vi.mock("../queues/queues.js", () => ({ messageQueue: { add: vi.fn() } }));
vi.mock("../redis/redis.js", () => ({
  redisSub: { psubscribe: vi.fn(), on: vi.fn() },
}));

const VALID_TOKEN = "valid-jwt-token";
const USER_ID = "supabase-uuid-123";
const CONV_ID = "conv_cuid_abc";

const FAKE_SEARCH_RESULTS = [
  { url: "https://example.com", title: "Example", content: "Some content" },
  { url: "https://wiki.com", title: "Wiki", content: "More content" },
];

async function* fakeStream(chunks: string[]) {
  for (const chunk of chunks) yield { text: chunk };
}

function mockValidAuth() {
  mockGetUser.mockResolvedValue({
    data: {
      user: {
        id: USER_ID,
        email: "anish@example.com",
        app_metadata: { provider: "github" },
        user_metadata: { full_name: "Anish" },
      },
    },
    error: null,
  });
  mockPrisma.user.findUnique.mockResolvedValue({
    id: USER_ID,
    email: "anish@example.com",
    name: "Anish",
    provider: "GitHub",
  });
}

function mockInvalidAuth() {
  mockGetUser.mockResolvedValue({
    data: { user: null },
    error: { message: "Invalid token" },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.$transaction.mockImplementation((writes: Promise<unknown>[]) =>
    Promise.all(writes),
  );
  mockTavilySearch.mockResolvedValue({ results: FAKE_SEARCH_RESULTS });
});

describe("Auth Middleware", () => {
  it("returns 401 when no Authorization header is sent", async () => {
    const res = await request(app).get("/conversations");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("No token provided");
  });

  it("returns 401 when token is invalid", async () => {
    mockInvalidAuth();
    const res = await request(app)
      .get("/conversations")
      .set("Authorization", "Bearer bad-token");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Unauthorized");
  });

  it("creates user in DB on first login", async () => {
    // Supabase returns valid user
    mockGetUser.mockResolvedValue({
      data: {
        user: {
          id: USER_ID,
          email: "new@example.com",
          app_metadata: { provider: "google" },
          user_metadata: { full_name: "New User" },
        },
      },
      error: null,
    });
    // User does NOT exist in DB yet
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.create.mockResolvedValue({
      id: USER_ID,
      email: "new@example.com",
      name: "New User",
      provider: "Google",
    });
    mockPrisma.conversation.findMany.mockResolvedValue([]);

    const res = await request(app)
      .get("/conversations")
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(mockPrisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          id: USER_ID,
          email: "new@example.com",
          provider: "Google",
        }),
      }),
    );
    expect(res.status).toBe(200);
  });

  it("does not create user if they already exist in DB", async () => {
    mockValidAuth();
    mockPrisma.conversation.findMany.mockResolvedValue([]);

    await request(app)
      .get("/conversations")
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(mockPrisma.user.create).not.toHaveBeenCalled();
  });
});

describe("GET /conversations", () => {
  it("returns empty array when user has no conversations", async () => {
    mockValidAuth();
    mockPrisma.conversation.findMany.mockResolvedValue([]);

    const res = await request(app)
      .get("/conversations")
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.conversations).toEqual([]);
  });

  it("returns list of conversations with preview message", async () => {
    mockValidAuth();
    const fakeConvs = [
      {
        id: CONV_ID,
        title: "What is AI?",
        userId: USER_ID,
        createdAt: new Date().toISOString(),
        messages: [{ id: "msg1", content: "What is AI?", role: "USER" }],
      },
    ];
    mockPrisma.conversation.findMany.mockResolvedValue(fakeConvs);

    const res = await request(app)
      .get("/conversations")
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0].title).toBe("What is AI?");
    expect(res.body.conversations[0].messages[0].role).toBe("USER");
  });

  it("only queries conversations belonging to the authenticated user", async () => {
    mockValidAuth();
    mockPrisma.conversation.findMany.mockResolvedValue([]);

    await request(app)
      .get("/conversations")
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(mockPrisma.conversation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: USER_ID },
      }),
    );
  });
});

describe("GET /conversation/:conversationId", () => {
  it("returns full conversation with all messages", async () => {
    mockValidAuth();
    const fakeConv = {
      id: CONV_ID,
      title: "What is AI?",
      userId: USER_ID,
      createdAt: new Date().toISOString(),
      messages: [
        { id: "msg1", content: "What is AI?", role: "USER", sources: null },
        {
          id: "msg2",
          content: "<ANSWER>AI stands for...</ANSWER>",
          role: "ASSISTANT",
          sources: [],
        },
      ],
    };
    mockPrisma.conversation.findUnique.mockResolvedValue(fakeConv);

    const res = await request(app)
      .get(`/conversation/${CONV_ID}`)
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.conversation.id).toBe(CONV_ID);
    expect(res.body.conversation.messages).toHaveLength(2);
  });

  it("returns 404 when conversation does not exist", async () => {
    mockValidAuth();
    mockPrisma.conversation.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .get(`/conversation/nonexistent-id`)
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Conversation not found");
  });

  it("returns 403 when conversation belongs to a different user", async () => {
    mockValidAuth();
    mockPrisma.conversation.findUnique.mockResolvedValue({
      id: CONV_ID,
      title: "Someone else's chat",
      userId: "different-user-id", // different user
      messages: [],
    });

    const res = await request(app)
      .get(`/conversation/${CONV_ID}`)
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Forbidden");
  });
});

describe("POST /ask", () => {
  beforeEach(() => {
    mockValidAuth();
    mockGenerateContentStream.mockResolvedValue(
      fakeStream([
        "<ANSWER>",
        "AI is artificial intelligence.",
        "</ANSWER>",
        "\n<FOLLOW_UPS><question>Tell me more</question></FOLLOW_UPS>",
      ]),
    );
    mockPrisma.conversation.create.mockResolvedValue({
      id: CONV_ID,
      title: "What is AI?",
      userId: USER_ID,
    });
  });

  it("returns 400 when query is empty", async () => {
    const res = await request(app)
      .post("/ask")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ query: "" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Query is required");
  });

  it("returns 400 when query is missing", async () => {
    const res = await request(app)
      .post("/ask")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Query is required");
  });

  it("streams a response with sources and conversation ID", async () => {
    const res = await request(app)
      .post("/ask")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ query: "What is AI?" });

    expect(res.status).toBe(200);
    // Response is plain text stream
    expect(res.headers["content-type"]).toMatch(/text\/plain/);
    // Should contain the sources block
    expect(res.text).toContain("<SOURCES>");
    expect(res.text).toContain("</SOURCES>");
    // Should contain the conversation ID
    expect(res.text).toContain(`<CONV_ID>${CONV_ID}</CONV_ID>`);
  });

  it("calls Tavily search with the query", async () => {
    await request(app)
      .post("/ask")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ query: "What is AI?" });

    expect(mockTavilySearch).toHaveBeenCalledWith("What is AI?", {
      searchDepth: "advanced",
    });
  });

  it("saves conversation to DB with correct userId", async () => {
    await request(app)
      .post("/ask")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ query: "What is AI?" });

    expect(mockPrisma.conversation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: USER_ID,
          title: "What is AI?",
        }),
      }),
    );
  });

  it("fetches fresh sources when a query is repeated", async () => {
    mockGenerateContentStream.mockImplementation(async () =>
      fakeStream(["A fresh answer"]),
    );
    for (let i = 0; i < 2; i++) {
      await request(app)
        .post("/ask")
        .set("Authorization", `Bearer ${VALID_TOKEN}`)
        .send({ query: "What is AI?" })
        .expect(200);
    }
    expect(mockTavilySearch).toHaveBeenCalledTimes(2);
  });

  it("ends an interrupted stream with a safe error and saves no incomplete answer", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(
      (async function* () {
        yield { text: "A partial answer" };
        throw new Error("Upstream disconnected");
      })(),
    );

    const response = await request(app)
      .post("/ask")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ query: "What is AI?" });
    expect(response.status).toBe(200);
    expect(response.text).toContain("A partial answer");
    expect(response.text).toContain("[Error occurred]");
    expect(mockPrisma.conversation.create).not.toHaveBeenCalled();
  });

  it("sources in the response are valid JSON array", async () => {
    const res = await request(app)
      .post("/ask")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ query: "What is AI?" });

    const sourcesMatch = res.text.match(/<SOURCES>\n([\s\S]*?)\n<\/SOURCES>/);
    expect(sourcesMatch).not.toBeNull();
    const sources = JSON.parse(sourcesMatch![1]);
    expect(Array.isArray(sources)).toBe(true);
    expect(sources[0]).toHaveProperty("url");
  });

  it("returns 401 without auth token", async () => {
    const res = await request(app).post("/ask").send({ query: "What is AI?" });

    expect(res.status).toBe(401);
  });
});

describe("POST /ask/followup", () => {
  const existingConversation = {
    id: CONV_ID,
    title: "What is AI?",
    userId: USER_ID,
    messages: [
      {
        id: "msg1",
        content: "What is AI?",
        role: "USER",
        createdAt: new Date().toISOString(),
      },
      {
        id: "msg2",
        content: "<ANSWER>AI is artificial intelligence.</ANSWER>",
        role: "ASSISTANT",
        createdAt: new Date().toISOString(),
      },
    ],
  };

  beforeEach(() => {
    mockValidAuth();
    mockPrisma.conversation.findUnique.mockResolvedValue(existingConversation);
    mockPrisma.message.createMany.mockResolvedValue({ count: 2 });
    mockGenerateContentStream.mockResolvedValue(
      fakeStream(["<ANSWER>", "Qubits are quantum bits.", "</ANSWER>"]),
    );
  });

  it("returns 400 when conversationId is missing", async () => {
    const res = await request(app)
      .post("/ask/followup")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ query: "Tell me more" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("conversationId and query are required");
  });

  it("returns 400 when query is missing", async () => {
    const res = await request(app)
      .post("/ask/followup")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ conversationId: CONV_ID });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("conversationId and query are required");
  });

  it("returns 404 when conversation does not exist", async () => {
    mockPrisma.conversation.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post("/ask/followup")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ conversationId: "nonexistent", query: "Tell me more" });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Conversation not found");
  });

  it("returns 403 when conversation belongs to a different user", async () => {
    mockPrisma.conversation.findUnique.mockResolvedValue({
      ...existingConversation,
      userId: "someone-else",
    });

    const res = await request(app)
      .post("/ask/followup")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ conversationId: CONV_ID, query: "Tell me more" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Forbidden");
  });

  it("streams a response with sources", async () => {
    const res = await request(app)
      .post("/ask/followup")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ conversationId: CONV_ID, query: "Tell me more about qubits" });

    expect(res.status).toBe(200);
    expect(res.text).toContain("<SOURCES>");
    expect(res.text).toContain("</SOURCES>");
  });

  it("saves new USER and ASSISTANT messages to the existing conversation", async () => {
    await request(app)
      .post("/ask/followup")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ conversationId: CONV_ID, query: "Tell me more about qubits" });

    expect(mockPrisma.message.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            role: "USER",
            content: "Tell me more about qubits",
            conversationId: CONV_ID,
          }),
          expect.objectContaining({
            role: "ASSISTANT",
            conversationId: CONV_ID,
          }),
        ]),
      }),
    );
  });

  it("includes conversation history in the LLM prompt", async () => {
    await request(app)
      .post("/ask/followup")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ conversationId: CONV_ID, query: "Tell me more" });

    // generateContentStream should have been called with a prompt containing past messages
    const callArg = mockGenerateContentStream.mock.calls[0][0];
    expect(callArg.contents).toContain("What is AI?");
    expect(callArg.contents).toContain("AI is artificial intelligence");
  });
});

describe("DELETE /conversation/:conversationId", () => {
  beforeEach(() => {
    mockValidAuth();
  });

  it("deletes conversation and its messages successfully", async () => {
    mockPrisma.conversation.findUnique.mockResolvedValue({
      id: CONV_ID,
      userId: USER_ID,
      title: "What is AI?",
    });
    mockPrisma.message.deleteMany.mockResolvedValue({ count: 2 });
    mockPrisma.conversation.delete.mockResolvedValue({ id: CONV_ID });

    const res = await request(app)
      .delete(`/conversation/${CONV_ID}`)
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.message).toBe("Deleted successfully");
  });

  it("passes both deletes to a single transaction", async () => {
    mockPrisma.conversation.findUnique.mockResolvedValue({
      id: CONV_ID,
      userId: USER_ID,
    });
    const deleteMessages = Promise.resolve({ count: 3 });
    const deleteConversation = Promise.resolve({ id: CONV_ID });
    mockPrisma.message.deleteMany.mockReturnValue(deleteMessages);
    mockPrisma.conversation.delete.mockReturnValue(deleteConversation);

    await request(app)
      .delete(`/conversation/${CONV_ID}`)
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .expect(200);
    expect(mockPrisma.$transaction).toHaveBeenCalledWith([
      deleteMessages,
      deleteConversation,
    ]);
  });

  it("returns 404 when conversation does not exist", async () => {
    mockPrisma.conversation.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .delete(`/conversation/nonexistent`)
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Conversation not found");
  });

  it("returns 403 when conversation belongs to a different user", async () => {
    mockPrisma.conversation.findUnique.mockResolvedValue({
      id: CONV_ID,
      userId: "another-user",
      title: "Not yours",
    });

    const res = await request(app)
      .delete(`/conversation/${CONV_ID}`)
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Forbidden");
  });

  it("returns 401 without auth token", async () => {
    const res = await request(app).delete(`/conversation/${CONV_ID}`);
    expect(res.status).toBe(401);
  });
});

describe("Live group subscriptions", () => {
  const server = createServer(app);
  const bridge = initSocketBridge(server);
  let address: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await bridge.close();
  });

  function connect(token?: string) {
    return io(address, {
      auth: { token },
      transports: ["websocket"],
      reconnection: false,
    });
  }

  function connected(client: Socket) {
    return new Promise<void>((resolve, reject) => {
      client.once("connect", resolve);
      client.once("connect_error", reject);
    });
  }

  it("rejects a socket without a token", async () => {
    const client = connect();
    try {
      await expect(connected(client)).rejects.toThrow(
        "Authentication required",
      );
      expect(mockGetUser).not.toHaveBeenCalled();
    } finally {
      client.disconnect();
    }
  });

  it("rejects an invalid Supabase token", async () => {
    mockInvalidAuth();
    const client = connect("invalid");
    try {
      await expect(connected(client)).rejects.toThrow(
        "Authentication required",
      );
    } finally {
      client.disconnect();
    }
  });

  it("denies authenticated non-members and joins authenticated members using their app user ID", async () => {
    mockValidAuth();
    mockPrisma.user.findUnique.mockResolvedValue({ id: "legacy-db-id" });
    mockPrisma.groupMember.findUnique.mockImplementation(({ where }) =>
      Promise.resolve(
        where.groupChatId_userId.groupChatId === "member-group"
          ? { id: "member" }
          : null,
      ),
    );
    const client = connect(VALID_TOKEN);
    try {
      await connected(client);
      const denied = await client
        .timeout(1000)
        .emitWithAck("join-group", "other-group");
      expect(denied).toEqual({
        ok: false,
        error: "Not a member of this group",
      });
      expect(bridge.sockets.adapter.rooms.has("group:other-group")).toBe(false);
      const allowed = await client
        .timeout(1000)
        .emitWithAck("join-group", "member-group");
      expect(allowed).toEqual({ ok: true });
      expect(mockPrisma.groupMember.findUnique).toHaveBeenCalledWith({
        where: {
          groupChatId_userId: {
            groupChatId: "member-group",
            userId: "legacy-db-id",
          },
        },
        select: { id: true },
      });
      expect(
        bridge.sockets.adapter.rooms.get("group:member-group")?.has(client.id!),
      ).toBe(true);
    } finally {
      client.disconnect();
    }
  });
});
