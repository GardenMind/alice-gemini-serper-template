import { fetchText } from "./http.js";

const STATIONS = [
  { name: "Ретро ФМ", match: /ретро|80|восьмидесят|дискотек/u, url: "https://retro.hostingradio.ru:8043/retro256.mp3" },
  { name: "Релакс ФМ", match: /релакс|спокойн|чилл|лаунж|для сна|фонов/u, url: "https://pub0201.101.ru/stream/trust/mp3/128/24" },
  { name: "Релакс ФМ Джаз", match: /джаз/u, url: "https://pub0201.101.ru/stream/trust/mp3/128/31" },
  { name: "Наше радио", match: /наше|рок/u, url: "https://nashe1.hostingradio.ru/nashe-128.mp3" },
  { name: "Орфей", match: /орфей|классик|классическ/u, url: "https://channels.fonotron.ru:8000/Chan_72_256.mp3" },
  { name: "Миксаданс", match: /танц|дэнс|денс|клуб|электрон/u, url: "https://stream.mixadance.fm/mixadance" },
  { name: "Бизнес ФМ", match: /бизнес|разговор/u, url: "https://bfm.hostingradio.ru/bfm256.mp3" }
];

const POLITE = /^(?:(?:алиса|чипсик|пожалуйста|давай|можешь|можно|а|теперь|мне|ну|хочу) )+/u;
const VERB = /^(?:включи(?:те|ть)?|запусти(?:те|ть)?|поставь(?:те)?|воспроизведи(?:те)?|вруби|включай|запускай|поставить|запустить|послушать) /u;
const MUSIC = /(?:^| )(?:музык[уи]|песн[юи]|песенку|трек(?:и)?|альбом|плейлист|подкаст(?:ы|а)?|сказку|аудиокнигу)(?= |$)/u;

// Returns what the user wants to hear or set, or null.
export function mediaIntent(command, { hasPlayer = false, radio } = {}) {
  const request = command.replace(POLITE, "");
  if (/^(?:постав(?:ь|ить)|установи(?:ть)?|заведи|завести|включи|засеки|засечь|запусти|отмени|выключи|останови|создай|добавь|сделай|сколько осталось) (?:.* )?(?:таймер|будильник|напоминание)/u.test(request)
    || /^(?:таймер|будильник) (?:на|через) /u.test(request)
    || /^разбуди(?: |$)/u.test(request) || /^засеки /u.test(request)
    || /^напомни(?: мне)? (?:через|завтра|сегодня|послезавтра|вечером|утром|днем|в \d|в (?:час|два|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать)(?: |$))/u.test(request)) return { type: "timer" };

  if (Number.isInteger(radio) && /^(?:(?:включи |давай )?(?:следующ|друг)(?:ую|ая|ое|ие)(?: станци[юя]| радио| музыку)?|дальше|переключи(?: станцию| радио)?)$/u.test(request)) {
    return hasPlayer ? { type: "radio", index: (radio + 1) % STATIONS.length } : { type: "no_player" };
  }
  if (/не (?:нашла|нашел|нашлась|находит|может найти|включает).*(?:песн|музык|трек)|(?:песн|музык|трек)\S* не (?:наш|наход|включ)/u.test(request)) return radioOrExit(request, hasPlayer);

  if (!VERB.test(request)) return null;
  const rest = request.replace(VERB, "");
  if (/(?:^| )(?:радио|радиостанцию|станцию|запасной вариант|другую музыку)(?: |$)/u.test(rest)) return radioOrExit(rest, hasPlayer);
  const podcast = rest.match(/^(?:.* )?подкаст(?:ы|а)?(?: (.*))?$/u);
  if (podcast && hasPlayer) {
    const topic = (podcast[1] || "").replace(/^(?:про|о|об|на тему|под названием) /u, "").trim();
    if (topic) return { type: "podcast", topic: topic.slice(0, 80) };
  }
  if (/^(?:в|во|режим|фантазию|воображение|вопрос|рассказ|ответ|не) /u.test(rest)) return null;
  if (MUSIC.test(rest)) return { type: "exit" };
  return /^(?:включи|включай|вруби) /u.test(request) ? { type: "exit" } : null;
}

function radioOrExit(text, hasPlayer) {
  if (!hasPlayer) return { type: "no_player" };
  return { type: "radio", index: Math.max(0, STATIONS.findIndex(station => station.match.test(text))) };
}

function play(url, token, title, subtitle) {
  return { audio_player: { action: "Play", item: {
    stream: { url, offset_ms: 0, token },
    metadata: { title: title.slice(0, 120), sub_title: subtitle.slice(0, 120) }
  } } };
}

export function radioPlayback(index) {
  const station = STATIONS[index];
  return { speech: "Включаю " + station.name + ".", directives: play(station.url, "radio-" + index, station.name, "Радио") };
}

export async function podcastPlayback(topic, timeoutMs) {
  const url = "https://itunes.apple.com/search?media=podcast&entity=podcastEpisode&country=ru&limit=5&term=" + encodeURIComponent(topic);
  const { results = [] } = JSON.parse(await fetchText(url, timeoutMs));
  const episode = results.find(item => /^https:\/\//.test(item.episodeUrl || "") && item.trackName);
  if (!episode) return null;
  const show = String(episode.collectionName || "Подкаст");
  return {
    speech: "Включаю подкаст «" + show.slice(0, 100) + "».",
    directives: play(episode.episodeUrl, "podcast-" + (episode.trackId || "episode"), String(episode.trackName), show)
  };
}

export { STATIONS };
