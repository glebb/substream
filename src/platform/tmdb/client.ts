const DEFAULT_BASE_URL = "https://api.themoviedb.org/3";
const IMAGE_BASE_URL = "https://image.tmdb.org/t/p/w500";

export type TmdbMediaType = "movie" | "tv";
export type TmdbCredentials = { readAccessToken?: string; apiKey?: string };
export type TmdbMetadata = {
  id: number;
  mediaType: TmdbMediaType;
  title: string;
  originalTitle?: string;
  detailsVersion?: 1;
  tagline?: string;
  cast?: Array<{ name: string; character: string }>;
  directors?: string[];
  writers?: string[];
  creators?: string[];
  spokenLanguages?: string[];
  countries?: string[];
  studios?: string[];
  networks?: string[];
  status?: string;
  seasonCount?: number | null;
  episodeCount?: number | null;
  overview: string;
  year: number | null;
  genres: string[];
  runtime: number | null;
  rating: number | null;
  posterUrl: string | null;
  backdropUrl: string | null;
  language: string;
};
export type TmdbCandidate = { id: number; mediaType: TmdbMediaType; title: string; originalTitle: string; year: number | null; posterUrl: string | null; score: number; votes: number };
export type HttpResponse = { ok: boolean; status: number; json(): Promise<unknown> };
export type HttpRequest = (url: string, init: RequestInit) => Promise<HttpResponse>;

export class TmdbRequestError extends Error {
  constructor(readonly status?: number) { super(status ? "TMDb request failed (" + status + ")" : "TMDb request failed"); }
}

type Raw = Record<string, unknown>;
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const year = (value: unknown): number | null => { const match = text(value).match(/^(\d{4})/); return match ? Number(match[1]) : null; };
const image = (path: unknown): string | null => text(path) ? IMAGE_BASE_URL + text(path) : null;
const titleOf = (item: Raw): string => text(item.title) || text(item.name) || text(item.original_title) || text(item.original_name);
const originalTitleOf = (item: Raw): string => text(item.original_title) || text(item.original_name) || titleOf(item);

const records = (value: unknown): Raw[] => Array.isArray(value)
  ? value.filter((entry): entry is Raw => !!entry && typeof entry === "object" && !Array.isArray(entry)) : [];
const names = (value: unknown): string[] => [...new Set(records(value).map((entry) => text(entry.name)).filter(Boolean))];
const positiveCount = (value: unknown): number | null => { const count = number(value); return count !== null && Number.isInteger(count) && count > 0 ? count : null; };

