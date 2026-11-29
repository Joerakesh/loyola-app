import type { Request, Response } from "express";
import { collegeSiteService } from "../services/college-site.service.js";
import { collegeUpdatesRepository } from "../repositories/college-updates.repository.js";
import { academicCalendarRepository } from "../repositories/academic-calendar.repository.js";

const SNAPSHOT_REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;

type RefreshResult = {
  acquired: boolean;
  changed?: boolean;
  version?: number;
  announcements?: number;
  events?: number;
};

export class CollegeSiteController {
  private async refreshArchive(): Promise<RefreshResult> {
    const acquired = await collegeUpdatesRepository.acquireScrapeSlot();
    if (!acquired) return { acquired: false };

    const snapshot = await collegeSiteService.scrapeForArchive();
    if (snapshot.announcements.length === 0 && snapshot.events.length === 0) {
      throw new Error(
        "Homepage parser returned no announcements or events; refusing to overwrite the last known-good archive",
      );
    }

    const result = await collegeUpdatesRepository.archive(snapshot);
    console.info("Loyola homepage scrape completed", {
      changed: result.changed,
      version: result.version,
      announcements: result.announcements,
      events: result.events,
      fetchedAt: snapshot.fetchedAt,
      source: snapshot.sources.homepage,
    });
    return { acquired: true, ...result };
  }

  private async getCalendarForCurrentMonth(sourceUrl: string) {
    // Use the college's local timezone. UTC can still be on the previous
    // calendar day/month during the first 5.5 hours of an Indian day.
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
    }).formatToParts(new Date());
    const year = Number(parts.find((part) => part.type === "year")?.value);
    const month = Number(parts.find((part) => part.type === "month")?.value);
    const archived = await academicCalendarRepository.getMonth(year, month);

    return {
      month: archived?.month ?? "",
      entries: archived?.entries.map((entry) => ({
        dateLabel: entry.dateLabel,
        event: entry.event,
        ...(entry.dayOrder ? { dayOrder: entry.dayOrder } : {}),
      })) ?? [],
      sourceUrl: archived?.sourceUrl ?? sourceUrl,
    };
  }

  async updates(_req: Request, res: Response) {
    try {
      let snapshot = await collegeUpdatesRepository.getLatest();
      const fetchedAt = snapshot ? Date.parse(snapshot.fetchedAt) : 0;
      const isStale = !snapshot || !Number.isFinite(fetchedAt) ||
        Date.now() - fetchedAt >= SNAPSHOT_REFRESH_AFTER_MS;

      // Vercel serverless functions may be frozen immediately after a response;
      // do not fire-and-forget a refresh from this request. Refresh inline only
      // when the archive is missing or stale, then fall back to stale data if
      // Loyola is temporarily unavailable.
      if (isStale) {
        try {
          const refreshed = await this.refreshArchive();
          if (refreshed.acquired) {
            snapshot = await collegeUpdatesRepository.getLatest() ?? snapshot;
          }
        } catch (error) {
          console.error("Loyola updates refresh failed; serving last known-good snapshot", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (!snapshot) {
        return res.status(503).json({
          status: "error",
          message: "Loyola updates are not available yet. The source could not be fetched and no previous snapshot exists.",
        });
      }

      const calendar = await this.getCalendarForCurrentMonth(snapshot.sources.calendar);
      res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      return res.json({
        status: "success",
        data: { ...snapshot, calendar },
        meta: {
          stale: Date.now() - Date.parse(snapshot.fetchedAt) >= SNAPSHOT_REFRESH_AFTER_MS,
          fetchedAt: snapshot.fetchedAt,
        },
      });
    } catch (error) {
      console.error("College updates database read failed:", {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(503).json({
        status: "error",
        message: "Unable to read college updates from storage",
      });
    }
  }

  async scrapeAndStore(_req: Request, res: Response) {
    try {
      const result = await this.refreshArchive();
      if (!result.acquired) {
        return res.status(429).json({
          status: "error",
          message: "A Loyola homepage refresh is already running or was started within the last five minutes. Try again shortly.",
        });
      }

      return res.json({
        status: "success",
        changed: result.changed,
        version: result.version,
        announcements: result.announcements,
        events: result.events,
        completedAt: new Date().toISOString(),
      });
    } catch (error) {
      console.error("Loyola announcements/events scrape failed; previous archive preserved", {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(502).json({
        status: "error",
        message: "Unable to scrape Loyola College announcements and events. The previous MongoDB archive was preserved.",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export const collegeSiteController = new CollegeSiteController();
