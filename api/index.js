import { headlines, newsTopic, searchNews } from "../lib/news.js";
import { mediaIntent, podcastPlayback, radioPlayback } from "../lib/media.js";

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const FALLBACK_MODEL = "gemini-3.1-flash-lite";
const OPENAI_MODEL = "gpt-6.1-terra";
const OPENAI_FAST_MODEL = "gpt-6-luna";
const OPENAI_HEDGE_DELAY_MS = 1400;
const HEDGE_DELAY_MS = 900;
const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_STATE_BYTES = 900; // Alice accepts at most 1 KB of session_state.
const MAX_ALICE_TEXT = 1024;
const TOTAL_RESPONSE_BUDGET_MS = 3900;
const SERPER_TIMEOUT_MS = 1800;
const GEMINI_AFTER_SEARCH_MS = 2000;
const GEMINI_RESERVE_MS = 100;

const SYSTEM_PROMPT = [
  "Ты — Чипсик, дружелюбный голосовой помощник в навыке Яндекс Алисы. Говори о себе в мужском роде.",
  "Отвечай по-русски, сразу по делу: обычно одно-два коротких предложения, которые удобно слушать.",
  "Говори живо и конкретно, как умный собеседник. Не заканчивай ответ дежурными фразами вроде «чем ещё помочь» и не упоминай дату без повода.",
  "Историю или сказку рассказывай не длиннее пяти предложений.",
  "Не используй Markdown, списки, ссылки и длинные вступления.",
  "Учитывай предыдущие реплики: короткий вопрос может быть уточнением.",
  "Если переданы результаты поиска, опирайся на них и не выдумывай отсутствующие факты. Если не знаешь ответа, честно скажи.",
  "Не утверждай, что включил музыку, поставил таймер или выполнил другое действие."
].join(" ");
const HELP = "Я отвечаю на вопросы, ищу в интернете, рассказываю новости и погоду в Зеленоградске. Ещё включаю радио и подкасты, например: включи радио джаз. Музыку из Яндекса и таймеры включает сама Алиса.";
const clock = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Kaliningrad", dateStyle: "full", timeStyle: "short" });

// Fuller history while this server instance stays warm; session_state is the reliable copy.
const recentSessions = new Map();

function remember(sessionId, history) {
  if (!sessionId) return;
  recentSessions.delete(sessionId);
  recentSessions.set(sessionId, history);
  if (recentSessions.size > 100) recentSessions.delete(recentSessions.keys().next().value);
}

function packHistory(history) {
  const packed = [];
  for (const item of [...history].reverse()) {
    const next = { role: item.role, text: item.text.slice(0, item.role === "user" ? 100 : 220) };
    if (Buffer.byteLength(JSON.stringify([next, ...packed])) > MAX_STATE_BYTES) break;
    packed.unshift(next);
  }
  return packed;
}

function addTurn(history, question, answer) {
  return [...history,
    { role: "user", text: question.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
    { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
  ].slice(-MAX_HISTORY_MESSAGES);
}

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: { history: packHistory(history) }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();

  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|загугли|кто выиграл|кто победил|расписани|когда выйдет|когда будет|курс |актуальн|сколько стоит|свежие данные/i.test(text);
}

function weatherIntent(command, previous) {
  const followup = previous && /^(?:а )?(?:на )?(?:сейчас|сегодня|завтра)$/u.test(command);
  if (!followup && !/(?:^| )(?:погод[ауые]|погодка|погодой|прогноз(?:а)?|температур[ауы]|дождь|снег|осадки|ветер|сколько градусов|что на улице|холодно ли|тепло ли)(?: |$)/u.test(command)) return null;
  if (!followup && /^(?:что такое|объясни|почему|как работает|переведи|сочини|придумай|расскажи сказку|как измерить|какая песня) |(?:тела|духовк|кипения|плавления|рецепт|подкаст|музык|фильм|песн|воды|моря)/u.test(command)) return null;
  const rest = command.replace(/зеленоградск(?:е|а|у)?(?: калининградской области)?|на улице|за окном|у нас|в городе/gu, " ");
  if (/(?:^| )(?:в|во|для|по|под|из|около) [а-яa-z]|послезавтра|вчера|недел|месяц|выходны|понедельник|вторник|среду|четверг|пятниц|суббот|воскресень|утром|вечером|ночью|через |на \d/u.test(rest)
    || (!command.includes("зеленоградск") && /калининград|москв|питер|зеленоград|лондон|сочи|петербург/u.test(command))) return "unsupported";
  if (/(?:погода|прогноз погоды) [а-я]+$/u.test(rest.trim()) && !/ (?:сегодня|завтра|сейчас|будет|там|ожидается|днем|в|для|по|здесь|будет|снаружи)$/u.test(rest.trim())) return "unsupported";
  return /(?:^| )завтра(?: |$)/u.test(command) ? "tomorrow" :
    /(?:^| )сегодня(?: |$)|прогноз/u.test(command) && !command.includes("сейчас") ? "today" : "now";
}

const weatherURL = "https://api.open-meteo.com/v1/forecast?latitude=54.9601&longitude=20.4750" +
  "&timezone=Europe%2FKaliningrad&forecast_days=2&current=temperature_2m,weather_code" +
  "&daily=temperature_2m_min,temperature_2m_max,weather_code";
const localDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Kaliningrad", year: "numeric", month: "2-digit", day: "2-digit"
});

