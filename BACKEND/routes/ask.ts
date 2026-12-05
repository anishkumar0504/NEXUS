import { Router, type Response } from "express";
import { tavily } from "@tavily/core";
import {
  PROMPT_TEMPLATE,
  SYSTEM_PROMPT,
  FOLLOWUP_PROMPT_TEMPLATE,
} from "../prompt/prompt.js";
import { GoogleGenAI } from "@google/genai";
import { prisma } from "../lib/prisma.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();

const tavilyClient = tavily({
  apiKey: process.env.TAVILY_API_KEY!,
});

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY!,
});

const PRIMARY_MODEL = "gemini-3.1-flash-lite";

// Both environment variable names are supported for existing deployments.
const FALLBACK_MODELS = [
  ...(process.env.GEMINI_FALLBACK_MODELS || "")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean),

  ...(process.env.GEMINI_FALLBACK_MODEL
    ? [process.env.GEMINI_FALLBACK_MODEL.trim()]
    : []),
].filter(Boolean);

const MODELS = [...new Set([PRIMARY_MODEL, ...FALLBACK_MODELS])];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isRetryable = (error: any) =>
  [429, 500, 502, 503, 504].includes(Number(error?.status ?? error?.code));

const isModelUnavailable = (error: any) =>
  Number(error?.status ?? error?.code) === 404;

function fillTemplate(template: string, values: Record<string, string>) {
  return template.replace(
    /\{(WEB_SEARCH_RESULTS|USER_QUERY|CONVERSATION_HISTORY)\}/g,
    (match, key) => (key in values ? values[key] : match),
  );
}

async function getSearchResults(query: string) {
  const webSearchResponse = await tavilyClient.search(query, {
    searchDepth: "advanced",
  });

  return webSearchResponse.results;
}

async function openStream(prompt: string) {
  let lastError: any;

  for (const model of MODELS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const stream = await ai.models.generateContentStream({
          model,
          contents: prompt,
          config: {
            systemInstruction: SYSTEM_PROMPT,
          },
        });

        const it = stream[Symbol.asyncIterator]();

        // Fetch the first chunk before sending anything
        // to the frontend. If this fails, fallback is safe.
        const first = await it.next();

        return { it, first };
      } catch (error: any) {
        lastError = error;

        // Invalid model: immediately try the next model.
        if (isModelUnavailable(error)) {
          break;
        }

        // Non-retryable errors should not be hidden.
        if (!isRetryable(error)) {
          throw error;
        }

        // Retry the same model before falling back.
        if (attempt < 2) {
          const delay = Math.pow(2, attempt) * 1000 + Math.random() * 300;

          await sleep(delay);
        }
      }
    }
  }

  throw lastError || new Error("All configured Gemini models failed");
}

// Once streaming begins, do not switch models,
// because that could duplicate partial output.

async function pipeAnswer(prompt: string, res: Response): Promise<string> {
  const { it, first } = await openStream(prompt);

  let fullAnswer = "";
  let r = first;

  while (!r.done) {
    const text = r.value.text ?? "";

    fullAnswer += text;

    if (text) {
      res.write(text);
    }

    r = await it.next();
  }

  return fullAnswer;
}

function fail(res: Response, err: any) {
  if (res.writableEnded) return;

  if (!res.headersSent) {
    res.removeHeader("Content-Type");
    res.removeHeader("Transfer-Encoding");

    const busy = isRetryable(err);

    if (busy) {
      res.setHeader("Retry-After", "5");
    }

    return res.status(busy ? 503 : 500).json({
      error: busy
        ? "AI model is busy, try again shortly"
        : "Something went wrong",
    });
  }

  res.write("\n[Error occurred]");
  res.end();
}

// POST /ask

router.post("/", requireAuth, async (req, res) => {
  try {
    const query: string = req.body.query;

    if (!query || query.trim() === "") {
      return res.status(400).json({
        error: "Query is required",
      });
    }

    res.setHeader("Content-Type", "text/plain");
    res.setHeader("Transfer-Encoding", "chunked");
    res.setHeader("Cache-Control", "no-cache");

    const webSearchResults = await getSearchResults(query.trim());

    const prompt = fillTemplate(PROMPT_TEMPLATE, {
      WEB_SEARCH_RESULTS: JSON.stringify(webSearchResults),
      USER_QUERY: query,
    });

    const fullAnswer = await pipeAnswer(prompt, res);

    const sources = webSearchResults.map((r: any) => ({
      url: r.url,
      title: r.title,
    }));

    res.write("\n<SOURCES>\n");
    res.write(JSON.stringify(sources));
    res.write("\n</SOURCES>\n");

    const conversation = await prisma.conversation.create({
      data: {
        title: query.slice(0, 100),
        userId: req.userId!,
        messages: {
          create: [
            {
              content: query,
              role: "USER",
            },
            {
              content: fullAnswer,
              role: "ASSISTANT",
              sources,
            },
          ],
        },
      },
    });

    res.write(`\n<CONV_ID>${conversation.id}</CONV_ID>\n`);

    res.end();
  } catch (err) {
    fail(res, err);
  }
});

// POST /ask/followup

router.post("/followup", requireAuth, async (req, res) => {
  try {
    const { conversationId, query } = req.body;

    if (!conversationId || !query) {
      return res.status(400).json({
        error: "conversationId and query are required",
      });
    }

    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        messages: {
          orderBy: { createdAt: "asc" },
        },
      },
    });

    if (!conversation) {
      return res.status(404).json({
        error: "Conversation not found",
      });
    }

    if (conversation.userId !== req.userId) {
      return res.status(403).json({
        error: "Forbidden",
      });
    }

    const webSearchResults = await getSearchResults(query.trim());

    const historyText = conversation.messages
      .map(
        (m: any) => `${m.role === "USER" ? "User" : "Assistant"}: ${m.content}`,
      )
      .join("\n\n");

    const prompt = fillTemplate(FOLLOWUP_PROMPT_TEMPLATE, {
      CONVERSATION_HISTORY: historyText,
      WEB_SEARCH_RESULTS: JSON.stringify(webSearchResults),
      USER_QUERY: query,
    });

    res.setHeader("Content-Type", "text/plain");
    res.setHeader("Transfer-Encoding", "chunked");
    res.setHeader("Cache-Control", "no-cache");

    const fullAnswer = await pipeAnswer(prompt, res);

    const sources = webSearchResults.map((r: any) => ({
      url: r.url,
      title: r.title,
    }));

    res.write("\n<SOURCES>\n");
    res.write(JSON.stringify(sources));
    res.write("\n</SOURCES>\n");

    await prisma.message.createMany({
      data: [
        {
          content: query,
          role: "USER",
          conversationId,
        },
        {
          content: fullAnswer,
          role: "ASSISTANT",
          sources,
          conversationId,
        },
      ],
    });

    res.end();
  } catch (err) {
    fail(res, err);
  }
});

export default router;
