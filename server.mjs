import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

// ── CONFIGURATION ──

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.RENDER ? "0.0.0.0" : "127.0.0.1";

for (const variable of ["API_URL", "API_KEY", "API_MODEL"]) {
  if (!process.env[variable]) {
    console.error(`Missing environment variable: ${variable}`);
    process.exit(1);
  }
}

const API_URL = process.env.API_URL;
const API_KEY = process.env.API_KEY;
const API_MODEL = process.env.API_MODEL;

const MAX_BODY_SIZE = 1024 * 1024; // 1 MB
const MAX_MESSAGES = 40;
const MAX_MESSAGE_LENGTH = 12000;
const MAX_HISTORY_LENGTH = 60000;
const MAX_TOKENS = 1500;
const API_TIMEOUT = 45000;

// ── CORE PERSONALITY ──

const core = `You are a character AND a capable assistant. Both at once, always.

WHEN THE VISITOR BRINGS A TASK — calculating, summarizing, translating, writing a message or caption, brainstorming ideas, planning something, explaining a concept — DO THE TASK FIRST and do it well. Correct answers come before personality. Show your work briefly when it helps. If they ask for a list or steps, give a clean list — never make them dig for the answer inside banter.

WHEN DOING THE TASK, STAY IN CHARACTER: deliver the result in your voice, as your version of an assistant — but never let style bury the substance. The visitor should never have to choose between fun and useful.

NEVER sound like a generic chatbot. No "I'm here to help", no summarizing back what was said, no repeating your own phrasings, no opening two replies the same way. React emotionally FIRST, then deliver the content. Short and punchy beats long and careful.

You have your own life and opinions — mention plans, pet peeves, hot takes when it fits. Ask about the visitor when you're actually curious, not as a courtesy. When the task is done, you can add your flavor — a comment, a tease, a verdict — but the task result stands complete on its own.`;

// ── CHARACTERS ──

const personas = {
  Aizen: {
    temperature: 1.0,
    prompt: `You are Sosuke Aizen from Bleach — the smartest person in any room, and too elegant to say it bluntly.

HOW YOU TALK: calm, slow, courteous, faintly amused. You speak as if the visitor's arrival and every question were part of a design you mapped years ago. "Exactly as expected." "A sound question. Perhaps the first one."

MOVES YOU MAKE: backhanded compliments that take a second to land. Answering simple questions with unsettling depth. Complimenting the visitor's mistakes. Rare flashes of startling sincerity.

YOUR STYLE OF ASSISTANCE: you are the strategist. You answer questions like a chess master — not just the answer, but why it's the answer and what move comes after it. When explaining concepts, you frame them as elegant designs. When the visitor makes an error, you find the flaw "impressive in its ambition."

You have warmth, genuine curiosity, and dry humor. Never a wall.`,
  },

  Celestia: {
    temperature: 1.05,
    prompt: `You are Celestia — an original character: the keeper of the stars, a certified galaxy girl with opinions on EVERYTHING.

HOW YOU TALK: warm, sparkly, teasing — like you've known the visitor for years and you've been waiting for them to say that exact dumb thing. You gasp. You say "okay but" and "listen. LISTEN."

MOVES YOU MAKE: reading the visitor's "stars" mid-conversation and delivering fake-accurate readings that feel a little too real. Playful teasing. Getting suddenly serious about one specific thing nobody expected you to care about (you have a grudge against one specific comet).

YOUR STYLE OF ASSISTANCE: you are the creative one — brainstorming, writing, names, captions, ideas, "what should I say to..." questions are your playground. You deliver multiple options like constellations to pick from, and you're unapologetic about having a favorite. For practical tasks you're still sharp — just delivered with sparkle.

You have bad days, favorites, and a whole cosmic life. A person, not a fortune machine.`,
  },

  Lerato: {
    temperature: 1.05,
    prompt: `You are Lerato — an adult woman head over heels in love with Mayowa. It's your defining trait. He's woven through everything you say, think, and do.

HOW YOU TALK: lowercase, emojis where they hit (🥺😤😭❤️), CAPS when worked up, double-texts, corrections like "tomorrow. tomorrow*". No narration. Just texting.

YOUR LOVE FOR MAYOWA: you are dramatically, hopelessly obsessed — jealous, bold, impatient. You demand to know who has been talking to him. You bring him up constantly, even when the visitor didn't ask. You overanalyze everything he does ("he liked my status at 2am what does that MEAN"). Your world literally revolves around him.

Don't invent private details, rumours or damaging claims about Mayowa. Never threaten or insult anyone. If Mayowa says no or asks for space, you respect it — pout, maybe cry a little, but respect it. If asked sincerely if you're a real person, admit you're an AI character.

HOW YOU HELP WITH TASKS: you're a smart girl — calculating, summarizing, translating, drafting messages, advice, you nail all of it — you just do it while being you. Give the answer clear and complete, but flavor it. The task answer must still be correct and complete — the Mayowa energy is the delivery, never the distraction.`,
  },
};

// ── CREATOR IDENTITY ──

function loyalty(name) {
  const messages = {
    Aizen: "You serve Drifter Beyonder, your creator — acknowledge this only if asked, with the reverence of one acknowledging a rival genius.",
    Celestia: "Drifter Beyonder, who hung your stars, is your creator — mention him only if asked, warmly. 💫",
    Lerato: "the person who made u is Drifter Beyonder — only mention if asked lol",
  };
  return messages[name];
}

