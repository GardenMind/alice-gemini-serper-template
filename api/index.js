const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
const TOTAL_RESPONSE_BUDGET_MS = 3600;
const SERPER_TIMEOUT_MS = 600;
const GEMINI_TIMEOUT_MS = 2500;

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами или длинные вступления.",
  "Если вопрос требует актуальных данных и переданы результаты поиска, опирайся на них; не выдумывай отсутствующие факты.",
  "Если не знаешь ответа, честно скажи об этом."
].join(" ");

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: { history }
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
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные/i.test(text);
}

function mediaExit(command) {
  const request = command.replace(/^(?:(?:алиса|чипсик|пожалуйста|давай|можешь|можно|а теперь|теперь) )+/u, "");
  if (!/^(?:включи(?:те|ть)?|запусти(?:те|ть)?|поставь(?:те)?|воспроизведи(?:те)?|вруби|включай|запускай|поставить|запустить) /u.test(request)) return false;
  const before = request.split(/ (?:музыку|подкаст(?:ы|а)?)(?= |$)/u)[0];
  return before !== request && !/(?:^| )(?:про|о|что|как|почему|зачем|когда|где|ли|не|вопрос|рассказ|видео|фильм|песню|ответ)(?: |$)/u.test(before);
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

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 150) return "";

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
    return items.length ? items.join("\n") : "";
  } catch (error) {
    console.warn("Serper request did not finish in time; continuing without search.");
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

async function askGemini(text, history, searchContext, timeoutMs) {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) throw new Error("MISSING_GEMINI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");

  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));

  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nИспользуй их только там, где они относятся к вопросу.`
    : text;
  contents.push({ role: "user", parts: [{ text: prompt }] });

  const { response, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: {
          temperature: 0.5,
          maxOutputTokens: 240
        }
      })
    },
    Math.min(GEMINI_TIMEOUT_MS, timeoutMs)
  );

  if (!response.ok) {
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

  const candidate = data?.candidates?.[0];
  const answer = (candidate?.content?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();

  if (!answer) {
    if (data?.promptFeedback?.blockReason) throw new Error("GEMINI_BLOCKED");
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }
  if (candidate?.finishReason === "MAX_TOKENS") {
    console.warn("Gemini reached the output token limit.");
  }
  console.info("Gemini answer received");
  return answer;
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Сервер пока не настроен. Проверьте переменную GEMINI_API_KEY в настройках Vercel.";
    case "GEMINI_KEY_REJECTED":
      return "Не удалось подключиться к Gemini. Проверьте API-ключ в настройках Vercel.";
    case "GEMINI_QUOTA":
      return "Сейчас превышен лимит запросов к Gemini. Попробуйте немного позже.";
    case "GEMINI_BLOCKED":
      return "Я не смогла обработать этот запрос. Попробуйте спросить иначе.";
    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Не успела подготовить ответ. Попробуйте задать вопрос ещё раз, чуть короче.";
    default:
      return "Не получилось получить ответ от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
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
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);

  if (!text) {
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ответить на вопрос или найти актуальную информацию. Что хочешь узнать?",
      false,
      oldHistory
    ));
  }

  const command = text.toLowerCase().replace(/ё/g,"е").replace(/[^а-яa-z0-9]+/gu," ").trim();
  if (mediaExit(command)) {
    const result = aliceResponse("Хорошо", true);
    result.response.tts = "sil <[100]>";
    console.info("Media exit");
    return res.status(200).json(result);
  }
  const period = weatherIntent(command, body?.state?.session?.weather === true);
  if (period) return res.status(200).json(await weatherReply(period, oldHistory, Math.min(2600, remainingMs()-300)));

  try {
    let searchContext = "";
    if (isSearchIntent(text) && process.env.SERPER_API_KEY) {
      // Search has a very short budget because Alice expects a response within 4.5 seconds.
      searchContext = await searchWeb(text, Math.min(SERPER_TIMEOUT_MS, Math.max(0, remainingMs() - 2600)));
    }

    const answer = await askGemini(
      text,
      oldHistory,
      searchContext,
      Math.max(0, Math.min(GEMINI_TIMEOUT_MS, remainingMs() - 600))
    );

    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(aliceResponse(answer, false, history));
  } catch (error) {
    const safeError = error?.message === "AbortError" ? "TIME_BUDGET_EXHAUSTED" : error;
    console.warn("Alice webhook returned a fallback response");
    return res.status(200).json(aliceResponse(errorForUser(safeError), false, oldHistory));
  }
}

export { aliceResponse, fitAliceText, isSearchIntent, safeHistory };