export function normalizeTmdbTitle(value: string): string {
  return value.toLocaleLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/['’`´]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
const normalize = normalizeTmdbTitle;
/** Spacing-insensitive form, so `magician s`, `magicians` and `Magician's` compare equal. */
const compact = (value: string): string => normalize(value).replace(/ /g, "");
function candidateFrom(item: Raw, mediaType: TmdbMediaType, query: string): TmdbCandidate | null {
  const id = number(item.id); const title = titleOf(item); if (!id || !title) return null;
  const normalizedQuery = normalize(query); const normalizedTitle = normalize(title);
  const compactQuery = compact(query);
  // Exact display-title and original-title matches are both confident; the
  // display title ranks slightly higher. Partial matches never auto-attach.
  const score = !normalizedQuery ? 0 : compact(title) === compactQuery ? 1 : compact(originalTitleOf(item)) === compactQuery ? 0.95 : normalizedTitle.startsWith(normalizedQuery) ? 0.8 : normalizedTitle.includes(normalizedQuery) ? 0.6 : 0;
  return { id, mediaType, title, originalTitle: originalTitleOf(item), year: year(item.release_date ?? item.first_air_date), posterUrl: image(item.poster_path), score, votes: number(item.vote_count) ?? 0 };
}

/** Exact display or original title match. */
const EXACT_SCORE = 0.95;
/** Provider years are often the local release year rather than TMDb's primary release year. */
const YEAR_TOLERANCE = 1;
/** Without a year, a same-title candidate must clearly be the well-known one. */
const DOMINANT_VOTE_RATIO = 3;
const DOMINANT_MIN_VOTES = 20;
export type TmdbResolution = { kind: "match"; candidate: TmdbCandidate } | { kind: "ambiguous"; candidates: TmdbCandidate[] } | { kind: "none" };

const byVotes = (a: TmdbCandidate, b: TmdbCandidate) => b.votes - a.votes || a.id - b.id;

/**
 * Picks a candidate when the evidence is strong enough to show its artwork:
 * 1. one exact title match (exact year preferred over a ±1 year match);
 * 2. several exact matches with a year hint: the most-voted one (a vote tie stays ambiguous);
 * 3. several exact matches without a year: the most-voted one if it clearly dominates;
 * 4. no exact match, but TMDb returned a single result for a multi-word query
 *    (TMDb also searches translated/alternative titles, e.g. a Swedish title for an English film).
 */
export function chooseTmdbCandidate(query: string, candidates: TmdbCandidate[], yearHint?: number | null): TmdbResolution {
  const pool = candidates.filter((item) => !yearHint || item.year === null || Math.abs(item.year - yearHint) <= YEAR_TOLERANCE);
  if (!pool.length) return { kind: "none" };
  const sorted = [...pool].sort((a, b) => b.score - a.score || byVotes(a, b));
  const exact = sorted.filter((item) => item.score >= EXACT_SCORE);
  if (exact.length) {
    const sameYear = yearHint ? exact.filter((item) => item.year === yearHint) : [];
    const preferred = (sameYear.length ? sameYear : exact).sort(byVotes);
    const best = preferred[0]!; const second = preferred[1];
    if (!second || (yearHint && best.votes > second.votes)) return { kind: "match", candidate: best };
    if (best.votes >= DOMINANT_MIN_VOTES && best.votes >= second.votes * DOMINANT_VOTE_RATIO) return { kind: "match", candidate: best };
  } else if (sorted.length === 1 && normalize(query).split(" ").length >= 2) {
    return { kind: "match", candidate: sorted[0]! };
  }
  return { kind: "ambiguous", candidates: sorted.slice(0, 8) };
}

export class TmdbClient {
  private readonly request: HttpRequest;
  constructor(private readonly credentials: TmdbCredentials, request?: HttpRequest, private readonly baseUrl = DEFAULT_BASE_URL) {
    this.request = request ?? ((url, init) => fetch(url, init));
  }
  private async get(path: string, params: Record<string, string | undefined>): Promise<Raw> {
    const query = new URLSearchParams(); for (const key of Object.keys(params).sort()) if (params[key]) query.set(key, params[key]!);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.credentials.readAccessToken?.trim()) headers.Authorization = "Bearer " + this.credentials.readAccessToken.trim();
    else if (this.credentials.apiKey?.trim()) query.set("api_key", this.credentials.apiKey.trim());
    else throw new TmdbRequestError();
    const response = await this.request(this.baseUrl + path + "?" + query, { headers, method: "GET" });
    if (!response.ok) throw new TmdbRequestError(response.status);
    const payload = await response.json(); if (!payload || typeof payload !== "object") throw new TmdbRequestError();
    return payload as Raw;
  }
  private async searchLanguage(query: string, mediaType: TmdbMediaType, language: string, yearHint?: number | null): Promise<TmdbCandidate[]> {
    const payload = await this.get("/search/" + mediaType, { language, query: query.trim(), year: mediaType === "movie" && yearHint ? String(yearHint) : undefined, include_adult: "false" });
    const items = Array.isArray(payload.results) ? payload.results : [];
    return items.map((item) => item && typeof item === "object" ? candidateFrom(item as Raw, mediaType, query) : null).filter((x): x is TmdbCandidate => x !== null);
  }
  async search(query: string, mediaType: TmdbMediaType, yearHint?: number | null): Promise<TmdbCandidate[]> {
    const finnish = await this.searchLanguage(query, mediaType, "fi-FI", yearHint);
    // TMDb may return an unrelated localized title (especially for short/common
    // queries). Ask English only when Finnish produced no confident title match.
    const compactQuery = compact(query);
    const hasExact = finnish.some((candidate) => compact(candidate.title) === compactQuery);
    const english = hasExact ? [] : await this.searchLanguage(query, mediaType, "en-US", yearHint);
    const combined = [...finnish, ...english];
    const bestById = new Map<string, TmdbCandidate>();
    for (const candidate of combined) {
      const key = candidate.mediaType + ":" + candidate.id;
      const previous = bestById.get(key);
      // Finnish is first, so equal-score ties intentionally retain it.
      if (!previous || candidate.score > previous.score) bestById.set(key, candidate);
    }
    return [...bestById.values()].sort((a, b) => b.score - a.score || a.id - b.id);
  }
  async getMetadata(id: number, mediaType: TmdbMediaType): Promise<TmdbMetadata> {
    const append = mediaType === "tv" ? "aggregate_credits" : "credits";
    const localized = await this.get("/" + mediaType + "/" + encodeURIComponent(String(id)), { language: "fi-FI", append_to_response: append });
    const localizedTitle = titleOf(localized); const localizedOverview = text(localized.overview);
    const fallback = !localizedTitle || !localizedOverview ? await this.get("/" + mediaType + "/" + encodeURIComponent(String(id)), { language: "en-US", append_to_response: append }) : null;
    const item = fallback ? { ...fallback, ...localized, overview: localizedOverview || text(fallback.overview), title: localizedTitle || titleOf(fallback), name: localizedTitle || titleOf(fallback) } : localized;
    const rawGenres = Array.isArray(item.genres) ? item.genres : [];
    const creditsValue = item[append];
    const credits = creditsValue && typeof creditsValue === "object" ? creditsValue as Raw : {};
    const cast = records(credits.cast).sort((a, b) => (number(a.order) ?? 9999) - (number(b.order) ?? 9999))
      .filter((actor, index, actors) => text(actor.name) && actors.findIndex((other) => text(other.name) === text(actor.name)) === index)
      .slice(0, 6).map((actor) => ({ name: text(actor.name), character: text(actor.character) || text(records(actor.roles)[0]?.character) }));
    const crew = records(credits.crew);
    return { detailsVersion: 1, tagline: text(item.tagline) || text(fallback?.tagline), cast,
      directors: names(crew.filter((person) => text(person.job) === "Director")),
      writers: names(crew.filter((person) => ["Screenplay", "Writer", "Story"].includes(text(person.job)))),
      creators: mediaType === "tv" ? names(item.created_by) : [],
      spokenLanguages: [...new Set(records(item.spoken_languages).map((entry) => text(entry.english_name) || text(entry.name)).filter(Boolean))],
      countries: names(item.production_countries), studios: names(item.production_companies), networks: names(item.networks),
      status: text(item.status), seasonCount: mediaType === "tv" ? positiveCount(item.number_of_seasons) : null,
      episodeCount: mediaType === "tv" ? positiveCount(item.number_of_episodes) : null,
      id, mediaType, title: titleOf(item), originalTitle: originalTitleOf(item), overview: text(item.overview), year: year(item.release_date ?? item.first_air_date), genres: rawGenres.flatMap((genre) => genre && typeof genre === "object" && text((genre as Raw).name) ? [text((genre as Raw).name)] : []), runtime: number(item.runtime) ?? (Array.isArray(item.episode_run_time) ? number(item.episode_run_time[0]) : null), rating: number(item.vote_average), posterUrl: image(item.poster_path), backdropUrl: image(item.backdrop_path), language: localizedOverview || localizedTitle ? "fi-FI" : "en-US" };
  }
  async resolve(query: string, mediaType: TmdbMediaType, yearHint?: number | null): Promise<TmdbResolution> {
    const resolution = chooseTmdbCandidate(query, await this.search(query, mediaType, yearHint), yearHint);
    // TMDb's movie `year` filter can miss titles whose release dates fall in a
    // neighbouring year; retry once without it and rely on the ±1 year check.
    if (resolution.kind !== "none" || mediaType !== "movie" || !yearHint) return resolution;
    return chooseTmdbCandidate(query, await this.search(query, mediaType), yearHint);
  }
}