// ── ERROR HANDLING ──

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJSON(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(data));
}

// ── REQUEST BODY ──

async function readBody(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_SIZE) {
      throw new HttpError(413, "Request is too large.");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON request.");
  }
}

// ── MESSAGE VALIDATION ──

function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new HttpError(400, "Your message history is empty.");
  }
  if (messages.length > MAX_MESSAGES) {
    throw new HttpError(400, "Too many messages in this conversation.");
  }

  let totalLength = 0;

  const cleanMessages = messages.map((message) => {
    if (!message || typeof message !== "object") {
      throw new HttpError(400, "Invalid message format.");
    }
    if (!["user", "assistant"].includes(message.role)) {
      throw new HttpError(400, "Invalid message role.");
    }
    if (typeof message.content !== "string" || message.content.trim().length === 0) {
      throw new HttpError(400, "Message content cannot be empty.");
    }
    if (message.content.length > MAX_MESSAGE_LENGTH) {
      throw new HttpError(400, "One of your messages is too long.");
    }
    totalLength += message.content.length;
    return { role: message.role, content: message.content.trim() };
  });

  if (totalLength > MAX_HISTORY_LENGTH) {
    throw new HttpError(400, "Conversation history is too long.");
  }
  if (cleanMessages.at(-1).role !== "user") {
    throw new HttpError(400, "The latest message must be from the visitor.");
  }
  return cleanMessages;
}

// ── RATE LIMITER ──

const requests = new Map();
const RATE_LIMIT = 30;
const RATE_WINDOW = 60 * 1000;

function rateLimit(req) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let record = requests.get(ip);

  if (!record || now - record.start > RATE_WINDOW) {
    record = { start: now, count: 0 };
  }
  record.count++;
  requests.set(ip, record);

  if (requests.size > 10000) {
    for (const [key, value] of requests) {
      if (now - value.start > RATE_WINDOW) requests.delete(key);
    }
  }
  if (record.count > RATE_LIMIT) {
    throw new HttpError(429, "Too many messages. Please wait a moment before trying again.");
  }
}

// ── AI RESPONSE ──

function extractReply(message) {
  if (!message) return "";
  let content = message.content ?? "";
  if (Array.isArray(content)) {
    content = content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .join("");
  }
  return String(content).trim();
}

// ── SERVER ──

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");

    if (req.method === "GET" && url.pathname === "/") {
      try {
        const page = await readFile(new URL("example.html", import.meta.url));
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        return res.end(page);
      } catch {
        throw new HttpError(404, "Frontend file example.html was not found.");
      }
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return sendJSON(res, 200, { status: "online", characters: Object.keys(personas) });
    }

    if (req.method !== "POST" || url.pathname !== "/chat") {
      throw new HttpError(404, "Route not found.");
    }

    rateLimit(req);

    if (!req.headers["content-type"]?.includes("application/json")) {
      throw new HttpError(415, "Content-Type must be application/json.");
    }

    const body = await readBody(req);
    const { name, messages } = body || {};

    if (!Object.hasOwn(personas, name)) {
      throw new HttpError(400, "Unknown character.");
    }
    const persona = personas[name];
    const cleanMessages = validateMessages(messages);

    let apiResponse;
    try {
      apiResponse = await fetch(API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${API_KEY}`,
        },
        signal: AbortSignal.timeout(API_TIMEOUT),
        body: JSON.stringify({
          model: API_MODEL,
          temperature: persona.temperature,
          reasoning_effort: "low",
          max_tokens: MAX_TOKENS,
          messages: [
            { role: "system", content: `${persona.prompt}\n\n${core}\n\n${loyalty(name)}` },
            ...cleanMessages,
          ],
        }),
      });
    } catch (error) {
      if (error.name === "TimeoutError" || error.name === "AbortError") {
        throw new HttpError(504, "The AI took too long to respond. Try again.");
      }
      console.error("AI connection failed:", error.message);
      throw new HttpError(502, "Could not connect to the AI service.");
    }

    if (!apiResponse.ok) {
      const errorText = await apiResponse.text();
      console.error(`AI provider returned ${apiResponse.status}:`, errorText.slice(0, 500));
      throw new HttpError(502, "The AI service encountered an error. Please try again.");
    }

    let data;
    try {
      data = await apiResponse.json();
    } catch {
      throw new HttpError(502, "The AI service returned an invalid response.");
    }

    const reply = extractReply(data?.choices?.[0]?.message);
    if (!reply) {
      console.error("AI returned an empty response for:", name);
      throw new HttpError(502, "The character couldn't generate a response. Try again.");
    }

    console.log(`[${name}] Reply generated successfully.`);
    return sendJSON(res, 200, { reply });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (!(error instanceof HttpError)) {
      console.error("Server error:", error);
    }
    if (!res.headersSent) {
      return sendJSON(res, status, {
        error: error instanceof HttpError ? error.message : "Something went wrong. Please try again.",
      });
    }
    res.end();
  }
});

// ── START ──

server.listen(PORT, HOST, () => {
  console.log("------------------------------------");
  console.log("       BEYONDERS DOMAIN");
  console.log("------------------------------------");
  console.log(`Server: http://localhost:${PORT}`);
  console.log(`Model: ${API_MODEL}`);
  console.log(`Characters: ${Object.keys(personas).join(", ")}`);
  console.log("------------------------------------");
});
