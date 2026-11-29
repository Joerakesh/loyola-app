import axios from "axios";
import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import { isTag, type AnyNode, type Element } from "domhandler";

const SITE_ORIGIN = "https://www.loyolacollege.edu";
const HOME_URL = `${SITE_ORIGIN}/index`;
const HOME_FALLBACK_URL = `${SITE_ORIGIN}/`;
const CALENDAR_URL = `${SITE_ORIGIN}/acnew`;
const CACHE_TTL_MS = 5 * 60_000;

export interface CollegeAnnouncement {
  id: string;
  title: string;
  url: string;
  source: string;
}

export interface CollegeEvent {
  id: string;
  title: string;
  url: string;
  details: string;
  department?: string;
  dateLabel?: string;
  location?: string;
}

export interface AcademicCalendarEntry {
  dateLabel: string;
  event: string;
  dayOrder?: string;
}

export interface CollegeUpdates {
  announcements: CollegeAnnouncement[];
  events: CollegeEvent[];
  calendar: {
    month: string;
    entries: AcademicCalendarEntry[];
    sourceUrl: string;
  };
  sources: {
    homepage: string;
    calendar: string;
  };
  fetchedAt: string;
}

type CachedUpdates = { expiresAt: number; value: CollegeUpdates };

let cache: CachedUpdates | null = null;
let inFlight: Promise<CollegeUpdates> | null = null;

const http = axios.create({
  timeout: 20_000,
  maxRedirects: 5,
  responseType: "text",
  transformResponse: [(data) => data],
  headers: {
    "User-Agent": "Mozilla/5.0 (compatible; LoyolaStudentApp/1.0; +https://github.com/Joerakesh/loyola-app)",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-IN,en;q=0.9",
    Referer: SITE_ORIGIN + "/",
  },
});

function clean(value: string): string {
  return value.replace(/[\s\u00a0]+/g, " ").trim();
}

