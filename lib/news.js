import { fetchText } from "./http.js";

const GENERAL_FEEDS = ["https://lenta.ru/rss/top7", "https://www.interfax.ru/rss.asp"];
const FILLER = /(?:^| )(?:а|и|ну|какие|какая|последние|последних|главные|главное|свежие|самые|сегодня|сегодняшние|сейчас|расскажи|прочитай|прочти|озвучь|скажи|покажи|найди|включи|давай|хочу|узнать|послушать|что|там|есть|мне|пожалуйста|дня|за день|новости|новостей|новостям|в мире|мира|мировые|в россии|россии)(?= |$)/gu;

// null: not a news request; "": general news; otherwise the topic.
export function newsTopic(command) {
  if (/^(?:что нового|что случилось|что произошло)(?: (?:в мире|в россии|сегодня))*$/u.test(command)) return "";
  if (!/(?:^| )новост(?:и|ей|ям)(?: |$)/u.test(command) || /подробн|что такое|почему|придумай|сочини/u.test(command)) return null;
  let rest = command, before;
  do { before = rest; rest = rest.replace(FILLER, " ").replace(/\s+/g, " ").trim(); } while (rest !== before);
  rest = rest.replace(/^(?:про|о|об|обо|по|на тему|в|во|из|на) /u, "").trim();
  return rest.length > 60 ? null : rest;
}

function decode(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", laquo: "«", raquo: "»", mdash: "—", ndash: "–" };
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(x?)([0-9a-f]+);/gi, (all, hex, code) => {
      const n = parseInt(code, hex ? 16 : 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
    })
    .replace(/&([a-z]+);/gi, (all, name) => named[name.toLowerCase()] ?? " ")
    .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

export function parseTitles(xml, count = 3) {
  return [...xml.matchAll(/<item\b[^>]*>[\s\S]*?<title>([\s\S]*?)<\/title>/g)]
    .map(match => decode(match[1])).filter(Boolean).slice(0, count);
}

export async function searchNews(query, timeoutMs, count = 3) {
  const url = "https://news.google.com/rss/search?hl=ru&gl=RU&ceid=RU:ru&q=" + encodeURIComponent(query + " when:7d");
  return parseTitles(await fetchText(url, timeoutMs), count);
}

export async function headlines(topic, timeoutMs) {
  // Google appends " - Source" to each title; it is not worth reading aloud.
  if (topic) return (await searchNews(topic, timeoutMs)).map(title => title.replace(/ - [^-]+$/, ""));
  return Promise.any(GENERAL_FEEDS.map(async url => {
    const titles = parseTitles(await fetchText(url, timeoutMs));
    if (!titles.length) throw new Error("EMPTY_FEED");
    return titles;
  }));
}
