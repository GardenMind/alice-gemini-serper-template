import test from "node:test";
import assert from "node:assert/strict";
import handler, { packHistory } from "../api/index.js";
import { mediaIntent, STATIONS } from "../lib/media.js";
import { newsTopic, parseTitles } from "../lib/news.js";

process.env.GEMINI_API_KEY = "k";
process.env.SERPER_API_KEY = "s";
const call = (command, extra = {}) => handler(
  { method: "POST", body: { request: { command, type: extra.type || "SimpleUtterance" }, session: { session_id: extra.id }, state: { session: extra.state || {} }, meta: { interfaces: extra.player ? { audio_player: {} } : {} } } },
  { status(n) { assert.equal(n, 200); return this; }, json: x => x });
const player = { hasPlayer: true };
const sse = text => new Response("data: " + JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) + "\n\n");

test("media intents", () => {
  for (const c of ["поставь таймер на 5 минут", "таймер на 10 минут", "разбуди меня в 7", "напомни мне завтра купить хлеб", "засеки 3 минуты"]) assert.equal(mediaIntent(c)?.type, "timer", c);
  for (const c of ["включи музыку", "включи песню кукушка", "включи кино группа крови", "можешь включить музыку", "поставь мою любимую песню"]) assert.equal(mediaIntent(c, player)?.type, "exit", c);
  assert.equal(STATIONS[mediaIntent("включи радио джаз", player).index].name, "Релакс ФМ Джаз");
  assert.equal(mediaIntent("алиса не нашла песню", player).type, "radio");
  assert.equal(mediaIntent("включи радио", {}).type, "no_player");
  assert.equal(mediaIntent("дальше", { ...player, radio: STATIONS.length - 1 }).index, 0);
  assert.deepEqual(mediaIntent("включи подкаст про историю", player), { type: "podcast", topic: "историю" });
  for (const c of ["напомни кто написал войну и мир", "что такое радио", "как поставить таймер", "расскажи про музыку", "дальше", "кто изобрел будильник", "не включай музыку"]) assert.equal(mediaIntent(c, player), null, c);
});

test("news topics and RSS parsing", () => {
  for (const c of ["какие сегодня новости", "расскажи последние новости", "что нового в мире", "новости", "главные новости дня"]) assert.equal(newsTopic(c), "", c);
  assert.equal(newsTopic("новости про футбол"), "футбол");
  assert.equal(newsTopic("новости калининграда"), "калининграда");
  assert.equal(newsTopic("расскажи подробнее про первую новость"), null);
  assert.equal(newsTopic("почему небо голубое"), null);
  assert.deepEqual(parseTitles("<title>Канал</title><item><title><![CDATA[А & Б]]></title></item><item><title>В &quot;Г&quot; &#1044;</title></item>"), ["А & Б", 'В "Г" Д']);
});

test("news reply is remembered and state fits 1 KB", async t => {
  t.mock.method(console, "info", () => {});
  const xml = "<item><title>" + "Очень длинный заголовок ".repeat(8) + "</title></item>";
  t.mock.method(global, "fetch", async () => new Response(xml.repeat(3)));
  const long = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? "model" : "user", text: "ж".repeat(1000) }));
  const r = await call("новости", { state: { history: long } });
  assert.match(r.response.text, /^Очень длинный/);
  assert.ok(Buffer.byteLength(JSON.stringify(r.session_state)) <= 1024);
  assert.equal(r.session_state.history.at(-1).role, "model");
  assert.deepEqual(packHistory([]), []);
});

test("Gemini receives earlier turns, also from state alone", async t => {
  t.mock.method(console, "info", () => {});
  let sent;
  t.mock.method(global, "fetch", async (url, o) => { sent = JSON.parse(o.body); return sse("Ответ."); });
  const first = await call("кто такой гагарин", { id: "a" });
  await call("а где он родился", { id: "a" });
  assert.deepEqual(sent.contents.map(c => c.parts[0].text), ["кто такой гагарин", "Ответ.", "а где он родился"]);
  await call("а где он родился", { id: "other-instance", state: first.session_state });
  assert.equal(sent.contents.length, 3);
});