function stableId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function absoluteUrl(href: string | undefined, baseUrl = HOME_URL): string {
  if (!href) return baseUrl;
  try {
    const url = new URL(href, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return baseUrl;
    return url.toString();
  } catch {
    return baseUrl;
  }
}

function headingText($: cheerio.CheerioAPI, node: AnyNode): string {
  return clean($(node).text()).toLocaleLowerCase("en");
}

function findHeading(
  $: cheerio.CheerioAPI,
  expected: string,
): Element | undefined {
  return $("h1,h2,h3,h4,h5,h6")
    .toArray()
    .find((node) => isTag(node) && headingText($, node) === expected.toLocaleLowerCase("en"));
}

function isHeading(node: AnyNode): boolean {
  return isTag(node) && /^h[1-6]$/i.test(node.tagName);
}

function collectLinksUntilHeading(
  $: cheerio.CheerioAPI,
  start: Element,
  stopHeadings: Set<string>,
): Element[] {
  const elements = $("body").find("*").toArray();
  const startIndex = elements.indexOf(start);
  if (startIndex < 0) return [];

  const links: Element[] = [];
  for (let index = startIndex + 1; index < elements.length; index += 1) {
    const node = elements[index];
    if (!node) continue;

    if (isHeading(node) && stopHeadings.has(headingText($, node))) break;

    if (isTag(node) && node.tagName === "a" && $(node).attr("href")) {
      links.push(node);
    }
  }
  return links;
}

function scrapeAnnouncements($: cheerio.CheerioAPI): CollegeAnnouncement[] {
  const heading = findHeading($, "Announcements");
  if (!heading) {
    throw new Error("Loyola homepage structure changed: the Announcements heading was not found");
  }

  const links = collectLinksUntilHeading(
    $,
    heading,
    new Set(["upcoming events", "campus news", "latest", "the jesuits"]),
  );
  const seen = new Set<string>();

  return links.flatMap((node) => {
    const link = $(node);
    const title = clean(link.text());
    const href = link.attr("href");
    if (
      !title ||
      !href ||
      /^(view all|read more|know more|explore|close)$/i.test(title)
    ) return [];

    const url = absoluteUrl(href);
    const key = url + "|" + title.toLocaleLowerCase("en");
    if (seen.has(key)) return [];
    seen.add(key);

    return [{
      id: stableId(key),
      title,
      url,
      source: "Loyola College",
    }];
  });
}

const EVENT_STOP_HEADINGS = new Set([
  "the jesuits",
  "about loyola college",
  "administration",
  "campus news",
  "latest",
  "moments captured",
  "event gallery",
  "loyola in numbers",
  "our partners",
  "recruiters",
]);

const DATE_PATTERN =
  /\b(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+20\d{2})?(?:\s*[-–—]\s*(?:(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+)?\d{1,2}(?:st|nd|rd|th)?(?:,?\s+20\d{2})?)?/i;

function getEventCard($: cheerio.CheerioAPI, heading: Element): cheerio.Cheerio<AnyNode> {
  let current = $(heading).parent();
  let fallback = current;

  // Select the smallest ancestor containing a date. The published event cards
  // include a title, department, date and venue, but their wrapper classes vary.
  for (let depth = 0; depth < 7 && current.length; depth += 1) {
    const text = clean(current.text());
    if (DATE_PATTERN.test(text)) return current;
    fallback = current;
    current = current.parent();
  }
  return fallback;
}

function getEventLink(
  $: cheerio.CheerioAPI,
  heading: Element,
  card: cheerio.Cheerio<AnyNode>,
): string {
  const headingLink = $(heading).find("a[href]").first();
  if (headingLink.length) return absoluteUrl(headingLink.attr("href"));

  const parentLink = $(heading).closest("a[href]");
  if (parentLink.length) return absoluteUrl(parentLink.attr("href"));

  const links = card.find("a[href]").toArray();
  const preferred = links.find((node) =>
    isTag(node) && /web link|register|registration|brochure|details/i.test(clean($(node).text())),
  );
  return preferred
    ? absoluteUrl($(preferred).attr("href"))
    : HOME_URL;
}

function scrapeEvents($: cheerio.CheerioAPI): CollegeEvent[] {
  const start = findHeading($, "Upcoming Events");
  if (!start) {
    throw new Error("Loyola homepage structure changed: the Upcoming Events heading was not found");
  }

  const elements = $("body").find("*").toArray();
  const startIndex = elements.indexOf(start);
  if (startIndex < 0) return [];

  const seen = new Set<string>();
  const events: CollegeEvent[] = [];

  for (let index = startIndex + 1; index < elements.length; index += 1) {
    const node = elements[index];
    if (!node) continue;
    if (isHeading(node) && EVENT_STOP_HEADINGS.has(headingText($, node))) break;
    if (!isTag(node) || !/^h[3-5]$/i.test(node.tagName)) continue;

    const title = clean($(node).text());
    if (!title || /^(view all events|upcoming events)$/i.test(title)) continue;

    const card = getEventCard($, node);
    const cardText = clean(card.text());
    const dateLabel = cardText.match(DATE_PATTERN)?.[0];
    const detailText = clean(cardText.replace(title, ""));
    const textParts = card.find("p,small,li,span").toArray()
      .map((part) => clean($(part).text()))
      .filter((part) => part && part !== title);

    const department = textParts.find((part) =>
      /department|institute|school|dean of students|resource centre|resource center|office of/i.test(part),
    );
    const location = textParts.find((part) =>
      /hall|auditorium|campus|building|seminar room|seminar hall|block|laboratory|lab/i.test(part),
    );
    const url = getEventLink($, node, card);
    const key = title.toLocaleLowerCase("en") + "|" + url;
    if (seen.has(key)) continue;
    seen.add(key);

    events.push({
      id: stableId(key),
      title,
      url,
      details: detailText,
      ...(department ? { department } : {}),
      ...(dateLabel ? { dateLabel } : {}),
      ...(location ? { location } : {}),
    });
  }

  return events;
}

/**
 * Exported for fixture-based tests. We require both section headings so a
 * changed upstream layout cannot be mistaken for a successful empty scrape.
 */
export function parseHomepageHtml(html: string): {
  announcements: CollegeAnnouncement[];
  events: CollegeEvent[];
} {
  const $ = cheerio.load(html);
  const pageTitle = clean($("title").first().text());
  const bodyText = clean($("body").text()).slice(0, 500);

  if (/attention required|access denied|just a moment|cloudflare|request blocked/i.test(pageTitle + " " + bodyText)) {
    throw new Error("Loyola returned a bot-protection or access-denied page instead of homepage content");
  }

  const announcements = scrapeAnnouncements($);
  const events = scrapeEvents($);
  if (announcements.length === 0 && events.length === 0) {
    throw new Error("Loyola homepage was parsed but contained no announcements or upcoming events");
  }

  return { announcements, events };
}

function scrapeCalendar($: cheerio.CheerioAPI): CollegeUpdates["calendar"] {
  const month = clean(
    $("h1,h2,h3,h4")
      .toArray()
      .map((node) => clean($(node).text()))
      .find((text) =>
        /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+20\d{2}$/i.test(text),
      ) ?? "",
  );

  const entries: AcademicCalendarEntry[] = [];
  const seen = new Set<string>();

  $("table tr").each((_, row) => {
    const cells = $(row).find("th,td").toArray().map((cell) => clean($(cell).text()));
    if (cells.length < 2) return;

    const dateLabel = cells[0] ?? "";
    const event = cells[1] ?? "";
    const dayOrderCell = cells[2] ?? "";
    if (!dateLabel || /^date$/i.test(dateLabel) || !/\d/.test(dateLabel)) return;

    const key = `${dateLabel}|${event}|${dayOrderCell}`;
    if (seen.has(key)) return;
    seen.add(key);

    entries.push({
      dateLabel,
      event,
      ...(dayOrderCell && /day\s*[- ]?\d+/i.test(dayOrderCell)
        ? { dayOrder: dayOrderCell.match(/day\s*[- ]?\d+/i)?.[0] }
        : {}),
    });
  });

  if (entries.length === 0) {
    $("[data-date]").each((_, node) => {
      const dateLabel = clean($(node).attr("data-date") ?? "");
      const event = clean($(node).find("[class*='event'],[class*='title']").text());
      const dayOrder = clean($(node).find("[class*='day-order']").text());
      if (dateLabel) entries.push({ dateLabel, event, ...(dayOrder ? { dayOrder } : {}) });
    });
  }

  return { month, entries, sourceUrl: CALENDAR_URL };
}

async function fetchHtml(url: string): Promise<string> {
  try {
    const response = await http.get<string>(url);
    const html = typeof response.data === "string" ? response.data : "";
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`upstream HTTP ${response.status}`);
    }
    if (!html || html.length < 500) {
      throw new Error(`upstream returned an empty or unexpectedly short HTML document (${html.length} bytes)`);
    }
    return html;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const suffix = status ? `HTTP ${status}` : error.code ?? "network error";
      throw new Error(`Unable to fetch Loyola page ${url}: ${suffix} - ${error.message}`);
    }
    throw error;
  }
}

