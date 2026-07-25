import express from "express";
import { join } from "node:path";

const ANSWER = `Happy birthday to the person who has
heard every bad idea I've ever had and somehow
still picks up the phone. Thank you for a
decade of being the funniest, steadiest person
I know. Let's celebrate properly this weekend.`;

const FIRST_TOKEN_MS = 600;
const TOKEN_MS = 100;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Swap this for a real model call — nothing else changes.
async function* generateTokens(prompt) {
  await pause(FIRST_TOKEN_MS);

  for (const word of ANSWER.split(/\s+/)) {
    yield word + " ";
    await pause(TOKEN_MS);
  }
}

const app = express();

app.use(express.static(join(import.meta.dirname, "..", "public")));

app.get("/chat", async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  // Stops proxies like nginx from buffering the stream.
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  let open = true;
  req.on("close", () => {
    open = false;
  });

  for await (const token of generateTokens(req.query.q)) {
    if (!open) return;
    // The blank line (\n\n) is what ends one SSE message.
    res.write(`data: ${token}\n\n`);
  }

  // A named event the browser listens for so it can close the stream.
  res.write("event: done\ndata: end\n\n");
  res.end();
});

app.listen(3000, () => {
  console.log("http://localhost:3000");
});
