import dotenv from "dotenv";
dotenv.config({ quiet: true });

import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import askRouter from "../routes/ask.js";
import conversationsRouter, {
  listConversations,
} from "../routes/conversations.js";
import { requireAuth } from "../middleware/auth.js";
import groupRouter from "../routes/group.js";

const app = express();
app.use(cors());
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.use("/ask", askRouter);
app.use("/conversation", conversationsRouter);
app.get("/conversations", requireAuth, listConversations);
app.use("/groups", groupRouter);
// 404 for unknown routes
app.use((req, res) => {
  res.status(404).json({ error: `Not found: ${req.method} ${req.path}` });
});

// Error handler
const handleError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Internal server error" });
};
app.use(handleError);
export { app };
