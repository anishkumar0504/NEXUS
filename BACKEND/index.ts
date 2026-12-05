import { createServer } from "node:http";
import { startKeepAlive } from "./lib/keepAlive.js";
import { app } from "./server/app.js";
import { initSocketBridge } from "./server/socketBridge.js";
import "./workers/messageWorker.js";
import "./workers/agentWorker.js";

const httpServer = createServer(app);
initSocketBridge(httpServer);
httpServer.listen(process.env.PORT || 3000, startKeepAlive);
