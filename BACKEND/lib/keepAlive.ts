import cron from "node-cron";
import { prisma } from "./prisma.js";

export function startKeepAlive() {
  cron.schedule("0 0 * * *", async () => {
    try {
      await prisma.searchCache.findFirst({ select: { query: true } });
    } catch {
      // The next scheduled ping will try again.
    }
  });
}