test("search falls back to news when Serper fails", async t => {
  for (const fn of ["info", "warn"]) t.mock.method(console, fn, () => {});
  let sent;
  t.mock.method(global, "fetch", async (url, o) => {
    if (url.includes("serper")) return new Response("{}", { status: 403 });
    if (url.includes("news.google")) return new Response("<item><title>Свежий факт</title></item>");
    sent = JSON.parse(o.body); return sse("Готово.");
  });
  assert.equal((await call("найди кто выиграл матч")).response.text, "Готово.");
  assert.match(sent.contents.at(-1).parts[0].text, /Свежий факт/);
});

test("playback, stop, player events, exit words and help", async t => {
  t.mock.method(console, "info", () => {});
  t.mock.method(global, "fetch", async () => Response.json({ results: [{ trackName: "Выпуск", collectionName: "Шоу", episodeUrl: "https://e.test/a.mp3", trackId: 1 }] }));
  const radio = await call("включи радио", { player: true });
  assert.equal(radio.response.directives.audio_player.action, "Play");
  assert.equal(radio.response.should_listen, false);
  assert.equal(radio.session_state.radio, 0);
  const pod = await call("включи подкаст про историю", { player: true });
  assert.equal(pod.response.directives.audio_player.item.stream.url, "https://e.test/a.mp3");
  const stop = await call("стоп", { player: true });
  assert.equal(stop.response.end_session, true);
  assert.equal(stop.response.directives.audio_player.action, "Stop");
  const event = await call("", { type: "AudioPlayer.PlaybackStarted", state: { radio: 2 } });
  assert.equal(event.response.text, undefined);
  assert.equal(event.session_state.radio, 2);
  assert.equal((await call("хватит")).response.directives, undefined);
  assert.match((await call("что ты умеешь")).response.text, /новости/);
  const timer = await call("поставь таймер на 5 минут");
  assert.equal(timer.response.end_session, true);
  assert.match(timer.response.text, /Алиса/);
});

test("a stalled Gemini attempt is backed up by the other model", async t => {
  t.mock.method(console, "info", () => {});
  const models = [];
  t.mock.method(global, "fetch", (url, { signal }) => {
    models.push(url.match(/models\/([^:]+)/)[1]);
    if (models.length === 2) return Promise.resolve(sse("Пятьдесят шесть."));
    return new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason)));
  });
  const start = Date.now();
  assert.equal((await call("сколько будет семь на восемь")).response.text, "Пятьдесят шесть.");
  assert.ok(Date.now() - start < 1500);
  assert.equal(new Set(models).size, 2);
});

test("a failed backup does not cancel a slow first attempt", async t => {
  for (const fn of ["info", "error"]) t.mock.method(console, fn, () => {});
  let calls = 0;
  t.mock.method(global, "fetch", async () => {
    if (++calls > 1) return new Response("{}", { status: 404 });
    await new Promise(done => setTimeout(done, 1300));
    return sse("Первый.");
  });
  assert.equal((await call("вопрос")).response.text, "Первый.");
});

test("Serper key is trimmed, slow search is used, status is reported safely", async t => {
  for (const fn of ["info", "warn"]) t.mock.method(console, fn, () => {});
  const old = process.env.SERPER_API_KEY;
  process.env.SERPER_API_KEY = " secret-key\n";
  t.after(() => { process.env.SERPER_API_KEY = old; });
  let sent, key, status = 200;
  t.mock.method(global, "fetch", async (url, o) => {
    if (url.includes("serper")) {
      key = o.headers["X-API-KEY"];
      await new Promise(done => setTimeout(done, 1300));
      return Response.json({ organic: [{ title: "Курс", snippet: "81,90" }] }, { status });
    }
    if (url.includes("news.google")) return new Response("");
    sent = JSON.parse(o.body).contents.at(-1).parts[0].text; return sse("Ответ.");
  });
  const health = () => handler({ method: "GET" }, { status() { return this; }, json: x => x });
  await call("какой сейчас курс доллара");
  assert.equal(key, "secret-key");
  assert.match(sent, /81,90/);
  assert.equal((await health()).lastSearch, "ok");
  status = 403;
  await call("какой сейчас курс доллара");
  assert.match(sent, /свежих данных сейчас нет/);
  assert.equal((await health()).lastSearch, "http_403");
});

