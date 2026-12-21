/**
 * E-Hentai bridge — https://e-hentai.org / https://exhentai.org
 *
 * Gallery-oriented site (doujinshi, manga, artist CGs, …). Galleries have no chapter
 * structure, so this bridge uses the "direct" capability: `getSeriesPages` returns a
 * flat list of image URLs for each gallery.
 *
 * Auth is cookie-based: the user signs in on the forums' own page inside the app, and the
 * session cookies it sets become the `cookies` setting (a browser tab, which can't read them,
 * pastes them instead). Without auth, browsing is limited to the default content filter.
 * ExHentai (sadpanda) additionally requires a valid `igneous` cookie.
 *
 * API surface:
 *  - Gallery listing/search: HTML scraping of /?f_search=Q, walked via the site's ?next=GID seek link
 *  - Gallery metadata: JSON via POST api.e-hentai.org/api.php (gdata method)
 *  - Page image URLs: gallery viewer HTML for filehashes + showpage API per image
 */
import {
  BridgeBase,
  type BridgeInfo,
  type CardBadge,
  type Filter,
  type HttpRequest,
  type HttpResponse,
  type ImageRequest,
  type LinkTarget,
  type InferSettings,
  type InfoCell,
  type ListRequest,
  type Page,
  type PageThumbnail,
  type PagedRequest,
  type PagedResults,
  type RelatedSeriesGroup,
  type SearchRequest,
  type SeriesEntry,
  type SeriesInfo,
  type SeriesList,
  type SettingActionResult,
  type SettingDescriptor,
  type SettingsForm,
  type TagGroup,
  type TagKind,
  abbreviateLanguage,
  decodeCursor,
  defineBridge,
  defineSettings,
  encodeCursor,
  parseRateLimited,
  rateLimitedMessage,
  loginRequiredMessage,
  seriesGoneMessage,
} from "@comical/sdk";
import { hintsForCategory } from "./cover-hints";
import { bridgeIcon } from "./core/icon";

const EH_BASE = "https://e-hentai.org";
const EX_BASE = "https://exhentai.org";
const EH_API = "https://api.e-hentai.org/api.php";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// f_cats is a bitmask of **excluded** categories; 0 = show all.
// To show only selected categories: f_cats = ALL_CATS_MASK ^ selected_bits.
const CAT_BITS: Record<string, number> = {
  misc: 1,
  doujinshi: 2,
  manga: 4,
  "artist-cg": 8,
  "game-cg": 16,
  "image-set": 32,
  cosplay: 64,
  "asian-porn": 128,
  "non-h": 256,
  western: 512,
};
const ALL_CATS_MASK = Object.values(CAT_BITS).reduce((a, b) => a | b, 0); // 1023

// ── Settings ──────────────────────────────────────────────────────────────────

const SETTINGS = defineSettings([
  {
    type: "web-login",
    key: "cookies",
    label: "Account",
    description: "Sign in for favorites and ExHentai.",
    url: "https://forums.e-hentai.org/index.php?act=Login",
    cookies: ["ipb_member_id", "ipb_pass_hash"],
    cookieUrls: [`${EX_BASE}/`],
  },
  {
    type: "boolean",
    key: "exhentai",
    label: "Use ExHentai (Sadpanda)",
    description:
      "Browse exhentai.org instead of e-hentai.org. Requires an account that has ExHentai access.",
    default: false,
  },
  {
    type: "enum",
    key: "favcat",
    label: "Default favorites category",
    description:
      "Which of your 10 favorite categories (0–9) new favorites are added to. " +
      "Browsing always shows all categories merged.",
    options: Array.from({ length: 10 }, (_, i) => ({ value: String(i), label: String(i) })),
    default: "0",
  },
]);
type Settings = InferSettings<typeof SETTINGS>;
const TEST_LOGIN = "test-login";

// ── DTOs ──────────────────────────────────────────────────────────────────────

interface GMetadata {
  gid: number;
  token: string;
  title: string;
  title_jpn?: string;
  category?: string;
  thumb?: string;
  uploader?: string;
  /** Epoch seconds. */
  posted?: string;
  filecount?: string;
  /** Bytes, all pages together. */
  filesize?: number;
  /** Out of 5. */
  rating?: string;
  tags?: string[];
  error?: string;
  /** The newest version of this gallery — itself, unless a newer upload superseded it. */
  current_gid?: string | number;
  current_key?: string;
}

interface GDataResponse {
  gmetadata?: GMetadata[];
}


// ── HTML parsing helpers ──────────────────────────────────────────────────────

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(parseInt(n, 10)));
}

/**
 * Extract ordered { gid, token } pairs from a gallery listing page.
 * Deduplicates so each gallery appears once (every listing card links to its
 * gallery twice — once for the thumbnail, once for the title).
 */
function extractGalleryPairs(html: string): Array<{ gid: number; token: string }> {
  const pairs: Array<{ gid: number; token: string }> = [];
  const seen = new Set<string>();
  const re = /href="https?:\/\/(?:e-hentai|exhentai)\.org\/g\/(\d+)\/([a-f0-9]+)\/"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const key = `${m[1]}:${m[2]}`;
    if (!seen.has(key)) {
      seen.add(key);
      pairs.push({ gid: parseInt(m[1]!, 10), token: m[2]! });
    }
  }
  return pairs;
}

/**
 * Extract the next-page cursor URL from a listing page.
 * E-hentai uses `?next=GID` cursor pagination; the next-page link is the
 * only anchor on the page whose href contains `?next=` or `&next=`.
 *
 * The href is HTML-encoded, so a search's next link looks like
 * `?f_search=q&amp;next=GID`. Decode it — otherwise the literal `&amp;`
 * turns `next` into a bogus `amp;next` param the site ignores, and every
 * "next page" silently re-serves page 1. (The home/popular next link has no
 * extra params, hence no `&amp;`, which is why only searches broke.)
 */
function extractNextUrl(html: string): string | undefined {
  // The `&` separating params is HTML-encoded, so a search cursor reads `...&amp;next=GID`;
  // allow the optional `amp;` so the match succeeds, then decode `&amp;` → `&` for a usable URL.
  const href = html.match(/href=["']([^"']*[?&](?:amp;)?next=\d+[^"']*)["']/)?.[1];
  return href ? decodeEntities(href) : undefined;
}

/** Pull the full image URL from a showpage HTML page. */
function extractImageUrl(fragment: string): string | undefined {
  return (
    fragment.match(/id="img"\s+src="([^"]+)"/)?.[1] ??
    fragment.match(/src="([^"]+)"\s[^>]*id="img"/)?.[1]
  );
}

const HOUR_MS = 60 * 60 * 1000;
/** The site states the ban's length; this covers a page that doesn't. */
const DEFAULT_BAN_MS = 3 * HOUR_MS;
/** The image quota regenerates continuously; an hour buys back a useful amount of it. */
const QUOTA_WAIT_MS = HOUR_MS;
/** The too-fast warning names no wait; a minute's quiet is well clear of the burst that drew it. */
const TOO_FAST_WAIT_MS = 60_000;

/**
 * The site's warning, served (with a 200) in place of a page, that we're loading pages too fast —
 * the step before an IP ban. Like the ban notice it's a bare sentence or two, so a real page that
 * merely quotes it is far too long to be one.
 */
export function tooFastWarning(html: string): Error | undefined {
  if (html.length > 2000 || !/opening pages too fast/i.test(html)) return undefined;
  return new Error(rateLimitedMessage(TOO_FAST_WAIT_MS, "opening pages too fast"));
}

/**
 * The rate-limited error for a page that is the site refusing us rather than content: the IP-ban
 * notice or the too-fast warning it serves (with a 200) in place of any page, or the quota-exceeded
 * placeholder it puts in a viewer page's image slot. Hosts hold this bridge until the stated wait
 * instead of hammering a ban into a longer one.
 */
