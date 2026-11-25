export interface NormalizedTitle {
  title: string;
  searchTitle: string;
  year: number | null;
  season?: number;
  episode?: number;
}

const LANGUAGE_PREFIX = /^[A-Z]{2,3}\s*(?::|-)\s*/;
const FOUR_K_PREFIX = /^4K(?:\s*[-:]\s*|\s+)(?=\S)/i;
const TRAILING_YEAR = /\s*(?:[-–—]\s*|\()\b((?:19|20)\d{2})\)?\s*$/;
const PARENTHESIZED_YEAR = /\((?:19|20)\d{2}\)/g;
const EPISODE_MARKER = /(?:\s*[-–—]?\s*)(?:s(?:eason)?\s*(\d{1,2})\s*e(?:pisode)?\s*(\d{1,3})|(\d{1,2})\s*x\s*(\d{1,3}))/i;

export function normalizeTitle(value: string): NormalizedTitle {
  const withoutPrefix = value.trim().replace(LANGUAGE_PREFIX, "");
  const yearMatch = withoutPrefix.match(TRAILING_YEAR);
  const embeddedYear = withoutPrefix.match(PARENTHESIZED_YEAR)?.[0];
  const year = yearMatch?.[1] === undefined
    ? embeddedYear === undefined ? null : Number(embeddedYear.slice(1, -1))
    : Number(yearMatch[1]);
  const title = yearMatch ? withoutPrefix.slice(0, yearMatch.index).trim() : withoutPrefix;
  const episodeMatch = title.match(EPISODE_MARKER);
  const searchSource = (episodeMatch?.index === undefined ? title : title.slice(0, episodeMatch.index))
    .replace(PARENTHESIZED_YEAR, " ")
    // Some providers prepend quality and region tags such as `4K-NC:`.
    // Keep the display title intact, but exclude those tags from metadata and
    // subtitle search terms.
    .replace(FOUR_K_PREFIX, "")
    .replace(LANGUAGE_PREFIX, "")
    .trim();
  const searchTitle = searchSource
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

  const season = Number(episodeMatch?.[1] ?? episodeMatch?.[3]);
  const episode = Number(episodeMatch?.[2] ?? episodeMatch?.[4]);
  return {
    title: title || value.trim(),
    searchTitle,
    year,
    ...(Number.isInteger(season) && Number.isInteger(episode) ? { season, episode } : {}),
  };
}

const LANGUAGE_NAMES = "english|french|german|spanish|italian|portuguese|brazilian|arabic|turkish|dutch|flemish|polish|russian|ukrainian|hindi|tamil|telugu|swedish|finnish|danish|norwegian|icelandic|japanese|korean|chinese|mandarin|cantonese|greek|hebrew|persian|farsi|urdu|thai|vietnamese|indonesian|romanian|hungarian|czech|albanian|serbian|croatian|bosnian|bulgarian|latino|castellano|multi";
// Provider audio/edition labels that are not part of the TMDb title, e.g.
// `(FR)`, `(French Audio)`, `[Multi-Audio]`, `(Extended Cut)`.
const RELEASE_TAG = new RegExp("^(?:[A-Z]{2,3}|(?:" + LANGUAGE_NAMES + ")(?:[\\s-]+(?:audio|dub(?:bed)?|subs?|subbed|subtitles?|version|lang(?:uage)?))?|dub(?:bed)?|subs?|subbed|vostfr|vf|vo|extended(?:\\s+(?:cut|edition))?|uncut|unrated|director'?s\\s+cut|theatrical(?:\\s+cut)?|remastered|imax|4k|uhd|hdr|hd|1080p|720p)$", "i");
const TRAILING_BRACKET = /\s*[([]\s*([^()[\]]*?)\s*[)\]]\s*$/;
const YEAR_TOKEN = /^(?:19\d{2}|20[0-3]\d)$/;
const APOSTROPHES = /['’`´]/g;

export interface MetadataQuery { query: string; year: number | null }

/**
 * Builds the title used for TMDb lookups. Unlike `normalizeTitle().searchTitle`
 * (which also feeds catalogue search), it drops provider audio/edition tags,
 * apostrophes and dotted release-name separators so the query resembles the
 * canonical title.
 */
export function metadataQuery(value: string): MetadataQuery {
  let source = value.trim();
  let dottedYear: number | null = null;
  const dots = (source.match(/\./g) ?? []).length;
  const spaces = (source.match(/\s/g) ?? []).length;
  if (dots >= 2 && dots > spaces) {
    // Release-style names such as `Le.Pont.2024` or `Some.Movie.2019.1080p`.
    const words = source.replace(/\.(?=\S)/g, " ").split(/\s+/);
    for (let index = words.length - 1; index > 0; index -= 1) {
      if (YEAR_TOKEN.test(words[index]!)) { dottedYear = Number(words[index]); source = words.slice(0, index).join(" "); break; }
    }
    if (dottedYear === null) source = words.join(" ");
  }
  // Peel a trailing `- 2021` / `(2021)` first so tags before it are reachable.
  const leading = normalizeTitle(source);
  source = leading.title;
  for (let match = source.match(TRAILING_BRACKET); match?.index !== undefined && match.index > 0; match = source.match(TRAILING_BRACKET)) {
    const tag = match[1] ?? "";
    if (!RELEASE_TAG.test(tag)) break;
    source = source.slice(0, match.index);
  }
  const normalized = normalizeTitle(source.replace(APOSTROPHES, ""));
  return { query: normalized.searchTitle, year: leading.year ?? normalized.year ?? dottedYear };
}

export function searchTerms(value: string): string[] {
  return [...new Set(value.split(" ").filter((term) => term.length >= 2))];
}

export function stableId(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `vod_${(hash >>> 0).toString(36)}`;
}