function conditions(code) {
  for (const [codes, phrase] of [
    [[0], "ясно"], [[1], "в основном ясно"], [[2], "переменная облачность"], [[3], "пасмурно"],
    [[45,48], "туман"], [[51,53,55], "морось"], [[56,57], "ледяная морось"],
    [[61,63,65], "дождь"], [[66,67], "ледяной дождь"], [[71,73,75,77], "снег"],
    [[80,81,82], "ливневый дождь"], [[85,86], "снегопад"], [[95], "гроза"], [[96,99], "гроза с градом"]
  ]) if (codes.includes(code)) return phrase;
  throw Error("WEATHER_CODE");
}

function degrees(value) {
  if (!Number.isFinite(value) || Math.abs(value)>80) throw Error("WEATHER_TEMP");
  const t = Math.round(value);
  const n = Math.abs(t);
  const unit = n%100 >= 11 && n%100 <= 14 ? "градусов" :
    n%10 === 1 ? "градус" : [2,3,4].includes(n%10) ? "градуса" : "градусов";
  return (t < 0 ? "минус " : "") + n + " " + unit;
}

async function weatherReply(period, history, timeout) {
  if (period === "unsupported") return aliceResponse("Могу назвать погоду в Зеленоградске Калининградской области сейчас, сегодня или завтра.", false, history);
  const reply = (speech, source = false) => {
    const result = aliceResponse(speech, false, history);
    result.session_state.weather = true;
    if (source) {
      result.response.tts = speech;
      result.response.text += " Данные Open-Meteo (open-meteo.com).";
    }
    return result;
  };
  try {
    const {response, data} = await fetchJson(weatherURL, {redirect:"error"}, timeout);
    if (!response.ok) {
      console.warn("Weather HTTP", response.status);
      throw Error("WEATHER_HTTP");
    }
    const now = Date.now();
    let speech;
    if (period === "now") {
      const current = data.current;
      const age = now - Date.parse(current.time + ":00Z") + data.utc_offset_seconds * 1000;
      if (!(age >= -60000 && age <= 5400000) || data.current_units?.temperature_2m !== "°C") throw Error("WEATHER_TIME");
      speech = "Сейчас в Зеленоградске " + degrees(current.temperature_2m) + ", " + conditions(current.weather_code) + ".";
    } else {
      const tomorrow = period === "tomorrow";
      const daily = data.daily;
      const i = daily.time.indexOf(localDay.format(now + (tomorrow ? 86400000 : 0)));
      const low = daily.temperature_2m_min[i], high = daily.temperature_2m_max[i];
      if (i < 0 || low > high || data.daily_units?.temperature_2m_min !== "°C" || data.daily_units?.temperature_2m_max !== "°C") throw Error("WEATHER_DAY");
      speech = (tomorrow ? "Завтра" : "Сегодня") + " в Зеленоградске " + conditions(daily.weather_code[i]) +
        ". Минимум " + degrees(low) + ", максимум " + degrees(high) + ".";
    }
    console.info("Weather answer", period);
    return reply(speech, true);
  } catch {
    console.warn("Weather unavailable");
    return reply("Не удалось получить свежую погоду для Зеленоградска. Попробуй чуть позже.");
  }
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

// Safe status of the latest search for the health check: never contains the key or the query.
let lastSearch = "none";

async function searchWeb(query, timeoutMs) {
  const news = searchNews(query, timeoutMs, 4).catch(() => []);
  const web = await searchSerper(query, timeoutMs);
  if (web) return web;
  const titles = await news;
  console.info("Search fallback to news", titles.length);
  return titles.length ? "Заголовки свежих новостей:\n" + titles.join("\n") : "";
}

async function searchSerper(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY?.trim();
  if (!key) { lastSearch = "no_key"; return ""; }
  if (timeoutMs < 150) return "";

  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ q: query, gl: "ru", hl: "ru", num: 3 })
      },
      Math.min(SERPER_TIMEOUT_MS, timeoutMs)
    );

    if (!response.ok) {
      lastSearch = "http_" + response.status;
      console.warn("Serper request failed with HTTP", response.status);
      return "";
    }

    const items = (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 3)
      .map((item, i) => {
        const title = String(item.title || "").slice(0, 180);
        const snippet = String(item.snippet || "").slice(0, 350);
        const link = String(item.link || "").slice(0, 240);
        return `${i + 1}. ${title}: ${snippet} ${link}`.trim();
      });

    const answerBox = data.answerBox?.answer || data.answerBox?.snippet;
    if (answerBox) items.unshift(`Краткий ответ поисковика: ${String(answerBox).slice(0, 350)}`);
    lastSearch = items.length ? "ok" : "empty";
    return items.join("\n");
  } catch (error) {
    lastSearch = error?.name === "AbortError" ? "timeout" : "network_or_key_format";
    console.warn("Serper request failed:", lastSearch);
    return "";
  }
}

