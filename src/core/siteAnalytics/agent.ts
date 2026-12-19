/**
 * What a visit ran on, read from the browser's user agent. Only these three coarse labels are
 * kept; the user agent itself is never stored.
 */

export type Agent = { device: "Desktop" | "Mobile" | "Tablet"; browser: string; os: string };

/** Crawlers, link unfurlers (Discord, Slack, X...), uptime checkers and headless browsers. */
const BOT_UA =
  /bot\b|bot\/|crawl|spider|slurp|preview|unfurl|embedly|facebookexternalhit|whatsapp|telegram|discord|slack|skype|vkshare|lighthouse|pagespeed|headless|phantomjs|puppeteer|playwright|selenium|curl\/|wget\/|python-|go-http|java\/|okhttp|axios|node-fetch|undici|httpclient|monitor|uptime|pingdom|statuscake|datadog|feedfetcher|rss/i;

export function isBotAgent(ua: string | null | undefined): boolean {
  if (!ua || ua.length < 20) return true;
  return BOT_UA.test(ua);
}

function browserOf(ua: string): string {
  if (/Edg(?:e|A|iOS)?\//.test(ua)) return "Edge";
  if (/OPR\/|Opera/.test(ua)) return "Opera";
  if (/SamsungBrowser\//.test(ua)) return "Samsung Internet";
  if (/YaBrowser\//.test(ua)) return "Yandex";
  if (/Vivaldi\//.test(ua)) return "Vivaldi";
  if (/Firefox\/|FxiOS\//.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua) && /Version\//.test(ua)) return "Safari";
  if (/Safari\//.test(ua)) return "Safari";
  return "Other";
}

function osOf(ua: string): string {
  if (/Windows/.test(ua)) return "Windows";
  if (/iPhone|iPod/.test(ua)) return "iOS";
  if (/iPad/.test(ua)) return "iPadOS";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Linux/.test(ua)) return "Linux";
  return "Other";
}

function deviceOf(ua: string): Agent["device"] {
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) return "Tablet";
  if (/Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(ua)) return "Mobile";
  return "Desktop";
}

export function parseAgent(ua: string): Agent {
  return { device: deviceOf(ua), browser: browserOf(ua), os: osOf(ua) };
}
