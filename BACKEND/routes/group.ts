import express from "express";
import { requireAuth } from "../middleware/auth.js";
import {
  createGroup,
  joinGroup,
  getGroup,
  postMessage,
  getMessages,
  getUserGroups,
} from "../controllers/groupController.js";

const groupRouter = express.Router();

groupRouter.use(requireAuth);
groupRouter.get("/", getUserGroups); // New route - place before parameterized routes

groupRouter.post("/", createGroup);
groupRouter.post("/:groupId/join", joinGroup);
groupRouter.get("/:groupId", getGroup);
groupRouter.post("/:groupId/message", postMessage);
groupRouter.get("/:groupId/messages", getMessages);

export default groupRouter;
