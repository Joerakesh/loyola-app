import { describe, expect, it } from "vitest";
import { parseHomepageHtml } from "../src/services/college-site.service.js";

const homepageFixture = `
<!doctype html>
<html>
<head><title>Loyola College - Let Your Light Shine</title></head>
<body>
  <main>
    <h2>Announcements</h2>
    <div class="announcement-list">
      <h6><a href="/announcements/fee-concession.pdf">Management Fee Concession | Last Date 2nd December 2026</a></h6>
      <h6><a href="/announcements/springboard.pdf">Springboard Leadership Programme – Session III</a></h6>
    </div>
    <h2>Upcoming Events</h2>
    <div class="events">
      <article>
        <h3><a href="/events/zaminira">ZAMINIRA 2026</a></h3>
        <p>Department of Computer Science</p>
        <p>December 4, 2026</p>
        <p>Loyola College (Loyola College)</p>
        <a href="/register/zaminira">Register</a>
      </article>
      <article>
        <h3>World Conference on Anatomy of AI - WCA 2026</h3>
        <p>Department of Computer Science</p>
        <p>December 16, 2026 - December 17, 2026</p>
        <p>Loyola College (Loyola College)</p>
      </article>
    </div>
    <h2>The Jesuits</h2>
    <p>Inspired by St. Ignatius of Loyola.</p>
  </main>
</body>
</html>
`;

describe("Loyola homepage parser", () => {
  it("extracts announcements and upcoming events from their named sections", () => {
    const result = parseHomepageHtml(homepageFixture);

    expect(result.announcements).toHaveLength(2);
    expect(result.announcements[0]?.title).toContain("Management Fee Concession");
    expect(result.announcements[0]?.url).toBe(
      "https://www.loyolacollege.edu/announcements/fee-concession.pdf",
    );

    expect(result.events).toHaveLength(2);
    expect(result.events[0]?.title).toBe("ZAMINIRA 2026");
    expect(result.events[0]?.department).toBe("Department of Computer Science");
    expect(result.events[0]?.dateLabel).toContain("December 4, 2026");
    expect(result.events[0]?.url).toBe(
      "https://www.loyolacollege.edu/events/zaminira",
    );
    expect(result.events[1]?.url).toBe("https://www.loyolacollege.edu/index");
  });

  it("does not mistake a Cloudflare challenge page for an empty successful scrape", () => {
    expect(() =>
      parseHomepageHtml("<html><head><title>Just a moment...</title></head><body>Cloudflare</body></html>"),
    ).toThrow(/bot-protection|access-denied/i);
  });

  it("fails loudly when the source headings disappear", () => {
    expect(() => parseHomepageHtml("<html><body><h1>Welcome</h1></body></html>"))
      .toThrow(/Announcements heading was not found/);
  });
});