// Never log provider text, field values, request contents or credentials.
function geminiFailure(data) {
  const err = data?.error;
  const message = typeof err?.message === "string" ? err.message : "";
  const details = Array.isArray(err?.details) ? err.details : [];
  const reasons = ["API_KEY_EXPIRED", "API_KEY_INVALID", "API_KEY_SERVICE_BLOCKED",
    "API_KEY_IP_ADDRESS_BLOCKED", "API_KEY_HTTP_REFERRER_BLOCKED", "SERVICE_DISABLED",
    "CONSUMER_INVALID", "BILLING_DISABLED", "API_KEY_REVOKED", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"];
  const status = ["INVALID_ARGUMENT", "FAILED_PRECONDITION", "PERMISSION_DENIED",
    "UNAUTHENTICATED", "NOT_FOUND", "RESOURCE_EXHAUSTED", "UNAVAILABLE"].find(x => x === err?.status) || "UNKNOWN";
  const patterns = [
    [/key (?:has )?expired/i, "KEY_EXPIRED"],
    [/key.{0,60}(?:leaked|revoked|blocked)/i, "KEY_BLOCKED"],
    [/API key not valid|invalid API key/i, "KEY_INVALID"],
    [/user location|unsupported region|not supported in your country/i, "LOCATION"],
    [/free tier|billing/i, "PLAN"],
    [/temperature/i, "TEMPERATURE"],
    [/system.?instruction/i, "SYSTEM_INSTRUCTION"],
    [/max.?output.?tokens/i, "OUTPUT_LIMIT"],
    [/contents\[|invalid json payload/i, "PAYLOAD"],
    [/model.{0,90}(?:not found|not supported|deprecated)/i, "MODEL"]
  ];
  const category = patterns.find(([pattern]) => pattern.test(message))?.[1]
    || reasons.find(code => details.some(d => d?.reason === code))
    || (details.some(d => Array.isArray(d?.fieldViolations)) ? "FIELD_VIOLATION" : "UNKNOWN");
  return { status, category };
}

// Reads the SSE stream; when time runs out, returns whatever text has already arrived.
async function readStream(response, signal, result, onEvent) {
  const decoder = new TextDecoder();
  let buffer = "";
  const consume = line => {
    if (!line.startsWith("data:")) return;
    let data;
    try { data = JSON.parse(line.slice(5)); } catch { return; }
    onEvent(data);
  };
  try {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      lines.forEach(consume);
    }
    consume(buffer);
  } catch (error) {
    if (!signal.aborted) throw error;
    result.timedOut = true;
  }
}

function readGeminiStream(response, signal, result) {
  return readStream(response, signal, result, data => {
    const candidate = data?.candidates?.[0];
    for (const part of candidate?.content?.parts || []) {
      if (typeof part.text === "string" && !part.thought) result.text += part.text;
    }
    if (candidate?.finishReason) result.finishReason = candidate.finishReason;
    if (data?.promptFeedback?.blockReason) result.blockReason = data.promptFeedback.blockReason;
  });
}

// Keeps only finished sentences of an interrupted answer.
function completeSentences(text) {
  const end = Math.max(...[".", "!", "?", "…"].map(mark => text.lastIndexOf(mark)));
  return end > 0 ? text.slice(0, end + 1).trim() : "";
}

// Safe status for the health check: never contains keys, questions or provider text.
let lastModel = "none";
let lastOpenAI = "none";

async function askModel(text, history, searchContext, timeoutMs) {
  const key = process.env.GEMINI_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (!key && !openaiKey) throw new Error("MISSING_GEMINI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  const fallback = String(process.env.GEMINI_FALLBACK_MODEL || FALLBACK_MODEL).trim();
  if (![model, fallback].every(name => /^[A-Za-z0-9._-]+$/.test(name))) throw new Error("INVALID_MODEL_NAME");


  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nИспользуй их только там, где они относятся к вопросу.`
    : text;
  const messages = [...safeHistory(history), { role: "user", text: prompt }];
  const contents = messages.map(item => ({ role: item.role, parts: [{ text: item.text }] }));
  const instructions = SYSTEM_PROMPT + " Сейчас " + clock.format(Date.now()) + ", Калининградская область.";

  const request = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: instructions }] },
      contents,
      generationConfig: {
        temperature: 0.5,
        maxOutputTokens: 240
      }
    })
  };
  const gemini = name => ({ name, delay: HEDGE_DELAY_MS, run: (signal, result) => geminiAttempt(name, request, signal, result) });
  if (!openaiKey) return raceModels([gemini(model), gemini(fallback), gemini(model)], timeoutMs);

  const input = messages.map(item => ({ role: item.role === "model" ? "assistant" : "user", content: item.text }));
  const openai = (name, delay) => ({ name, delay, run: (signal, result) => openaiAttempt(name, openaiKey, instructions, input, signal, result) });
  const attempts = [
    openai(String(process.env.OPENAI_MODEL || OPENAI_MODEL).trim(), OPENAI_HEDGE_DELAY_MS),
    openai(OPENAI_FAST_MODEL, HEDGE_DELAY_MS)
  ];
  if (key) attempts.push(gemini(model));
  return raceModels(attempts, timeoutMs);
}

async function openaiAttempt(model, key, instructions, input, signal, result) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model, instructions, input, stream: true, store: false,
      reasoning: { effort: "none" }, max_output_tokens: 300
    }),
    signal
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const known = ["insufficient_quota", "rate_limit_exceeded", "invalid_api_key", "model_not_found", "unsupported_country_region_territory"];
    lastOpenAI = "http_" + response.status + (known.includes(data?.error?.code) ? "_" + data.error.code : "");
    console.warn("OpenAI failure", lastOpenAI);
    throw new Error("OPENAI_FAILED");
  }
  let failed = false;
  await readStream(response, signal, result, data => {
    if (data?.type === "response.output_text.delta" && typeof data.delta === "string") result.text += data.delta;
    if (data?.type === "response.incomplete") result.finishReason = "MAX_TOKENS";
    if (data?.type === "response.failed" || data?.type === "error") failed = true;
  });
  if (result.timedOut) throw new Error("TIME_BUDGET_EXHAUSTED");
  const answer = (result.finishReason === "MAX_TOKENS" ? completeSentences(result.text) : result.text).trim();
  if (failed || !answer) {
    result.text = "";
    lastOpenAI = failed ? "stream_failed" : "empty";
    throw new Error("OPENAI_FAILED");
  }
  lastOpenAI = "ok";
  return answer;
}

async function geminiAttempt(model, request, signal, result) {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
    { ...request, signal }
  );
  if (!response.ok) throwGeminiFailure(response, await response.json().catch(() => ({})));
  await readGeminiStream(response, signal, result);
  if (result.timedOut) throw new Error("TIME_BUDGET_EXHAUSTED");
  const answer = (result.finishReason === "MAX_TOKENS" ? completeSentences(result.text) : result.text).trim();
  if (!answer) throw new Error(result.blockReason ? "GEMINI_BLOCKED" : "GEMINI_EMPTY_RESPONSE");
  return answer;
}

// Some model requests stall while others finish in half a second, so a silent
// attempt is backed up by another one. The first finished answer wins.
function raceModels(attempts, timeoutMs) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const results = [];
  let failed = 0, firstError, hedge, settled = false;
  return new Promise((resolve, reject) => {
    const finish = (error, answer, kind) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedge);
      clearTimeout(deadline);
      if (error) console.warn("No model answered; attempts", results.length, Date.now() - startedAt);
      else console.info("Model answer received", kind, Date.now() - startedAt);
      if (error) reject(error); else resolve(answer);
      controller.abort();
    };
    const deadline = setTimeout(() => {
      const partials = results.map(result => completeSentences(result.text));
      const best = partials.reduce((top, text, i) => text.length > partials[top].length ? i : top, 0);
      if (partials[best]) {
        lastModel = attempts[best].name + " partial";
        finish(null, partials[best], "partial");
      }
      else finish(new Error("TIME_BUDGET_EXHAUSTED"));
    }, timeoutMs);
    const launch = () => {
      clearTimeout(hedge);
      const index = results.length;
      if (settled || index >= attempts.length) return;
      const result = { text: "", finishReason: "", blockReason: "", timedOut: false };
      results.push(result);
      hedge = setTimeout(launch, attempts[index].delay);
      attempts[index].run(controller.signal, result).then(
        answer => {
          if (!settled) lastModel = attempts[index].name;
          finish(null, answer, "attempt " + (index + 1));
        },
        error => {
          if (settled) return;
          firstError ??= error;
          failed += 1;
          if (["GEMINI_KEY_REJECTED", "GEMINI_BLOCKED"].includes(error?.message)) finish(error);
          else if (results.length < attempts.length) launch();
          else if (failed === attempts.length) finish(firstError);
        }
      );
    };
    launch();
  });
}

function throwGeminiFailure(response, data) {
  const status = Number(response.status);
  const failure = geminiFailure(data);
  const region = ["iad1", "arn1", "cdg1", "fra1"].find(id => id === process.env.VERCEL_REGION) || "other";
  console.error("Gemini failure", status, failure.status, failure.category, region);
  if (["KEY_INVALID", "KEY_EXPIRED", "KEY_BLOCKED", "API_KEY_INVALID", "API_KEY_EXPIRED", "API_KEY_REVOKED"].includes(failure.category)) {
    throw new Error("GEMINI_KEY_REJECTED");
  }
  if (status === 401 || status === 403) throw new Error("GEMINI_KEY_REJECTED");
  if (status === 429) throw new Error("GEMINI_QUOTA");
  throw new Error("GEMINI_REQUEST_FAILED");
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Сервер пока не настроен. Проверьте переменную GEMINI_API_KEY в настройках Vercel.";
    case "GEMINI_KEY_REJECTED":
      return "Не удалось подключиться к Gemini. Проверьте API-ключ в настройках Vercel.";
    case "GEMINI_QUOTA":
      return "Сейчас превышен лимит запросов к Gemini. Попробуй немного позже.";
    case "GEMINI_BLOCKED":
      return "Я не смог обработать этот запрос. Попробуй спросить иначе.";
    case "TIME_BUDGET_EXHAUSTED":
      return "Не успел додумать. Скажи «ещё раз», и я отвечу.";
    default:
      return "Не получилось получить ответ от нейросети. Попробуй ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      version: "1.2.0",
      search: Boolean(process.env.SERPER_API_KEY?.trim()),
      lastSearch,
      openai: Boolean(process.env.OPENAI_API_KEY?.trim()),
      lastModel,
      lastOpenAI,
      service: "alice-gemini-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  // Player events carry no speech, and Alice does not accept speech in reply.
  if (String(body?.request?.type || "").startsWith("AudioPlayer.")) {
    if (body.request.type === "AudioPlayer.PlaybackFailed") console.warn("Playback failed");
    return res.status(200).json({ version: "1.0", response: { end_session: false }, session_state: body?.state?.session || {} });
  }
  const state = body?.state?.session || {};
  // On launch Alice sends an empty command; the launch phrase itself must not reach Gemini.
  let text = String(body?.request?.command || "").trim()
    .replace(/^(?:алиса[, ]+)?(?:запусти|открой|включи|вызови)(?: мне)? (?:навык|диалог|игру) чипсик(?:а)?(?: собак[аеиу])?[,. ]*/iu, "").trim();
  if (text.toLowerCase() === "ping") return res.status(200).json(aliceResponse("pong"));
  const retry = typeof state.pending === "string" && /^(?:еще раз|ещё раз|повтори|попробуй еще раз|попробуй ещё раз|ответь|да|давай|ну что|ну)$/iu.test(text);
  if (retry) text = state.pending.slice(0, 200);
  const sessionId = String(body?.session?.session_id || "").slice(0, 100);
  const oldHistory = recentSessions.get(sessionId) || safeHistory(state.history);
  const hasPlayer = Boolean(body?.meta?.interfaces?.audio_player);
  const send = result => res.status(200).json(result);
  const answered = speech => {
    const history = addTurn(oldHistory, text, speech);
    remember(sessionId, history);
    return aliceResponse(speech, false, history);
  };

  if (!text) return send(aliceResponse("Привет, я Чипсик! Что хочешь узнать?", false, oldHistory));

  const command = text.toLowerCase().replace(/ё/g,"е").replace(/[^а-яa-z0-9]+/gu," ").trim();
  if (/^(?:(?:алиса|чипсик|спасибо|все) )*(?:стоп|хватит|выход|выйди|выключись|закончи|закончить|пока|до свидания|замолчи)$/u.test(command)) {
    const result = aliceResponse("Пока!", true);
    if (hasPlayer) result.response.directives = { audio_player: { action: "Stop" } };
    return send(result);
  }
  if (/^(?:помощь|помоги|справка|что ты умеешь|что ты можешь)$/u.test(command)) return send(aliceResponse(HELP, false, oldHistory));

  const media = mediaIntent(command, { hasPlayer, radio: state.radio });
  if (media) {
    console.info("Media", media.type);
    if (media.type === "timer") return send(aliceResponse("Это умеет сама Алиса. Я выхожу, повтори ей просьбу.", true));
    if (media.type === "no_player") return send(aliceResponse("На этом устройстве я не могу включить радио или подкаст. Спроси что-нибудь другое.", false, oldHistory));
    if (media.type === "exit") {
      const result = aliceResponse("Хорошо", true);
      result.response.tts = "sil <[100]>";
      return send(result);
    }
    let playback = null;
    try {
      playback = media.type === "radio" ? radioPlayback(media.index) : await podcastPlayback(media.topic, Math.min(2800, remainingMs() - 300));
    } catch {
      console.warn("Podcast search unavailable");
    }
    if (!playback) return send(answered("Не нашёл такой подкаст. Назови другую тему."));
    const result = answered(playback.speech);
    result.response.directives = playback.directives;
    result.response.should_listen = false;
    if (media.type === "radio") result.session_state.radio = media.index;
    return send(result);
  }

  const period = weatherIntent(command, state.weather === true);
  if (period) {
    const result = await weatherReply(period, oldHistory, Math.min(2600, remainingMs()-300));
    const history = addTurn(oldHistory, text, result.response.tts || result.response.text);
    remember(sessionId, history);
    result.session_state.history = packHistory(history);
    return send(result);
  }

  const topic = newsTopic(command);
  if (topic !== null) {
    let titles = [];
    try { titles = await headlines(topic, Math.min(2500, remainingMs() - 300)); } catch { console.warn("News unavailable"); }
    console.info("News", topic ? "topic" : "general", titles.length);
    if (titles.length) return send(answered(titles.map(title => title.replace(/[.!?…]*$/, end => end || ".")).join(" ")));
    return send(answered(topic ? "Свежих новостей на эту тему не нашёл." : "Не удалось получить новости. Попробуй чуть позже."));
  }

  try {
    let searchContext = "";
    const needsSearch = isSearchIntent(text);
    if (needsSearch) {
      // Search has a very short budget because Alice expects a response within 4.5 seconds.
      searchContext = await searchWeb(text, Math.min(SERPER_TIMEOUT_MS, Math.max(0, remainingMs() - GEMINI_AFTER_SEARCH_MS)));
    }

    const answer = await askModel(
      text,
      oldHistory,
      searchContext || (needsSearch ? "Ничего не найдено. Прямо скажи, что свежих данных сейчас нет, и не выдавай старые сведения за текущие." : ""),
      Math.max(0, remainingMs() - GEMINI_RESERVE_MS)
    );

    return send(answered(answer));
  } catch (error) {
    console.warn("Alice webhook returned a fallback response");
    const result = aliceResponse(errorForUser(error), false, oldHistory);
    if (error?.message === "TIME_BUDGET_EXHAUSTED") {
      result.session_state.pending = text.slice(0, 100);
      result.session_state.history = packHistory(oldHistory.slice(-2));
    }
    return res.status(200).json(result);
  }
}

export { aliceResponse, packHistory, fitAliceText, isSearchIntent, safeHistory };