async function fetchHomepage(): Promise<{ html: string; sourceUrl: string }> {
  try {
    return { html: await fetchHtml(HOME_URL), sourceUrl: HOME_URL };
  } catch (error) {
    // The root path is retained as a compatibility fallback for older redirects.
    // Do not retry a 403/429: that would only repeat a blocked request.
    const message = error instanceof Error ? error.message : String(error);
    if (!/HTTP 404|HTTP 410/i.test(message)) throw error;
    return { html: await fetchHtml(HOME_FALLBACK_URL), sourceUrl: HOME_FALLBACK_URL };
  }
}

async function scrape(): Promise<CollegeUpdates> {
  const [homepage, calendarHtml] = await Promise.all([
    fetchHomepage(),
    fetchHtml(CALENDAR_URL),
  ]);
  const parsed = parseHomepageHtml(homepage.html);
  const calendar = scrapeCalendar(cheerio.load(calendarHtml));

  return {
    ...parsed,
    calendar,
    sources: { homepage: homepage.sourceUrl, calendar: CALENDAR_URL },
    fetchedAt: new Date().toISOString(),
  };
}

export class CollegeSiteService {
  async scrapeForArchive(): Promise<
    Pick<CollegeUpdates, "announcements" | "events" | "sources" | "fetchedAt">
  > {
    const homepage = await fetchHomepage();
    const parsed = parseHomepageHtml(homepage.html);
    return {
      ...parsed,
      sources: { homepage: homepage.sourceUrl, calendar: CALENDAR_URL },
      fetchedAt: new Date().toISOString(),
    };
  }

  async getUpdates(options: { refresh?: boolean } = {}): Promise<CollegeUpdates> {
    if (!options.refresh && cache && cache.expiresAt > Date.now()) return cache.value;
    if (!options.refresh && inFlight) return inFlight;

    inFlight = scrape()
      .then((value) => {
        cache = { value, expiresAt: Date.now() + CACHE_TTL_MS };
        return value;
      })
      .finally(() => {
        inFlight = null;
      });

    return inFlight;
  }
}

export const collegeSiteService = new CollegeSiteService();