export function sourceRefusal(html: string, imageUrl?: string): Error | undefined {
  if (imageUrl && /\/509s?\.gif(?:$|\?)/.test(imageUrl)) {
    return new Error(rateLimitedMessage(QUOTA_WAIT_MS, "image quota exceeded"));
  }
  const warning = tooFastWarning(html);
  if (warning) return warning;
  // The notice is a bare sentence or two; a real page that merely mentions a ban (a comment, a
  // title) is far longer.
  if (html.length > 2000 || !/temporarily banned/i.test(html)) return undefined;
  const expires = html.match(/ban expires in ([^.<]+)/i)?.[1] ?? "";
  const units: Record<string, number> = { day: 24 * HOUR_MS, hour: HOUR_MS, minute: 60_000, second: 1000 };
  let ms = 0;
  for (const [, n, unit] of expires.matchAll(/(\d+)\s*(day|hour|minute|second)s?/gi)) {
    ms += Number(n) * units[unit!.toLowerCase()]!;
  }
  return new Error(rateLimitedMessage(ms > 0 ? ms : DEFAULT_BAN_MS, "IP temporarily banned"));
}

/** gdata's per-gallery answer for an id/token pair it doesn't know — a deleted gallery, or a bad token. */
const UNKNOWN_GALLERY = /key missing|incorrect key/i;

/** e-hentai.org's notice for a gallery it won't show this visitor. Not proof it's gone: ExHentai-only
 *  galleries get it too, so it's the cue to ask ExHentai rather than to give up (see `galleryHtml`). */
const UNAVAILABLE_GALLERY = /This gallery has been removed or is unavailable/i;

const EX_ONLY_SIGNED_OUT = loginRequiredMessage("cookies", "This gallery is only on ExHentai. Sign in to read it.");
const EX_NO_ACCESS = "this gallery is only available on ExHentai, and your account doesn't have ExHentai access";

/**
 * The series-gone error for a gallery page that is the site saying the gallery doesn't exist: its
 * bare "Key missing, or incorrect key provided." body, or a copyright takedown notice. The generic
 * "This gallery has been removed or is unavailable." is NOT one — the site shows it for galleries
 * that are only hidden from this account (ExHentai-only, or missing cookies) too.
 */
export function galleryGone(html: string): Error | undefined {
  // Both are short notices; a real gallery page that quotes one (a comment, a title) is far longer.
  if (html.length > 10_000) return undefined;
  if (UNKNOWN_GALLERY.test(html) && html.length < 500) return new Error(seriesGoneMessage());
  const claimant = html.match(/unavailable due to a copyright claim by ([^<.]+)/i)?.[1]?.trim();
  if (claimant) return new Error(seriesGoneMessage(`Copyright claim by ${decodeEntities(claimant)}`));
  return undefined;
}

/** Extract { hash, pageNum } pairs from a gallery viewer page. */
function extractPageHashes(html: string): Array<{ hash: string; pageNum: number }> {
  const re = /href="https?:\/\/(?:e-hentai|exhentai)\.org\/s\/([a-f0-9]+)\/\d+-(\d+)"/g;
  const results: Array<{ hash: string; pageNum: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    results.push({ hash: m[1]!, pageNum: parseInt(m[2]!, 10) });
  }
  return results;
}


// ── Auth helpers ──────────────────────────────────────────────────────────────

/**
 * Parse a pasted cookie blob into a name→value map. Accepts both a tidy
 * "ipb_member_id=…; ipb_pass_hash=…" string and a full `document.cookie` dump (many cookies,
 * possibly newline-separated); only the names the bridge cares about are read by the caller.
 */
export function parseCookieString(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(/[;\n]+/)) {
    const s = part.trim();
    if (!s) continue;
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    const name = s.slice(0, eq).trim();
    const value = s.slice(eq + 1).trim();
    if (value) out[name] = value;
  }
  return out;
}

/**
 * The account's names for its ten favorite categories, from the category bar atop favorites.php
 * (a `.fp` block per slot: count, icon, name — EhViewer reads it the same way). Null when the page
 * doesn't carry all ten, so a changed layout never mislabels a slot.
 */
export function parseFavoriteCategories(html: string): { name: string; count: number }[] | null {
  const starts = [...html.matchAll(/<div\b[^>]*\bclass="fp(?:\s[^"]*)?"[^>]*>/gi)].map((m) => m.index!);
  if (starts.length < 10) return null;
  const out: { name: string; count: number }[] = [];
  for (let i = 0; i < 10; i++) {
    const block = html.slice(starts[i], starts[i + 1] ?? starts[i]! + 2000);
    const texts = [...block.matchAll(/<div\b[^>]*>([^<]*)<\/div>/gi)].map((m) => decodeEntities(m[1]!).trim());
    const name = texts[2];
    if (!name) return null;
    out.push({ name, count: Number.parseInt(texts[0]!.replace(/,/g, ""), 10) || 0 });
  }
  return out;
}

/** True when a page was served logged-out (e-hentai gates favorites behind a login). */
export function isLoggedOut(html: string): boolean {
  // The explicit gate message, or the IPB login form's username field (only present when signed out).
  return /This page requires you to log on/i.test(html) || /name="UserName"/.test(html);
}

/**
 * Detect whether a gallery is currently favorited from the addfav popup HTML.
 * The popup renders a `favcat` radio per category; the gallery's current slot (0–9) is pre-checked
 * when favorited, otherwise the "favdel" radio is checked. Order-independent within each <input> tag.
 */
export function isFavoritedFromPopup(html: string): boolean {
  for (const m of html.matchAll(/<input[^>]*name="favcat"[^>]*>/gi)) {
    const tag = m[0];
    if (/checked/i.test(tag) && /value="[0-9]"/.test(tag)) return true;
  }
  return false;
}

/**
 * Whether a gallery is favorited, read off its own gallery page: the favorites link there reads
 * "Add to Favorites" until it is, then the name of the category it's in. Unknown (undefined) for a
 * page without the link, or with one that says nothing.
 */
export function favoritedFromGalleryPage(html: string): boolean | undefined {
  const link = html.match(/<a\b[^>]*\bid="favoritelink"[^>]*>([\s\S]*?)<\/a>/i);
  if (!link) return undefined;
  const text = decodeEntities(link[1]!.replace(/<[^>]*>/g, "")).trim();
  if (!text) return undefined;
  return !/^add to favorites$/i.test(text);
}

/**
 * Whether this account opens galleries in the Multi-Page Viewer (an account setting). Its gallery
 * pages then link every thumbnail to `/mpv/` instead of a page's `/s/` viewer. More than one link,
 * as gallery-dl tests it, so a lone stray mention isn't taken for the setting.
 */
