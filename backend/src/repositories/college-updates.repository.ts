import { createHash, randomUUID } from "node:crypto";
import type { Collection, Document } from "mongodb";
import { getDb } from "../config/mongo.js";
import type {
  CollegeAnnouncement,
  CollegeEvent,
} from "../services/college-site.service.js";

export interface CollegeUpdatesSnapshot {
  announcements: CollegeAnnouncement[];
  events: CollegeEvent[];
  sources: { homepage: string; calendar: string };
  fetchedAt: string;
}

interface StoredSnapshot extends CollegeUpdatesSnapshot {
  contentHash: string;
  version: number;
  archivedAt: Date;
}

interface ScrapeLock {
  _id: string;
  leaseUntil: Date;
  lockToken?: string;
}

function contentHash(snapshot: CollegeUpdatesSnapshot): string {
  const stable = {
    announcements: [...snapshot.announcements].sort((a, b) => a.id.localeCompare(b.id)),
    events: [...snapshot.events].sort((a, b) => a.id.localeCompare(b.id)),
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function publicSnapshot(doc: StoredSnapshot): CollegeUpdatesSnapshot {
  const {
    contentHash: _hash,
    version: _version,
    archivedAt: _archivedAt,
    ...snapshot
  } = doc;
  return snapshot;
}

export class CollegeUpdatesRepository {
  private async collections(): Promise<{
    latest: Collection<Document>;
    versions: Collection<Document>;
  }> {
    const db = await getDb();
    const latest = db.collection("college_updates_latest");
    const versions = db.collection("college_updates_versions");
    await Promise.all([
      latest.createIndex({ key: 1 }, { unique: true }),
      versions.createIndex({ key: 1, version: 1 }, { unique: true }),
      versions.createIndex({ key: 1, contentHash: 1 }, { unique: true }),
    ]);
    return { latest, versions };
  }

  /**
   * Acquire a short lease only while a scrape is running. There is no
   * post-scrape cooldown; releaseScrapeSlot() frees it as soon as work ends.
   * The lease recovers automatically if a serverless invocation is killed.
   */
  async acquireScrapeSlot(leaseMs = 2 * 60_000): Promise<string | null> {
    const db = await getDb();
    const locks: Collection<ScrapeLock> = db.collection<ScrapeLock>(
      "college_updates_scrape_locks",
    );
    const now = new Date();

    await locks.updateOne(
      { _id: "loyola-homepage" },
      { $setOnInsert: { leaseUntil: new Date(0) } },
      { upsert: true },
    );

    const lockToken = randomUUID();
    const result = await locks.updateOne(
      {
        _id: "loyola-homepage",
        $or: [
          { leaseUntil: { $lte: now } },
          // Migrate the previous cooldown document, which has nextAllowedAt
          // but no leaseUntil, so it cannot leave the scraper stuck.
          { leaseUntil: { $exists: false } },
        ],
      },
      {
        $set: {
          leaseUntil: new Date(now.getTime() + leaseMs),
          lockToken,
        },
      },
    );

    return result.modifiedCount === 1 ? lockToken : null;
  }

  async releaseScrapeSlot(lockToken: string): Promise<void> {
    const db = await getDb();
    const locks: Collection<ScrapeLock> = db.collection<ScrapeLock>(
      "college_updates_scrape_locks",
    );
    await locks.updateOne(
      { _id: "loyola-homepage", lockToken },
      {
        $set: { leaseUntil: new Date(0) },
        $unset: { lockToken: "" },
      },
    );
  }

  async getLatest(): Promise<CollegeUpdatesSnapshot | null> {
    const { latest } = await this.collections();
    const doc = await latest.findOne({ key: "loyola-homepage" });
    return doc ? publicSnapshot(doc as unknown as StoredSnapshot) : null;
  }

  async archive(snapshot: CollegeUpdatesSnapshot): Promise<{
    changed: boolean;
    version: number;
    announcements: number;
    events: number;
  }> {
    const { latest, versions } = await this.collections();
    const key = "loyola-homepage";
    const hash = contentHash(snapshot);
    const previousDoc = await latest.findOne({ key });
    const previous = previousDoc as unknown as (StoredSnapshot & { key: string }) | null;

    if (previous?.contentHash === hash) {
      await latest.updateOne(
        { key, contentHash: hash },
        { $set: { fetchedAt: snapshot.fetchedAt, sources: snapshot.sources } },
      );
      return {
        changed: false,
        version: previous.version,
        announcements: snapshot.announcements.length,
        events: snapshot.events.length,
      };
    }

    const version = (previous?.version ?? 0) + 1;
    const stored: StoredSnapshot & { key: string } = {
      ...snapshot,
      key,
      contentHash: hash,
      version,
      archivedAt: new Date(),
    };

    await versions.insertOne(stored as unknown as Document);
    await latest.replaceOne({ key }, stored as unknown as Document, { upsert: true });

    return {
      changed: true,
      version,
      announcements: snapshot.announcements.length,
      events: snapshot.events.length,
    };
  }
}

export const collegeUpdatesRepository = new CollegeUpdatesRepository();