test("launch never waits for Gemini", async t => {
  let calls = 0;
  t.mock.method(global, "fetch", async () => { calls++; throw new Error("must not be called"); });
  const launch = command => handler({ method: "POST", body: { session: { new: true }, request: { command, original_utterance: "запусти навык чипсик собака", type: "SimpleUtterance" }, state: { session: {} } } },
    { status() { return this; }, json: x => x });
  for (const c of ["", "запусти навык чипсик собака"]) assert.match((await launch(c)).response.text, /^Привет, я Чипсик/);
  assert.equal((await launch("ping")).response.text, "pong");
  assert.equal(calls, 0);
});

test("after a timeout the question can be repeated by saying ещё раз", async t => {
  for (const fn of ["info", "warn"]) t.mock.method(console, fn, () => {});
  let sent, stalled = true;
  t.mock.method(global, "fetch", (url, o) => {
    sent = JSON.parse(o.body).contents.at(-1).parts[0].text;
    return stalled ? new Promise((_, no) => o.signal.addEventListener("abort", () => no(o.signal.reason))) : Promise.resolve(sse("Готово."));
  });
  const first = await call("почему трава зеленая");
  assert.equal(first.session_state.pending, "почему трава зеленая");
  stalled = false;
  const second = await call("ещё раз", { state: first.session_state });
  assert.equal(sent, "почему трава зеленая");
  assert.equal(second.response.text, "Готово.");
  assert.equal(second.session_state.pending, undefined);
});

const oai = (...events) => new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""));
const delta = text => ({ type: "response.output_text.delta", delta: text });
const withOpenAI = t => {
  process.env.OPENAI_API_KEY = " oai-secret\n";
  t.after(() => { delete process.env.OPENAI_API_KEY; });
  for (const fn of ["info", "warn"]) t.mock.method(console, fn, () => {});
};
const healthCheck = () => handler({ method: "GET" }, { status() { return this; }, json: x => x });

test("ChatGPT answers first and receives the conversation", async t => {
  withOpenAI(t);
  const seen = [];
  t.mock.method(global, "fetch", async (url, o) => {
    seen.push([new URL(url).hostname, JSON.parse(o.body), o.headers.Authorization]);
    return oai({ type: "response.created" }, delta("При"), delta("вет."), { type: "response.completed" });
  });
  const r = await call("а где он родился", { state: { history: [{ role: "user", text: "кто такой гагарин" }, { role: "model", text: "Космонавт." }] } });
  assert.equal(r.response.text, "Привет.");
  assert.equal(seen.length, 1);
  const [host, body, auth] = seen[0];
  assert.equal(host, "api.openai.com");
  assert.equal(auth, "Bearer oai-secret");
  assert.equal(body.store, false);
  assert.deepEqual(body.input.map(m => m.role), ["user", "assistant", "user"]);
  const health = await healthCheck();
  assert.equal(health.lastOpenAI, "ok");
  assert.ok(!JSON.stringify(health).includes("secret"));
});

test("Gemini takes over at once when OpenAI has no quota or fails mid-stream", async t => {
  withOpenAI(t);
  for (const bad of [() => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }), () => oai(delta("Обрыв."), { type: "response.failed" })]) {
    const mock = t.mock.method(global, "fetch", async url => url.includes("openai") ? bad() : sse("Ответ Gemini."));
    const start = Date.now();
    assert.equal((await call("вопрос")).response.text, "Ответ Gemini.");
    assert.ok(Date.now() - start < 500);
    mock.mock.restore();
  }
});

test("a stalled ChatGPT request is backed up by the fast model", async t => {
  withOpenAI(t);
  const models = [];
  t.mock.method(global, "fetch", (url, o) => {
    models.push(JSON.parse(o.body).model);
    return models.length > 1 ? Promise.resolve(oai(delta("Быстро."))) : new Promise((_, no) => o.signal.addEventListener("abort", () => no(o.signal.reason)));
  });
  assert.equal((await call("вопрос")).response.text, "Быстро.");
  assert.deepEqual(models, ["gpt-6.1-terra", "gpt-6-luna"]);
});
