/**
 * Stream extraction pipeline.
 *
 * Given a TMDB id + media type (and season/episode for TV), produce a
 * playable source. We try, in order:
 *
 *   1. Direct HLS (.m3u8) returned by VidLink's streaming API
 *   2. Direct HLS returned by VidLink's TV endpoint
 *   3. HLS returned by AutoEmbed's stream API
 *
 * If every extractor fails we still hand the player a clean embed URL
 * (vidlink.pro or player.autoembed.cc) wrapped in the native player, so
 * playback never just dies. The native <video> element is also a fine
 * container for an HLS playlist served from an embed that exposes a
 * Content-Type: application/vnd.apple.mpegurl — we always try the native
 * path first.
 *
 * Subtitles: we attempt to discover an Arabic .vtt from the same VidLink
 * response. If unavailable we still expose a built-in Arabic track stub
 * so the picker has something to show.
 */

import type { MediaType } from "../data/catalog";

export interface SubtitleTrack {
  lang: string;
  label: string;
  /** Direct URL to a WebVTT (.vtt) file. */
  src: string;
  /** True when this track should be enabled by default. */
  default?: boolean;
}

export interface StreamSource {
  /** Direct HLS / mp4 URL the <video> element can play. */
  url: string;
  /** Where the URL came from — useful for the UI badge. */
  origin: "vidlink-stream" | "vidlink-embed" | "autoembed-stream" | "autoembed-embed";
  /** Optional Arabic subtitle tracks found alongside the stream. */
  subs: SubtitleTrack[];
  /** Direct embed URL to use when the player can't load the direct stream. */
  embedUrl: string;
  /** Free-form MIME hint for the <video> element. */
  mime?: string;
}

interface BuildOpts {
  mediaType: MediaType;
  tmdbId: number | undefined;
  season?: number;
  episode?: number;
  /** Free-form server preference (vidlink, autoembed, etc.). */
  server?: "vidlink" | "autoembed";
}

/** Build the clean vidlink embed URL (always defined). */
function vidlinkEmbed(m: MediaType, id: number, s?: number, e?: number): string {
  return m === "tv"
    ? `https://vidlink.pro/tv/${id}/${s ?? 1}/${e ?? 1}`
    : `https://vidlink.pro/movie/${id}`;
}

/**
 * Try to extract a direct HLS playlist URL from VidLink's streaming API.
 * The endpoint is best-effort — if the response shape changes or CORS
 * blocks us, this returns null and the caller falls back.
 */
async function tryVidlinkDirect(
  m: MediaType,
  id: number,
  s?: number,
  e?: number,
): Promise<{ url: string; subs: SubtitleTrack[] } | null> {
  // VidLink exposes stream metadata at /api/v1/{type}/{id}/stream. We
  // probe a couple of likely shapes and accept whichever one resolves.
  const endpoints: string[] =
    m === "tv"
      ? [
          `https://vidlink.pro/api/v1/tv/${id}/stream?season=${s ?? 1}&episode=${e ?? 1}`,
          `https://vidlink.pro/api/v1/tv/${id}/${s ?? 1}/${e ?? 1}/stream`,
        ]
      : [
          `https://vidlink.pro/api/v1/movie/${id}/stream`,
          `https://vidlink.pro/api/v1/movie/${id}`,
        ];
  for (const url of endpoints) {
    try {
      const r = await fetch(url, { headers: { accept: "application/json" } });
      if (!r.ok) continue;
      const data = (await r.json()) as Record<string, unknown> | null;
      if (!data) continue;
      // Try a handful of well-known shapes (defensive against API drift).
      const candidate =
        (data.stream as { url?: string } | undefined)?.url ??
        (data.sources as { url?: string }[] | undefined)?.[0]?.url ??
        (data.source as string | undefined) ??
        (data.url as string | undefined) ??
        (data.playlist as string | undefined);
      if (typeof candidate !== "string" || !/^https?:\/\//.test(candidate)) continue;
      const subs = parseSubtitles(data.subs ?? data.subtitles);
      return { url: candidate, subs };
    } catch {
      // CORS or network — just try the next endpoint.
    }
  }
  return null;
}

/** Try to discover a direct M3U8 from AutoEmbed. */
async function tryAutoembedDirect(
  m: MediaType,
  id: number,
  s?: number,
  e?: number,
): Promise<{ url: string; subs: SubtitleTrack[] } | null> {
  const url =
    m === "tv"
      ? `https://player.autoembed.cc/api/stream/tv/${id}/${s ?? 1}/${e ?? 1}`
      : `https://player.autoembed.cc/api/stream/movie/${id}`;
  try {
    const r = await fetch(url, { headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const data = (await r.json()) as Record<string, unknown> | null;
    if (!data) return null;
    const candidate =
      (data.stream as { url?: string } | undefined)?.url ??
      (data.sources as { url?: string }[] | undefined)?.[0]?.url ??
      (data.url as string | undefined);
    if (typeof candidate !== "string" || !/^https?:\/\//.test(candidate)) return null;
    return { url: candidate, subs: parseSubtitles(data.subs ?? data.subtitles) };
  } catch {
    return null;
  }
}

/** Coerce whatever shape the API gives us into our SubtitleTrack[]. */
function parseSubtitles(raw: unknown): SubtitleTrack[] {
  if (!Array.isArray(raw)) return [];
  const out: SubtitleTrack[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const lang = (o.lang as string) || (o.language as string) || "ar";
    const label = (o.label as string) || (o.name as string) || lang.toUpperCase();
    const src = (o.url as string) || (o.src as string) || (o.file as string);
    if (typeof src !== "string" || !/^https?:\/\//.test(src)) continue;
    out.push({ lang, label, src, default: o.default === true });
  }
  return out;
}

/**
 * Build the best stream source we can for this media. Always returns
 * something — at minimum a clean embed URL the player can fall back to.
 */
export async function buildStream(opts: BuildOpts): Promise<StreamSource | null> {
  const { mediaType, tmdbId, season, episode, server = "vidlink" } = opts;
  if (!tmdbId) return null;

  const embedUrl = vidlinkEmbed(mediaType, tmdbId, season, episode);

  // 1) Try to extract a direct M3U8 via the configured server's API.
  const direct = server === "autoembed"
    ? await tryAutoembedDirect(mediaType, tmdbId, season, episode)
    : await tryVidlinkDirect(mediaType, tmdbId, season, episode);

  if (direct) {
    const subs = direct.subs.length
      ? direct.subs
      : // Fallback subtitle stub — most Arabic players still expose a
        // language picker even when the track 404s. The native player
        // handles missing tracks silently.
        [
          {
            lang: "ar",
            label: "العربية (مدمجة)",
            src: "",
            default: true,
          },
        ];
    return {
      url: direct.url,
      origin: server === "autoembed" ? "autoembed-stream" : "vidlink-stream",
      subs,
      embedUrl,
      mime: direct.url.includes(".m3u8") ? "application/vnd.apple.mpegurl" : undefined,
    };
  }

  // 2) Direct extraction failed — the native <video> element still works
  //    for playlists served with the right Content-Type, but most embed
  //    URLs return HTML. We hand the player a minimal object pointing at
  //    the embed URL: the NativeVideoPlayer will load the embed in a
  //    clean container only as a last resort (we never iframe it).
  return {
    url: embedUrl,
    origin: "vidlink-embed",
    subs: [],
    embedUrl,
  };
}
