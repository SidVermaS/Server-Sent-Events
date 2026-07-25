# Server-Sent Events — the "ChatGPT typing effect", explained

This is a tiny app that looks like ChatGPT. You type a prompt, and the answer
appears one word at a time.

There is no typing animation. No CSS trick. No `setInterval` on the frontend.
The server is sending you one word at a time over a single connection that it
refuses to hang up — and the browser paints each word the moment it lands.

That mechanism is called **Server-Sent Events (SSE)**, and it is about 3 lines
of code you don't already know.

<img src="docs/sse.png" alt="One request, many responses" width="320" />

## The one idea

Normal HTTP is **one request → one response**. You ask, the server answers, the
connection closes. Done.

SSE is **one request → many responses**. You ask once, and the server keeps the
connection open and dribbles data down it for as long as it likes.

That's it. Everything below is detail.

## Run it

You need either Docker, or Node.js 24+.

```sh
docker compose up
```

```sh
npm install && npm run dev
```

Then open **http://localhost:3000** and hit Send.

## See the raw stream

Before reading any code, look at what actually comes down the wire:

```sh
curl -N "http://localhost:3000/chat?q=hello"
```

`-N` disables curl's buffering, so you see it arrive live. You'll get:

```
data: Happy

data: birthday

data: to

...

event: done
data: end
```

That is the entire SSE protocol. Plain text, `data: ` prefix, blank line
between messages.

## The wire format

SSE is a text protocol with exactly five things in it:

| Line | Meaning |
| --- | --- |
| `data: hello` | the payload |
| *(blank line)* | **ends the message** — without it nothing is delivered |
| `event: done` | names the message, so the client can listen for it specifically |
| `id: 42` | tags the message; browser sends it back as `Last-Event-ID` on reconnect |
| `retry: 5000` | tells the browser how long to wait before reconnecting |
| `: anything` | a comment — ignored by the client, used as a heartbeat |

Two rules that catch everyone:

1. **The blank line is the delimiter.** `data: hi\n` sends nothing. It has to be
   `data: hi\n\n`. This is why every SSE example you've ever seen ends in `\n\n`.
2. **One leading space after the colon is stripped.** `data: hi` and `data:hi`
   both give you `hi`.

Multiple `data:` lines in a row belong to the same message and get joined with
newlines — that's how you send multi-line text.

## The server — `src/server.js`

### 1. The headers

```js
res.setHeader("Content-Type", "text/event-stream");
res.setHeader("Cache-Control", "no-cache");
res.setHeader("Connection", "keep-alive");
res.setHeader("X-Accel-Buffering", "no");
res.flushHeaders();
```

- `text/event-stream` is the whole handshake. This one header is what makes the
  browser treat the response as a stream instead of a document.
- `no-cache` stops a proxy or the browser from serving you a stale stream.
- `keep-alive` asks for the connection not to be torn down. HTTP/1.1 does this
  by default, but say it anyway — it documents intent.
- `X-Accel-Buffering: no` is the one that saves you in production. nginx buffers
  responses by default, which means it will happily collect your entire stream
  and deliver it in one lump at the end. Your beautiful token streaming works on
  localhost and dies on deploy. This header turns it off.
- `res.flushHeaders()` sends the headers *now* instead of waiting for the first
  write. Without it the browser waits for your first token before it even knows
  a stream has begun.

### 2. The fake model

```js
async function* generateTokens(prompt) {
  await pause(FIRST_TOKEN_MS);

  for (const word of ANSWER.split(/\s+/)) {
    yield word + " ";
    await pause(TOKEN_MS);
  }
}
```

An **async generator** — a function that produces values over time instead of
returning them all at once. `async function*` + `yield`.

This is deliberately shaped like a real SDK stream, because that's exactly what
the OpenAI and Anthropic clients hand you. Swapping the fake for a real model is
a one-line change and *nothing else in the file moves.* That's the point of the
comment above it.

`FIRST_TOKEN_MS` mimics **time to first token** — real models think before they
speak. `TOKEN_MS` is the gap between words.

### 3. The loop

```js
for await (const token of generateTokens(req.query.q)) {
  if (!open) return;
  res.write(`data: ${token}\n\n`);
}
```

`for await` pulls from the generator as values become available. Every iteration
writes one SSE message. **`res.write()`, not `res.send()`** — `send()` would end
the response after the first word.

This loop *is* the streaming. There is nothing else.

### 4. Ending it

```js
res.write("event: done\ndata: end\n\n");
res.end();
```

A named event, then close. The name matters — see the footgun below.

### 5. Cleaning up

```js
let open = true;
req.on("close", () => {
  open = false;
});
```

If the user closes the tab mid-stream, `req.on("close")` fires. The flag stops
the loop on its next iteration so you aren't generating tokens for a browser
that left. With a real model, this is the difference between a rounding error
and a bill.

## The client — `public/index.html`