export function offersMpv(html: string): boolean {
  return (html.match(/hentai\.org\/mpv\//g)?.length ?? 0) > 1;
}

/** Parse total image count from "Showing 1 - 40 of 185 images" banner. */
function extractFilecount(html: string): number {
  // E-hentai formats counts ≥1000 with commas ("1,110"), so strip them before parsing.
  return parseInt((html.match(/of ([\d,]+) images?/)?.[1] ?? "0").replace(/,/g, ""), 10);
}

// ── Tag helpers ───────────────────────────────────────────────────────────────

/**
 * Language-namespace values that aren't actual languages but translation states; excluded so a card's
 * language badge shows the real language (e.g. "english", not "translated").
 */
const LANG_MODIFIERS: ReadonlySet<string> = new Set([
  "translated", "rewrite", "speechless", "textless", "text cleaned",
]);

/**
 * Card badges for an e-hentai gallery, from its gdata: the category (gallery type, e.g. "Doujinshi")
 * bottom-left, and the primary language as a terse abbreviation ("EN") bottom-right. Both come from
 * metadata already fetched for the card, so there's no extra request.
 */
export function cardBadges(meta: GMetadata): CardBadge[] {
  const badges: CardBadge[] = [];
  if (meta.category) badges.push({ text: meta.category, position: "bottom-left", tone: "neutral" });
  const langs = groupTagsByNs(meta.tags ?? []).get("language") ?? [];
  const lang = langs.find((l) => !LANG_MODIFIERS.has(l.toLowerCase()));
  if (lang) badges.push({ text: abbreviateLanguage(lang), position: "bottom-right", tone: "info" });
  return badges;
}

/** Group gdata tags (format "namespace:value") by namespace. */
function groupTagsByNs(tags: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const t of tags) {
    const colon = t.indexOf(":");
    const ns = colon === -1 ? "misc" : t.slice(0, colon);
    const val = colon === -1 ? t : t.slice(colon + 1);
    let arr = map.get(ns);
    if (!arr) { arr = []; map.set(ns, arr); }
    arr.push(val);
  }
  return map;
}

/**
 * Build the e-hentai search token for a single tag, so a host can drop it straight into the search
 * box. The trailing `$` pins an exact tag match (the site's own tag links do the same). The "misc"
 * namespace is the bridge's bucket for colon-less tags, which have no real e-hentai namespace, so
 * those search unscoped.
 */
function tagSearchToken(ns: string, value: string): string {
  return ns === "misc" ? `"${value}$"` : `${ns}:"${value}$"`;
}

// Namespaces that map to a semantic TagKind; others get no kind.
const TAG_KINDS: Record<string, TagKind> = {
  female: "theme",
  male: "theme",
  tag: "theme",
};

// Human-readable labels for known EH tag namespaces.
const NS_LABELS: Record<string, string> = {
  artist: "Artists",
  group: "Groups",
  parody: "Parodies",
  character: "Characters",
  female: "Female Tags",
  male: "Male Tags",
  tag: "Tags",
  language: "Languages",
  misc: "Misc",
};

// ── Thumbnail helpers ─────────────────────────────────────────────────────────

/** s.exhentai.org thumbnails require the igneous cookie; ehgt.org is the same CDN without auth. */
function normalizeThumbUrl(url: string): string {
  return url.replace(/^https?:\/\/s\.exhentai\.org\/t\//, "https://ehgt.org/");
}

/**
 * Each listing thumbnail's shape (width / height), keyed by its normalized URL. The listing draws
 * every cover with an inline `style="height:Hpx;width:Wpx"` sized to the picture, and that URL is
 * the very `thumb` gdata returns, so the shape comes free with HTML already in hand. A display mode
 * that doesn't size its images inline simply yields nothing, and its covers carry no shape.
 */
function thumbAspectsFromHtml(html: string): Map<string, number> {
  const aspects = new Map<string, number>();
  for (const [tag] of html.matchAll(/<img\b[^>]*>/g)) {
    const size = /style="[^"]*\bheight:\s*(\d+)px;\s*width:\s*(\d+)px/.exec(tag);
    if (!size) continue;
    const height = Number(size[1]);
    const width = Number(size[2]);
    if (!(width > 0 && height > 0)) continue;
    // Lazy-loaded rows carry a 1px placeholder in `src` and the real picture in `data-src`.
    const url = /\bdata-src="(https?:[^"]+)"/.exec(tag)?.[1] ?? /\bsrc="(https?:[^"]+)"/.exec(tag)?.[1];
    if (url) aspects.set(normalizeThumbUrl(url), width / height);
  }
  return aspects;
}

/** One sprite tile's geometry: its rect `{x,y,w,h}` inside the sheet at `src`, plus the sheet's own
 *  pixel size `{sheetWidth,sheetHeight}`. The sheet size is what scales the crop, so it must be the
 *  whole sheet — not the tile — or mixed-size galleries crop the wrong region. */
export interface SpriteTile {
  src: string;
  x: number;
  y: number;
  w: number;
  h: number;
  sheetWidth: number;
  sheetHeight: number;
}

/**
 * Parse per-page sprite thumbnails from the gallery viewer HTML.
 * Structure: <a href=".../{gid}-{pageNum}"><div style="width:{w}px;height:{h}px;background:... url({src}) -{x}px [-{y}px] ...">
 * A viewer page can span multiple montage sheets and the tiles can have varying sizes (mixed-aspect
 * galleries) and even sit on a second row, so each sheet is sized from its own tiles' extents.
 */
export function extractViewerThumbnails(html: string): Map<number, SpriteTile> {
  const re = /href="https?:\/\/(?:e-hentai|exhentai)\.org\/s\/[a-f0-9]+\/\d+-(\d+)"><div[^>]+style="width:(\d+)px;height:(\d+)px;background:(?:[a-z]+ )?url\(([^)]+)\)\s*(-?\d+)px(?:\s+(-?\d+)px)?/g;
  const entries: Array<{ pageNum: number; src: string; x: number; y: number; w: number; h: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    entries.push({
      pageNum: parseInt(m[1]!, 10),
      w: parseInt(m[2]!, 10),
      h: parseInt(m[3]!, 10),
      src: m[4]!.trim(),
      x: Math.abs(parseInt(m[5]!, 10)),
      y: m[6] != null ? Math.abs(parseInt(m[6], 10)) : 0,
    });
  }
  // Size each montage sheet from the extents of the tiles that reference it (the bottom-right corner
  // of its furthest tile), keyed by src — never mix dimensions across sheets.
  const sheetW = new Map<string, number>();
  const sheetH = new Map<string, number>();
  for (const e of entries) {
    sheetW.set(e.src, Math.max(sheetW.get(e.src) ?? 0, e.x + e.w));
    sheetH.set(e.src, Math.max(sheetH.get(e.src) ?? 0, e.y + e.h));
  }
  const map = new Map<number, SpriteTile>();
  for (const e of entries) {
    map.set(e.pageNum, {
      src: e.src,
      x: e.x,
      y: e.y,
      w: e.w,
      h: e.h,
      sheetWidth: sheetW.get(e.src)!,
      sheetHeight: sheetH.get(e.src)!,
    });
  }
  return map;
}

/** Describe a sprite tile as slice metadata; the client (web SVG / native region-decode) crops it
 *  from the shared sheet, so the original pixels are preserved (no server-side recompression). */
function spriteThumb(t: SpriteTile): PageThumbnail {
  return {
    kind: "sprite",
    sheetUrl: t.src,
    x: t.x,
    y: t.y,
    w: t.w,
    h: t.h,
    sheetWidth: t.sheetWidth,
    sheetHeight: t.sheetHeight,
  };
}


// ── Bridge ────────────────────────────────────────────────────────────────────

const VIEWER_PAGE_SIZE = 20;
/** How long a gallery page fetched for one open is reused by the other calls of that open. */
const GALLERY_PAGE_TTL_MS = 30_000;
/**
 * How long after serving a page a second ask for it counts as a retry. The host remembers what the
 * interceptor answered for 10 minutes and only asks again inside that when the image failed to load
 * (`refresh`), so an ask this soon means the H@H server it was sent to is dead or stalled.
 */
const RETRY_WINDOW_MS = 10 * 60_000;

class EHentaiBridge extends BridgeBase<Settings> {
  /**
   * The platform User-Agent when the host gives a browser one (what its web check's web view sends),
   * else a fixed desktop Chrome one. A challenge answered in a web view with a borrowed User-Agent
   * never clears, so a bridge behind Cloudflare sends the platform's.
   */
  private get ua(): string {
    const host = this.userAgent;
    return host && host.startsWith("Mozilla/5.0") ? host : UA;
  }

  // Cache for viewer-page hashes: key = `${gid}:${viewerPageIndex}`, value = pageNum → hash.
  // Avoids re-fetching the same viewer page when multiple resolvePage calls land simultaneously.
  private readonly hashCache = new Map<string, Map<number, string>>();
  private readonly hashCachePending = new Map<string, Promise<Map<number, string>>>();
  // Cache for viewer-page sprite thumbnails: same key as hashCache.
  private readonly thumbCache = new Map<string, Map<number, SpriteTile>>();
  // Galleries e-hentai.org hides that ExHentai serves, so every later page of one goes there too.
  private readonly exOnly = new Set<number>();
  // Each gallery's front page, briefly, keyed by gid — see `galleryPage`.
  private readonly galleryPages = new Map<number, { at: number; html: Promise<string> }>();
  // Each page's last viewer-page answer, keyed by `{gid}-{n}`: when, and its `nl` key — see `pageImageUrl`.
  private readonly served = new Map<string, { at: number; nl: string | undefined }>();
  // Until when (epoch ms) the site has told us to back off — see `send`.
  private holdUntil = 0;

  readonly info: BridgeInfo = {
    id: "pos5drow.e-hentai",
    name: "E-Hentai",
    version: "0.5.10",
    contractVersion: "2.1.0",
    languages: ["multi"],
    nsfw: true,
    capabilities: ["lists", "search", "filters", "settings", "direct", "favorites"],
    ratings: true,
    iconUrl: bridgeIcon("e-hentai"),
    // The site bans IPs for page-load bursts well short of what a reader or a download produces at
    // full speed, but publishes no rate, and warns first: "opening pages too fast", which holds the
    // bridge (see `send`) — the ban is for pressing on through it. Requests go one at a time half a
    // second apart, and the per-page viewer (/s/, one per image — what a reader or a download
    // hammers) is held to 10 per 10s on top, about a reader paging steadily. The 1-per-3s this
    // replaced was a guess that never drew a warning, and left a reader waiting on every page.
    rateLimit: {
      maxConcurrent: 1,
      minIntervalMs: 500,
      routes: [{ match: "/s/**", limit: 10, windowMs: 10_000 }],
    },
    // The thumbnail CDN isn't what gets an IP banned (the viewer pages and H@H images are), so
    // proxied thumbnails aren't held to the page pacing.
    assetRateLimit: { maxConcurrent: 2, minIntervalMs: 3000, byHost: [{ hosts: ["ehgt.org"] }] },
    // A page image is emitted as its viewer page (`/s/…`, or the multi-page viewer's `#pageN` when
    // its hash isn't known yet), which `interceptImageRequest` opens for the image URL each time the
    // image is fetched. Everything else — covers, sprite sheets, the images themselves — loads
    // directly; none needs a header.
    images: {
      hosts: ["e-hentai.org", "exhentai.org", "hath.network", "ehgt.org"],
      intercept: ["e-hentai.org"],
    },
    // Only for `/img-proxy` sprite-sheet URLs saved by versions before `images`.
    assetProxy: {
      hosts: ["ehgt.org", "exhentai.org", "hath.network"],
      referer: `${EH_BASE}/`,
    },
    linkHosts: ["e-hentai.org", "exhentai.org"],
  };

  getSettings(): SettingDescriptor[] {
    return [...SETTINGS];
  }

  /** Names the favorite slots after the account's own categories when signed in; the bare 0–9 when
   *  not, or when the site can't be read — the form must still open. */
  async loadSettings(): Promise<SettingsForm> {
    const field = <K extends keyof Settings>(key: K) => SETTINGS.find((d) => d.key === key)!;
    const declared = field("favcat") as Extract<SettingDescriptor, { type: "enum" }>;
    let favcat: SettingDescriptor = declared;
    let favFooter: string | undefined;
    if (this.signedIn()) {
      try {
        const html = await this.getHtml(`${this.base()}/favorites.php`);
        const cats = parseFavoriteCategories(html);
        if (isLoggedOut(html)) favFooter = "The site treated your session as signed out, so categories are shown by number.";
        else if (cats) {
          favcat = {
            ...declared,
            description: "Which category new favorites are added to. Browsing always shows them all.",
            options: cats.map((c, i) => ({ value: String(i), label: `${c.name} (${c.count})` })),
          };
        } else favFooter = "Couldn't read your category names, so they're shown by number.";
      } catch (e) {
        if (parseRateLimited((e as Error).message)) throw e;
        favFooter = "Couldn't reach the site for your category names, so they're shown by number.";
      }
    }
    return {
      sections: [
        { title: "Account", items: [field("cookies"), { type: "action", key: TEST_LOGIN, label: "Check sign-in" }] },
        { title: "Site", items: [field("exhentai")] },
        { title: "Favorites", footer: favFooter, items: [favcat] },
      ],
    };
  }

  async runSettingAction(key: string): Promise<SettingActionResult> {
    if (key !== TEST_LOGIN) throw new Error(`unknown settings action "${key}"`);
    if (!this.signedIn()) return { ok: false, message: "Sign in first." };
    const res = await this.send({ url: `${this.base()}/favorites.php`, method: "GET", headers: this.headers(true) });
    // ExHentai answers an account without access, or a missing igneous, with an empty 200.
    if (this.setting("exhentai") && res.status < 400 && !res.body.trim()) {
      return { ok: false, message: "ExHentai sent a blank page: this account has no ExHentai access, or igneous is missing." };
    }
    const html = htmlBody(res.url || `${this.base()}/favorites.php`, res.status, res.body);
    if (isLoggedOut(html)) return { ok: false, message: "The site treated this session as signed out. Sign in again." };
    const cats = parseFavoriteCategories(html);
    const total = cats?.reduce((sum, c) => sum + c.count, 0);
    return { ok: true, message: total === undefined ? "Signed in" : `Signed in · ${total} favorites` };
  }

  private base(): string {
    return this.setting("exhentai") ? EX_BASE : EH_BASE;
  }

  private headers(forHtml = false): Record<string, string> {
    return {
      "User-Agent": this.ua,
      Accept: forHtml
        ? "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
        : "application/json, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Cookie: this.cookieHeader(),
    };
  }

  private absoluteUrl(href: string): string {
    return href.startsWith("http") ? href : this.base() + href;
  }

  /**
   * Every request this bridge makes. The site's too-fast warning arrives as an ordinary 200 page,
   * which the runtime's pacing can't see, so the bridge honors it itself: until the wait is up,
   * every request fails fast as rate-limited instead of reaching a site that just said to back off.
   * Pressing on through the warning is what earns the IP ban.
   */
  private async send(req: HttpRequest): Promise<HttpResponse> {
    const held = this.holdUntil - Date.now();
    if (held > 0) throw new Error(rateLimitedMessage(held, "opening pages too fast"));
    const res = await this.request(req);
    const warning = tooFastWarning(res.body);
    if (warning) {
      this.holdUntil = Date.now() + (parseRateLimited(warning.message)?.retryAfterMs ?? TOO_FAST_WAIT_MS);
      throw warning;
    }
    return res;
  }

  private async getHtml(url: string): Promise<string> {
    const res = await this.send({ url, method: "GET", headers: this.headers(true) });
    return htmlBody(url, res.status, res.body);
  }

  /**
   * A page of one gallery (`/mpv/`, `/g/`, `/s/`), from ExHentai when e-hentai.org hides it. That
   * switch is taken whatever the `exhentai` setting says — a signed-in user who browses e-hentai.org
   * still expects a gallery in their library to open — and is remembered per gallery, since the
   * reader resolves its pages one request at a time.
   */
  private async galleryHtml(gid: number, path: string): Promise<string> {
    const base = this.exOnly.has(gid) ? EX_BASE : this.base();
    const url = base + path;
    const res = await this.send({ url, method: "GET", headers: this.headers(true) });
    // The site's "gone" notices (a takedown, an unknown gallery) come with a 404, so they're read
    // before the status is judged — behind `htmlBody` they'd surface as a generic "HTTP 404" and the
    // gone signal would never reach the host.
    const gone = galleryGone(res.body);
    if (gone) throw gone;
    if (base === EH_BASE && res.body.length < 10_000 && UNAVAILABLE_GALLERY.test(res.body)) {
      if (!this.signedIn()) throw new Error(EX_ONLY_SIGNED_OUT);
      this.exOnly.add(gid);
      return this.galleryHtml(gid, path);
    }
    // ExHentai's "sad panda": an empty page (or a bare redirect) for an account it won't let in.
    if (base === EX_BASE && !res.body.trim()) throw new Error(EX_NO_ACCESS);
    return htmlBody(url, res.status, res.body);
  }

  /**
   * A gallery's front page (`/g/{gid}/{token}/`), shared. Opening a gallery asks for its pages and
   * whether it's a favorite at once, and this one page answers both, so the calls of one open share
   * one fetch (a concurrent ask joins the one in flight). It's kept only for that long: a later
   * visit should see the gallery as it is now. A failed fetch isn't kept at all.
   */
  private galleryPage(gid: number, token: string): Promise<string> {
    const now = Date.now();
    const hit = this.galleryPages.get(gid);
    if (hit && now - hit.at < GALLERY_PAGE_TTL_MS) return hit.html;
    for (const [id, entry] of this.galleryPages) {
      if (now - entry.at >= GALLERY_PAGE_TTL_MS) this.galleryPages.delete(id);
    }
    const entry = { at: now, html: this.galleryHtml(gid, `/g/${gid}/${token}/`) };
    this.galleryPages.set(gid, entry);
    entry.html.catch(() => {
      if (this.galleryPages.get(gid) === entry) this.galleryPages.delete(gid);
    });
    return entry.html;
  }

  private async postJson<T>(url: string, body: unknown): Promise<T> {
    const res = await this.send({
      url,
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status >= 400) throw new Error(`HTTP ${res.status} from API`);
    const refusal = sourceRefusal(res.body);
    if (refusal) throw refusal;
    return JSON.parse(res.body) as T;
  }

  // ── Auth / session ──────────────────────────────────────────────────────────
  // e-hentai's login is gated by Cloudflare + an adaptive reCAPTCHA that always challenges a headless
  // browser, so there's no way to sign in programmatically. Instead the user signs in on the site in a
  // web view (or pastes from a browser that already is) and the durable session cookies (ipb_member_id /
  // ipb_pass_hash, + igneous for ExHentai) are injected on every request. These are long-lived ("stay
  // logged in") cookies.

  /** The stored cookie string — the sign-in's whole jar, or a paste — parsed to a name→value map. */
  private parsedCookies(): Record<string, string> {
    return parseCookieString(this.setting("cookies") ?? "");
  }

  /** Cookie header for a request: the user's ipb_* (+ igneous) cookies plus the nw=1 warning bypass. */
  private cookieHeader(): string {
    const c = this.parsedCookies();
    const parts: string[] = [];
    for (const name of ["ipb_member_id", "ipb_pass_hash", "igneous"]) {
      if (c[name]) parts.push(`${name}=${c[name]}`);
    }
    parts.push("nw=1"); // bypasses the "Offensive For Everyone" content warning site-wide
    return parts.join("; ");
  }

  private signedIn(): boolean {
    const c = this.parsedCookies();
    return !!c.ipb_member_id && !!c.ipb_pass_hash;
  }

  /** Throw a clear error when the cookies needed for account features (favorites) aren't set. */
  private requireAuth(): void {
    if (!this.signedIn()) {
      throw new Error(loginRequiredMessage("cookies", "Sign in to e-hentai to see your favorites."));
    }
  }

  // ── Lists ─────────────────────────────────────────────────────────────────

  getLists(): Promise<SeriesList[]> {
    // Both are standalone pages (neither is a home *section*), so `featured` is what tells a host
    // which one to open on: Popular. Home is the site's front page, still one selector tap away.
    return Promise.resolve([
      { id: "popular", name: "Popular", layout: "grid", featured: true, page: true },
      { id: "home", name: "Home", layout: "grid", page: true },
    ]);
  }

  async getListItems(listId: string, req: ListRequest = {}): Promise<PagedResults<SeriesEntry>> {
    if (listId === "home") {
      return this.fetchListing(this.seekUrl(req.cursor) ?? `${this.base()}/`);
    }
    if (listId === "popular") {
      // /popular is a single snapshot page with no next link — never paginated.
      return this.fetchListing(`${this.base()}/popular`, false);
    }
    throw new Error(`Unknown list: ${listId}`);
  }

  /**
   * Read the seek URL out of a cursor. E-hentai paginates by `?next=GID`, not by page number, so the
   * cursor carries the whole next-page URL the previous response linked to. That URL is
   * self-describing — filters and query included — which is why resuming a search needs no
   * bookkeeping on this side. An absent or unusable cursor means "start over", as everywhere else.
   */
  private seekUrl(cursor: string | undefined): string | undefined {
    const url = decodeCursor<{ url?: unknown }>(cursor)?.url;
    // Only ever follow a cursor back to the site this bridge is configured for.
    return typeof url === "string" && url.startsWith(this.base()) ? url : undefined;
  }

  // ── Search ────────────────────────────────────────────────────────────────

  async getSearchResults(req: SearchRequest): Promise<PagedResults<SeriesEntry>> {
    // A cursor already encodes the full seek URL, query params and all, so there is nothing to
    // rebuild when resuming — hand it straight back to the site.
    const seek = this.seekUrl(req.cursor);
    if (seek) return this.fetchListing(seek);

    const params = new URLSearchParams();
    const parts: string[] = [];

    if (req.text.trim()) parts.push(req.text.trim());

    // Language → search-syntax tags (e.g. "language:english")
    for (const lang of ((req.filters?.find((f) => f.key === "language")?.value ?? []) as string[])) {
      parts.push(`language:${lang}`);
    }

    // Category multiselect → exclusion bitmask (f_cats = all ^ selected)
    const cats = (req.filters?.find((f) => f.key === "category")?.value ?? []) as string[];
    if (cats.length > 0) {
      const included = cats.reduce((acc, c) => acc | (CAT_BITS[c] ?? 0), 0);
      params.set("f_cats", String(ALL_CATS_MASK ^ included));
    }

    if (parts.length) params.set("f_search", parts.join(" "));

    // Minimum rating → advanced-search star floor (f_srdd takes 2–5; "0"/absent = any).
    // E-hentai gallery search has no rating/favorite *sort* (that's Toplists-only), so this
    // star floor is how the site surfaces higher-quality results for a query.
    const minRating = (req.filters?.find((f) => f.key === "minRating")?.value ?? "") as string;
    if (minRating && minRating !== "0") {
      params.set("advsearch", "1");
      params.set("f_srdd", minRating);
    }

    return this.fetchListing(`${this.base()}/?${params.toString()}`);
  }

  private async fetchListing(url: string, paginated = true): Promise<PagedResults<SeriesEntry>> {
    return this.listingFromHtml(await this.getHtml(url), paginated);
  }

  /** Turn a gallery-listing page's HTML into enriched results plus the seek cursor for the next page. */
  private async listingFromHtml(html: string, paginated = true): Promise<PagedResults<SeriesEntry>> {
    const pairs = extractGalleryPairs(html);
    // The `?next=GID` seek link is the only trustworthy "is there more" answer: the last page
    // routinely has a full 25 items, so a per-page count would claim another page exists. Deriving
    // the cursor straight from the link means the two can't disagree — no link, no cursor, walk over.
    const nextUrl = paginated ? extractNextUrl(html) : undefined;
    const nextCursor = nextUrl ? encodeCursor({ url: this.absoluteUrl(nextUrl) }) : undefined;

    if (pairs.length === 0) return { items: [] };

    // gdata API accepts at most 25 pairs per request; chunk accordingly.
    const GDATA_BATCH = 25;
    const metaById = new Map<string, GMetadata>();
    for (let i = 0; i < pairs.length; i += GDATA_BATCH) {
      const chunk = pairs.slice(i, i + GDATA_BATCH);
      const resp = await this.postJson<GDataResponse>(EH_API, {
        method: "gdata",
        gidlist: chunk.map(({ gid, token }) => [gid, token]),
        namespace: 1,
      });
      for (const m of resp.gmetadata ?? []) {
        metaById.set(`${m.gid}:${m.token}`, m);
      }
    }

    const thumbAspects = thumbAspectsFromHtml(html);
    const items: SeriesEntry[] = pairs.map(({ gid, token }): SeriesEntry => {
      const id = `${gid}:${token}`;
      const meta = metaById.get(id);
      // Expunged/superseded galleries (struck-through date in favorites) still carry a valid title and
      // thumbnail and remain viewable — only a genuine API error means there's no data to show.
      if (!meta || meta.error) return { id, title: id };
      const entry: SeriesEntry = { id, title: meta.title ?? id, ...hintsForCategory(meta.category) };
      if (meta.thumb) {
        entry.thumbnailUrl = normalizeThumbUrl(meta.thumb);
        const aspect = thumbAspects.get(entry.thumbnailUrl);
        if (aspect !== undefined) entry.thumbnailAspect = aspect;
      }
      const badges = cardBadges(meta);
      if (badges.length) entry.badges = badges;
      return entry;
    });

    return { items, nextCursor };
  }

  // ── Filters / sort ────────────────────────────────────────────────────────

  getFilters(): Promise<Filter[]> {
    return Promise.resolve([
      {
        type: "multiselect",
        key: "category",
        label: "Category",
        defaultAll: true,
        options: [
          { value: "doujinshi", label: "Doujinshi" },
          { value: "manga", label: "Manga" },
          { value: "artist-cg", label: "Artist CG" },
          { value: "game-cg", label: "Game CG" },
          { value: "western", label: "Western" },
          { value: "non-h", label: "Non-H" },
          { value: "image-set", label: "Image Set" },
          { value: "cosplay", label: "Cosplay" },
          { value: "asian-porn", label: "Asian Porn" },
          { value: "misc", label: "Misc" },
        ],
      },
      {
        type: "multiselect",
        key: "language",
        label: "Language",
        options: [
          { value: "english", label: "English" },
          { value: "japanese", label: "Japanese" },
          { value: "chinese", label: "Chinese" },
          { value: "korean", label: "Korean" },
          { value: "spanish", label: "Spanish" },
          { value: "french", label: "French" },
          { value: "german", label: "German" },
        ],
      },
      {
        // E-hentai's gallery search can only order by posted date, so "Top Rated" can't be a sort.
        // Its advanced search does expose a minimum-rating floor (f_srdd), which is the closest
        // working equivalent — surface that as a filter instead.
        type: "select",
        key: "minRating",
        label: "Minimum Rating",
        options: [
          { value: "0", label: "Any" },
          { value: "2", label: "2+ Stars" },
          { value: "3", label: "3+ Stars" },
          { value: "4", label: "4+ Stars" },
          { value: "5", label: "5 Stars" },
        ],
      },
    ]);
  }

  // ── Favorites ───────────────────────────────────────────────────────────────
  // Backed by the e-hentai account's own favorites, so these require the user's session cookies:
  // requireAuth() throws a clear error if they're unset — plain e-hentai browsing stays anonymous. All
  // categories are merged into one bucket (favcat=all); new favorites land in the user's chosen default
  // slot. URLs derive from base(), so ExHentai works automatically.

  async getFavorites(req: PagedRequest = {}): Promise<PagedResults<SeriesEntry>> {
    this.requireAuth();
    const url = this.seekUrl(req.cursor) ?? `${this.base()}/favorites.php?favcat=all`;

    const html = await this.getHtml(url);
    if (isLoggedOut(html)) {
      throw new Error(loginRequiredMessage("cookies", "Your e-hentai session has ended. Sign in again."));
    }

    return this.listingFromHtml(html);
  }

  async addFavorite(seriesId: string): Promise<void> {
    await this.modifyFavorite(seriesId, this.setting("favcat") ?? "0");
  }

  async removeFavorite(seriesId: string): Promise<void> {
    await this.modifyFavorite(seriesId, "favdel");
  }

  async isFavorite(seriesId: string): Promise<boolean> {
    this.requireAuth();
    const [gid, token] = parseId(seriesId);
    // The gallery page says, and opening the gallery fetches it for the page list anyway — so on an
    // open this costs nothing. The favorites popup is only asked when the page doesn't say.
    const fromPage = favoritedFromGalleryPage(await this.galleryPage(gid, token));
    if (fromPage !== undefined) return fromPage;
    return isFavoritedFromPopup(await this.getHtml(this.favPopupUrl(gid, token)));
  }

  /** POST a favcat change to the addfav popup. `favcat` is "0".."9" to set a slot, "favdel" to remove. */
  private async modifyFavorite(seriesId: string, favcat: string): Promise<void> {
    this.requireAuth();
    const [gid, token] = parseId(seriesId);
    // The gallery page held for this open now shows the old state.
    this.galleryPages.delete(gid);
    const res = await this.send({
      url: this.favPopupUrl(gid, token),
      method: "POST",
      headers: {
        ...this.headers(true),
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${this.base()}/g/${gid}/${token}/`,
      },
      body: new URLSearchParams({ favcat, favnote: "", apply: "Apply Changes", update: "1" }).toString(),
    });
    if (res.status >= 400) throw new Error(`favorite update failed: HTTP ${res.status}`);
  }

  private favPopupUrl(gid: number, token: string): string {
    return `${this.base()}/gallerypopups.php?gid=${gid}&t=${token}&act=addfav`;
  }

  // ── Series detail ─────────────────────────────────────────────────────────

  async getSeriesDetails(seriesId: string): Promise<SeriesInfo> {
    const [gid, token] = parseId(seriesId);
    const resp = await this.postJson<GDataResponse>(EH_API, {
      method: "gdata",
      gidlist: [[gid, token]],
      namespace: 1,
    });
    const meta = resp.gmetadata?.[0];
    if (meta?.error && UNKNOWN_GALLERY.test(meta.error)) throw new Error(seriesGoneMessage());
    if (meta?.error) throw new Error(`E-Hentai API error: ${meta.error}`);

    const info: SeriesInfo = {
      id: seriesId,
      title: meta?.title ?? seriesId,
      status: "completed",
      shareUrl: `${this.base()}/g/${gid}/${token}/`,
    };

    // gdata's `thumb` is used as given. For a gallery with the older hashed thumbnail path
    // (`<hash>-<size>-<w>-<h>-jpg_250.jpg`) the `_250` is the largest the CDN serves — the
    // suffix-less URL is a 404, so stripping it for a "full-size" cover left the cover blank.
    if (meta?.thumb) info.thumbnailUrl = normalizeThumbUrl(meta.thumb);
    // The gallery category (Doujinshi / Manga / …) is its type, shown as the Type cell rather than a
    // lone genre chip (it's also painted as a card badge in list/search views).
    if (meta?.category) info.type = meta.category;
    Object.assign(info, hintsForCategory(meta?.category));
    const japanese = meta?.title_jpn?.trim();
    if (japanese && japanese !== info.title) info.altTitles = [japanese];

    if (meta?.tags?.length) {
      const byNs = groupTagsByNs(meta.tags);
      const tagGroups: TagGroup[] = [];

      // Author: prefer artist namespace, fall back to group
      const credits = byNs.get("artist") ?? byNs.get("group");
      if (credits?.length) {
        info.author = credits.join(", ");
        // Per-credit chips; names (not ids) are what the author filter matches on this site.
        info.authors = credits.map((name) => ({ name }));
      }

      // Languages via the dedicated field
      const langs = byNs.get("language");
      if (langs?.length) info.languages = langs;

      // Build tag groups for all namespaces
      for (const [ns, tags] of byNs) {
        if (ns === "language") continue; // surfaced via info.languages already
        const label = NS_LABELS[ns] ?? (ns[0]!.toUpperCase() + ns.slice(1));
        const kind = TAG_KINDS[ns];
        const group: TagGroup = { label, tags, tagQueries: tags.map((v) => tagSearchToken(ns, v)) };
        if (kind) group.kind = kind;
        tagGroups.push(group);
      }

      if (tagGroups.length) info.tagGroups = tagGroups;
    }

    const pageCount = meta?.filecount ? parseInt(meta.filecount, 10) : NaN;
    if (pageCount > 0) info.pageCount = pageCount;

    // The API gives no vote count. Zero is a gallery nobody has rated: a vote is half a star at least.
    const stars = meta?.rating ? parseFloat(meta.rating) : NaN;
    if (stars > 0) info.rating = { score: Math.min(1, stars / 5) };

    const infoCells: InfoCell[] = [];
    const posted = isoDate(Number(meta?.posted));
    if (posted) infoCells.push({ label: "Posted", value: posted });
    if (meta?.filesize && meta.filesize > 0) infoCells.push({ label: "Size", value: formatBytes(meta.filesize) });
    if (infoCells.length) info.infoCells = infoCells;

    const newer = meta && (await this.newerVersionGroup(gid, meta));
    if (newer) info.relatedSeriesGroups = [newer];

    return info;
  }

  /**
   * The gallery's newest upload as a one-card rail, when a newer one superseded it. The card falls
   * back to this gallery's title (versions share one) if looking the newer upload up fails.
   */
  private async newerVersionGroup(gid: number, meta: GMetadata): Promise<RelatedSeriesGroup | undefined> {
    const { current_gid: newerGid, current_key: newerKey } = meta;
    if (!newerGid || !newerKey || String(newerGid) === String(gid)) return undefined;
    const id = `${newerGid}:${newerKey}`;
    const entry: SeriesEntry = { id, title: meta.title || id };
    try {
      const resp = await this.postJson<GDataResponse>(EH_API, {
        method: "gdata",
        gidlist: [[Number(newerGid), newerKey]],
        namespace: 1,
      });
      const newerMeta = resp.gmetadata?.[0];
      if (newerMeta && !newerMeta.error) {
        if (newerMeta.title) entry.title = newerMeta.title;
        if (newerMeta.thumb) entry.thumbnailUrl = normalizeThumbUrl(newerMeta.thumb);
        const badges = cardBadges(newerMeta);
        if (badges.length) entry.badges = badges;
      }
    } catch {
      // The gallery itself loaded; a missing cover on the rail isn't worth failing it over.
    }
    return { label: "Newer version", kind: "alternative", series: [entry] };
  }

  // ── Direct pages ──────────────────────────────────────────────────────────

  /**
   * The page list, from the gallery's front page — or, for an account with the multi-page viewer
   * turned on, from `/mpv/`.
   *
   * MPV path: all hashes known upfront → each page is its viewer page, `/s/{hash}/{gid}-{n}`.
   * Gallery-page path: the front page gives the total count and the first viewer page's hashes and
   *   thumbnails. Each page is the multi-page viewer at it, `/mpv/{gid}/{token}/#page{n}`; its hash
   *   is looked up when the image is fetched, using a per-viewer-page cache (see `pageImageUrl`).
   *
   * The front page is fetched either way (it's shared with `isFavorite` on the same open), and says
   * whether MPV is on, so `/mpv/` is only asked when it can answer — it used to be tried first on
   * every open, a request (and a pacing gap) wasted for every account without it.
   */
  override async getSeriesPages(seriesId: string): Promise<Page[]> {
    const [gid, token] = parseId(seriesId);

    const firstHtml = await this.galleryPage(gid, token);

    if (offersMpv(firstHtml)) {
      console.log(`[e-hentai] getSeriesPages ${seriesId}: MPV offered, fetching it`);
      const mpvHtml = await this.galleryHtml(gid, `/mpv/${gid}/${token}/`);
      if (!mpvHtml.includes("eeenope")) {
        // dotAll flag handles imagelist JSON that may span multiple lines
        const match = mpvHtml.match(/var imagelist\s*=\s*(\[[\s\S]+?\]);/);
        if (match) {
          const imagelist = JSON.parse(match[1]!) as Array<{ k: string; t?: string }>;
          if (imagelist.length > 0) {
            console.log(`[e-hentai] getSeriesPages ${seriesId}: MPV OK, ${imagelist.length} pages`);
            return imagelist.map((entry, i) => {
              const page: Page = {
                index: i,
                imageUrl: viewerUrl(entry.k, gid, i + 1),
              };
              if (typeof entry.t === "string" && entry.t.startsWith("http")) {
                page.thumbnail = { kind: "image", url: normalizeThumbUrl(entry.t) };
              }
              return page;
            });
          }
        }
      }
      console.log(`[e-hentai] getSeriesPages ${seriesId}: MPV gave no page list, using the gallery page`);
    }

    // Hashes for later pages are resolved lazily in pageImageUrl as the reader scrolls.
    const filecount = extractFilecount(firstHtml);
    if (filecount === 0) {
      console.error(`[e-hentai] getSeriesPages ${seriesId}: could not extract page count from gallery HTML`);
      throw new Error("Gallery not found or expunged.");
    }

    // Pre-populate cache for the first viewer page and extract sprite thumbnails for pages 1–N.
    const firstEntries = extractPageHashes(firstHtml);
    const firstThumbs = extractViewerThumbnails(firstHtml);
    this.hashCache.set(`${gid}:0`, new Map(firstEntries.map((e) => [e.pageNum, e.hash])));
    this.thumbCache.set(`${gid}:0`, firstThumbs);
    console.log(`[e-hentai] getSeriesPages ${seriesId}: ${filecount} pages (${firstEntries.length} hashes, ${firstThumbs.size} thumbs for first viewer page)`);

    return Array.from({ length: filecount }, (_, i) => {
      const thumb = firstThumbs.get(i + 1);
      const page: Page = {
        index: i,
        imageUrl: `${EH_BASE}/mpv/${gid}/${token}/#page${i + 1}`,
      };
      if (thumb) page.thumbnail = spriteThumb(thumb);
      return page;
    });
  }

  /** Fetch and cache the hash map for a single viewer page (deduplicates concurrent calls).
   *  Also populates thumbCache as a side-effect so getPageThumbnail avoids a second fetch. */
  private getViewerPageHashes(gid: number, token: string, viewerPage: number): Promise<Map<number, string>> {
    const key = `${gid}:${viewerPage}`;
    const cached = this.hashCache.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = this.hashCachePending.get(key);
    if (pending) return pending;
    // The first viewer page is the gallery's front page, likely already fetched for this open.
    const html = viewerPage === 0
      ? this.galleryPage(gid, token)
      : this.galleryHtml(gid, `/g/${gid}/${token}/?p=${viewerPage}`);
    const promise = html.then(
      (page) => {
        const map = new Map(extractPageHashes(page).map((e) => [e.pageNum, e.hash]));
        this.hashCache.set(key, map);
        this.thumbCache.set(key, extractViewerThumbnails(page));
        this.hashCachePending.delete(key);
        return map;
      },
      (err: unknown) => {
        // Not kept: a refusal (a hold, a quota) passes, and the next ask should try again.
        this.hashCachePending.delete(key);
        throw err;
      },
    );
    this.hashCachePending.set(key, promise);
    return promise;
  }

  /** Return the thumbnail descriptor for a single page by 0-based index. */
  async getPageThumbnail(seriesId: string, pageIndex: number): Promise<PageThumbnail> {
    const [gid, token] = parseId(seriesId);
    const viewerPage = Math.floor(pageIndex / VIEWER_PAGE_SIZE);
    const key = `${gid}:${viewerPage}`;
    let thumbs = this.thumbCache.get(key);
    if (!thumbs) {
      await this.getViewerPageHashes(gid, token, viewerPage);
      thumbs = this.thumbCache.get(key) ?? new Map();
    }
    const thumb = thumbs.get(pageIndex + 1); // pageNum is 1-based
    if (!thumb) throw new Error(`No thumbnail data for page ${pageIndex + 1}`);
    return spriteThumb(thumb);
  }

  /** A page URL emitted by `getSeriesPages` → its image's URL, opened from the viewer page now. */
  /**
   * A gallery link (`/g/{gid}/{token}/`, or the multi-page viewer's `/mpv/…`) carries the series id
   * whole; a page link (`/s/{hash}/{gid}-{n}`) has no token, which the API's `gtoken` looks up.
   */
  async resolveUrl(url: string): Promise<LinkTarget | null> {
    const gallery = parseGalleryLink(url);
    if (gallery) return { seriesId: gallery };
    const page = /^https?:\/\/(?:e-hentai|exhentai)\.org\/s\/([0-9a-f]{10,})\/(\d+)-(\d+)(?:[/?#]|$)/i.exec(url);
    if (!page) return null;
    const [, hash, gid, n] = page;
    const res = await this.postJson<{ tokenlist?: { gid?: number; token?: string; error?: string }[] }>(EH_API, {
      method: "gtoken",
      pagelist: [[Number(gid), hash!.slice(0, 10).toLowerCase(), Number(n)]],
    });
    const token = res.tokenlist?.[0]?.token;
    return token ? { seriesId: `${gid}:${token}` } : null;
  }

  async interceptImageRequest(url: string): Promise<ImageRequest> {
    const page = parsePageUrl(url);
    if (!page) throw new Error(`Not a page URL: ${url}`);
    return { url: await this.pageImageUrl(page.gid, page.token, page.hash, page.pageNum) };
  }

  /** Pages emitted by versions before `images` (`/page-image/{hash|_}/{gid}-{n}`). */
  async resolvePage(seriesId: string, hash: string, gidRef: string): Promise<string> {
    const [gid, token] = parseId(seriesId);
    const pageNum = parseInt(gidRef.split("-")[1]!, 10);
    return this.pageImageUrl(gid, token, hash === "_" ? undefined : hash, pageNum);
  }

  /**
   * Open a page's viewer page for its image URL, looking its hash up first when it isn't known.
   *
   * A viewer page names the same H@H server every time it's opened, so a retry that just reopened it
   * went straight back to the server whose image had failed — each retry spending a slot of the
   * `/s/` budget the pages behind it were waiting on. A retry (see `RETRY_WINDOW_MS`) opens it with
   * the page's `nl` key instead, the site's own "Reload broken image", which assigns another server.
   */
  private async pageImageUrl(
    gid: number,
    token: string | undefined,
    hash: string | undefined,
    pageNum: number,
  ): Promise<string> {
    const gidRef = `${gid}-${pageNum}`;
    if (hash === undefined) {
      if (token === undefined) throw new Error(`No hash or token for page ${gidRef}`);
      const viewerPage = Math.floor((pageNum - 1) / VIEWER_PAGE_SIZE);
      console.log(`[e-hentai] page ${gidRef}: fetching hash from viewer page ${viewerPage}`);
      const map = await this.getViewerPageHashes(gid, token, viewerPage);
      hash = map.get(pageNum);
      if (!hash) {
        console.error(`[e-hentai] page ${gidRef}: hash not found in viewer page ${viewerPage} (${map.size} entries)`);
        throw new Error(`Hash not found for page ${pageNum}`);
      }
    }

    const pagePath = `/s/${hash}/${gidRef}`;
    const now = Date.now();
    for (const [ref, entry] of this.served) {
      if (now - entry.at >= RETRY_WINDOW_MS) this.served.delete(ref);
    }
    const prevNl = this.served.get(gidRef)?.nl;
    if (prevNl) console.log(`[e-hentai] page ${gidRef}: asked again, so its image failed; asking for another server`);
    const pageHtml = await this.galleryHtml(gid, prevNl ? withNl(pagePath, prevNl) : pagePath);
    const imageUrl = extractImageUrl(pageHtml);
    const refusal = sourceRefusal(pageHtml, imageUrl);
    if (refusal) throw refusal;
    const nl = extractNl(pageHtml);
    if (imageUrl) {
      this.served.set(gidRef, { at: now, nl });
      return imageUrl;
    }
    // Image URL missing — CDN assignment may have expired; retry with nl token if present
    if (nl) {
      console.log(`[e-hentai] page ${gidRef}: image URL missing, retrying with nl token`);
      const retryHtml = await this.galleryHtml(gid, withNl(pagePath, nl));
      const retryUrl = extractImageUrl(retryHtml);
      const retryRefusal = sourceRefusal(retryHtml, retryUrl);
      if (retryRefusal) throw retryRefusal;
      if (retryUrl) {
        this.served.set(gidRef, { at: now, nl: extractNl(retryHtml) });
        return retryUrl;
      }
    }
    console.error(`[e-hentai] page ${gidRef}: could not extract image URL`);
    throw new Error(`Could not extract image URL for page ${gidRef}`);
  }
}

/** A viewer page's "Reload broken image" key: opened with it, the page names another H@H server. */
function extractNl(html: string): string | undefined {
  return html.match(/return nl\('([^']+)'\)/)?.[1];
}

function withNl(pagePath: string, nl: string): string {
  return `${pagePath}?nl=${encodeURIComponent(nl)}`;
}

/** A page's viewer page. */
function viewerUrl(hash: string, gid: number, pageNum: number): string {
  return `${EH_BASE}/s/${hash}/${gid}-${pageNum}`;
}

/**
 * A page URL `getSeriesPages` emits — a viewer page, or the multi-page viewer at a page — or
 * undefined for anything else. Exported for tests.
 */
/** The series id (`gid:token`) a gallery or multi-page-viewer link names, or undefined for any other URL. */
export function parseGalleryLink(url: string): string | undefined {
  const m = /^https?:\/\/(?:e-hentai|exhentai)\.org\/(?:g|mpv)\/(\d+)\/([0-9a-f]{10})(?:[/?#]|$)/i.exec(url);
  return m ? `${m[1]}:${m[2]!.toLowerCase()}` : undefined;
}

export function parsePageUrl(
  url: string,
): { gid: number; token?: string; hash?: string; pageNum: number } | undefined {
  const viewer = /^https:\/\/e-hentai\.org\/s\/([0-9a-f]+)\/(\d+)-(\d+)$/.exec(url);
  if (viewer) return { hash: viewer[1]!, gid: Number(viewer[2]), pageNum: Number(viewer[3]) };
  const mpv = /^https:\/\/e-hentai\.org\/mpv\/(\d+)\/([0-9a-f]+)\/#page(\d+)$/.exec(url);
  if (mpv) return { gid: Number(mpv[1]), token: mpv[2]!, pageNum: Number(mpv[3]) };
  return undefined;
}

/** A fetched page's HTML, or the error it amounts to: an HTTP failure, or the site refusing us. */
function htmlBody(url: string, status: number, body: string): string {
  if (status >= 400) throw new Error(`HTTP ${status} fetching ${url}`);
  const refusal = sourceRefusal(body);
  if (refusal) throw refusal;
  return body;
}

/** Epoch seconds → "YYYY-MM-DD" in UTC, or nothing for a value that isn't a date. */
function isoDate(epochSeconds: number): string | undefined {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return undefined;
  const date = new Date(epochSeconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

/** 51210504 → "48.8 MB". */
function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "2875621:5e748ef5c5" → [2875621, "5e748ef5c5"] */
function parseId(seriesId: string): [number, string] {
  const colon = seriesId.indexOf(":");
  return [parseInt(seriesId.slice(0, colon), 10), seriesId.slice(colon + 1)];
}

export default defineBridge((host) => new EHentaiBridge(host));
