import { Redis } from "ioredis";

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

export function createBullConnection() {
  const connection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
  // ioredis prints unhandled connection events. Commands and jobs keep their error handling.
  connection.on("error", () => {});
  return connection;
}

export const redisCache = createBullConnection();

// Subscriptions require their own Redis connection.
export const redisSub = createBullConnection();