```js
const es = new EventSource("/chat?q=" + encodeURIComponent(q.value));

es.onmessage = (event) => {
  bot.insertBefore(el("span", "tok", event.data), caret);
};
```

`EventSource` is built into every browser. No library. It handles the parsing,
the buffering and the reconnecting for you.

`onmessage` fires once per SSE message. `event.data` is your token. Appending it
to the DOM is all the "animation" there is.

### The footgun

```js
es.addEventListener("done", () => {
  es.close();
});
```

**`EventSource` reconnects automatically.** That's a feature — it assumes any
dropped connection was an accident and silently redials after a few seconds.

But a finite stream ends *on purpose*. When your server calls `res.end()`, the
browser can't tell "finished" from "crashed", so it reconnects and streams the
whole answer again. And again. Forever.

The `done` event is the server saying *"I meant to stop."* `es.close()` is the
client agreeing. Delete that one line and watch your answer loop for eternity —
genuinely worth doing once, so you recognise it when it happens to you.

## Is SSE unidirectional?

Yes — the stream is one-way, server → client. But the *connection* is opened by
the client, and it does send data in that opening request:

```js
new EventSource("/chat?q=" + encodeURIComponent(q.value));
```

The prompt goes **up** in the query string. Tokens come **down** the stream. So
the client gets to speak exactly once, at handshake time. After that the channel
is one-way for its whole life. To send anything else, you make a separate
request.

The precise word is **simplex**.

## Where SSE fits

| | Direction | Connections | Reconnects itself | Binary |
| --- | --- | --- | --- | --- |
| **Polling** | both | new one every time | n/a | yes |
| **SSE** | server → client | one, held open | **yes, built in** | no, UTF-8 text |
| **WebSocket** | both ways | one, full-duplex | no, you write it | yes |

Reach for **SSE** when data flows one way: LLM tokens, notifications, live
scores, progress bars, log tails, price tickers.

Reach for **WebSockets** when the client also needs to push continuously: chat
where both sides type, multiplayer games, collaborative editing.

SSE's advantages are that it's plain HTTP — it works through firewalls and
proxies, needs no special server, and reconnects for free.

## Things that will bite you

- **nginx buffering.** Covered above. `X-Accel-Buffering: no`.
- **6 connections per domain.** Over HTTP/1.1 browsers cap concurrent
  connections at ~6 *per domain*, and an open SSE stream occupies one in every
  tab. Six tabs and your site stops loading. HTTP/2 multiplexes and effectively
  removes this — one more reason to serve SSE over HTTP/2.
- **`EventSource` can only send a GET.** No request body, no custom headers.
  This is why you can't set `Authorization: Bearer …` and end up using cookies
  or a query param. (Libraries like `fetch-event-source` work around it.)
- **Text only.** No binary. Base64 it, or use WebSockets.
- **Idle connections get killed.** Proxies drop connections that go quiet. For a
  long-lived stream, send a comment line every 20–30s as a heartbeat:
  `res.write(": ping\n\n")`. Not needed here — this stream is short.
- **Forgetting cleanup.** Always handle `req.on("close")`.

## Exercises

1. Change `TOKEN_MS` to `20`, then `500`. Watch the personality of the app change.
2. **Delete `es.close()`.** Watch it loop forever. Now you'll never forget it.
3. Stream characters instead of words: `ANSWER.split("")`. What does it cost?
4. Remove the `\n\n` from the `res.write` and make it `\n`. Nothing arrives —
   prove to yourself the blank line is the delimiter.
5. Kill the server mid-stream. Watch the browser reconnect on its own in the
   Network tab.
6. Add `id:` to each message. Reconnect and find `Last-Event-ID` in the request
   headers — this is how you resume a stream instead of restarting it.
7. Build the *infinite* version: a `/notifications` route that stores `res` in a
   `Map`, never calls `res.end()`, and heartbeats every 25 seconds. Add a
   `POST /notify` that pushes a message into an open stream.

## Swapping in a real model

Replace the body of `generateTokens` — the rest of the file is untouched:

```js
async function* generateTokens(prompt) {
  const stream = client.messages.stream({
    model: "claude-opus-5",
    max_tokens: 1024,
    messages: [{ role: "user", content: prompt }],
  });

  for await (const event of stream) {
    if (
      event.type === "content_block_delta" &&
      event.delta.type === "text_delta"
    ) {
      yield event.delta.text;
    }
  }
}
```

The `for await` loop in the route doesn't change. The headers don't change. The
frontend doesn't change. That is the whole reason to shape the fake like the
real thing.

## Files

```
src/server.js       server, /chat route, and the fake model
public/index.html   the UI and the EventSource client
public/style.css    styling
```

Everything is plain ES modules — no TypeScript, no build step, no bundler.

## Note on hot reload

The source is bind-mounted, so `node --watch` restarts the server when you save.
On macOS this occasionally races: the container restarts and re-reads the file
*before* the change is visible through the mount, so you'll see old behaviour
from correct-looking code. If that happens, `docker compose restart app`, or run
`npm run dev` on the host instead.
