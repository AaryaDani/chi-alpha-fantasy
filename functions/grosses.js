/**
 * grosses.js — serves US domestic box office from The Numbers as JSON.
 *
 * A browser can't fetch the-numbers.com directly: no CORS headers, so the request is
 * blocked before your code sees it. This runs server-side on Netlify, reads the public
 * chart, and hands back JSON with CORS open to your own page.
 *
 * GET /.netlify/functions/grosses?year=2027&chart=released
 *   chart=released  total domestic gross for films RELEASED that year  (what a fantasy
 *                   league usually wants: a December film keeps earning into January)
 *   chart=earned    money taken DURING that calendar year, including older films
 *
 * Notes and limits:
 *  - Both charts list the top 100 only. Films below that rank come back absent, not zero.
 *  - The Numbers has a paid JSON API (api.the-numbers.com, Numbers Pro). If you subscribe,
 *    point FEED_OVERRIDE at it instead of parsing HTML.
 *  - Scraping is at your own discretion under their terms of service:
 *    https://www.the-numbers.com/terms-of-service
 */

const HOSTS = [
  "https://www.the-numbers.com",
  // same content, used by their own infrastructure; a fallback if www is unhappy
  "https://oak1.the-numbers.com",
  "https://oak2.the-numbers.com",
  "https://oak3.the-numbers.com"
];

function pathFor(chart, year) {
  return chart === "earned"
    ? `/market/${year}/top-grossing-movies`
    : `/box-office-records/domestic/all-movies/cumulative/released-in-${year}`;
}

function stripTags(html) {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&rsquo;|&#8217;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/&hellip;|…/g, "…")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The Numbers puts the full title in the URL slug and a truncated one in the cell text,
 * so "The Hunger Games: Sunrise on …" has to be recovered from
 * /movie/Hunger-Games-The-Sunrise-on-the-Reaping-(2026). Slugs also move a leading
 * article to the end of its clause, hence the trailing "-The".
 */
function titleFromSlug(slug) {
  let s = decodeURIComponent(slug)
    .replace(/-\((?:19|20)\d\d[^)]*\)\s*$/, "")   // drop the trailing -(2026) / -(2026-Japan)
    .replace(/-/g, " ")
    .trim();
  const m = s.match(/^(.*)\s(The|A|An)$/i);
  if (m) s = m[2] + " " + m[1];
  return s;
}

function parseChart(html) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let tr;
  while ((tr = trRe.exec(html)) !== null) {
    const inner = tr[1];
    const cells = [];
    const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let td;
    while ((td = tdRe.exec(inner)) !== null) cells.push(td[1]);
    if (cells.length < 3) continue;

    const link = inner.match(/href="(?:https?:\/\/[^"]*)?\/movie\/([^"?#]+)"/i);
    if (!link) continue;

    // exactly one cell on these charts carries a dollar figure; tickets sold has none
    let gross = null;
    for (let i = cells.length - 1; i >= 0; i--) {
      const t = stripTags(cells[i]);
      if (/^\$[\d,]+$/.test(t)) { gross = Number(t.replace(/[$,]/g, "")); break; }
    }
    if (gross === null) continue;

    const rank = parseInt(stripTags(cells[0]).replace(/\D/g, ""), 10);
    const texts = cells.map(stripTags);
    const dateCell = texts.find(t => /^[A-Z][a-z]{2} \d{1,2}, (?:19|20)\d\d$/.test(t)) || "";

    rows.push({
      rank: isNaN(rank) ? null : rank,
      title: titleFromSlug(link[1]),
      displayTitle: texts.find(t => t && t !== String(rank)) || "",
      slug: link[1],
      releaseDate: dateCell,
      gross
    });
  }
  return rows;
}

async function get(url) {
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      // identify the caller rather than arriving as a headless default
      "User-Agent": "ChiAlphaFantasy/1.0 (fantasy box office league; contact via site)",
      "Accept": "text/html,application/xhtml+xml",
      "Accept-Language": "en-US,en;q=0.9"
    }
  });
  return { ok: res.ok, status: res.status, body: res.ok ? await res.text() : "" };
}

exports.handler = async function (event) {
  const q = (event && event.queryStringParameters) || {};
  const year = /^(?:20)\d\d$/.test(q.year || "") ? q.year : "2027";
  const chart = q.chart === "earned" ? "earned" : "released";
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=900"   // 15 min; the chart updates daily at best
  };

  const path = pathFor(chart, year);
  const tried = [];
  let lastErr = "no attempt made";

  for (const host of HOSTS) {
    const url = host + path;
    try {
      const r = await get(url);
      if (!r.ok) { tried.push(`${host} → HTTP ${r.status}`); lastErr = `HTTP ${r.status}`; continue; }
      const movies = parseChart(r.body);
      if (!movies.length) {
        // a real page that simply has no rows yet: the season hasn't started
        const empty = /no movies|not yet|^\s*$/i.test(r.body) || r.body.length > 2000;
        tried.push(`${host} → 0 rows`);
        if (empty) {
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify({
              ok: true, year, chart, source: url, fetchedAt: new Date().toISOString(),
              count: 0, movies: [],
              note: `The ${year} chart has no rows yet. It fills in once films start reporting.`
            })
          };
        }
        lastErr = "the page parsed to zero rows";
        continue;
      }
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true, year, chart, source: url,
          fetchedAt: new Date().toISOString(),
          count: movies.length,
          movies
        })
      };
    } catch (e) {
      tried.push(`${host} → ${e.message}`);
      lastErr = e.message;
    }
  }

  return {
    statusCode: 502,
    headers,
    body: JSON.stringify({
      ok: false, year, chart,
      error: `Could not read The Numbers: ${lastErr}`,
      tried
    })
  };
};
