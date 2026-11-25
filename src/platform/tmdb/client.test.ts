import { describe, expect, it } from "vitest";
import { chooseTmdbCandidate, TmdbClient, type TmdbCandidate } from "./client.ts";

const response = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body });
describe("TmdbClient", () => {
  it("uses bearer token and resolves an exact Finnish-first match", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new TmdbClient({ readAccessToken: "secret-token", apiKey: "fallback" }, async (url, init) => { calls.push({ url, init }); return response({ results: [{ id: 7, title: "Testielokuva", original_title: "Test Movie", release_date: "2024-01-01", poster_path: "/poster.jpg" }] }); });
    const result = await client.resolve("Testielokuva", "movie", 2024);
    expect(result.kind).toBe("match"); const call = calls[0]; expect(call?.init.headers).toEqual({ Accept: "application/json", Authorization: "Bearer secret-token" }); expect(call?.url).toContain("language=fi-FI");
  });
  it("returns ambiguity instead of guessing between equally plausible candidates", async () => {
    const client = new TmdbClient({ apiKey: "key" }, async () => response({ results: [{ id: 1, name: "The Office", first_air_date: "2005-01-01" }, { id: 2, name: "The Office", first_air_date: "1990-01-01" }] }));
    const result = await client.resolve("The Office", "tv"); expect(result.kind).toBe("ambiguous");
  });
  it("falls back from an unrelated localized result to an exact English result", async () => {
    const languages: string[] = [];
    const client = new TmdbClient({ apiKey: "key" }, async (url) => {
      const language = new URL(url).searchParams.get("language")!; languages.push(language);
      return response({ results: language === "fi-FI"
        ? [{ id: 99, title: "데시벨", original_title: "Decibel", release_date: "2022-01-01" }]
        : [{ id: 99, title: "Decibel", original_title: "Decibel", release_date: "2022-01-01" }] });
    });
    const result = await client.resolve("Decibel", "movie", 2022);
    expect(result.kind).toBe("match"); if (result.kind === "match") expect(result.candidate.id).toBe(99);
    expect(languages).toEqual(["fi-FI", "en-US"]);
  });
  it("falls back to English when localized details are incomplete", async () => {
    let count = 0; const client = new TmdbClient({ apiKey: "key" }, async (url) => { count++; return response(url.includes("en-US") ? { id: 3, title: "Movie", overview: "English synopsis", genres: [{ name: "Drama" }], runtime: 90, vote_average: 8 } : { id: 3, title: "Elokuva", overview: "" }); });
    const metadata = await client.getMetadata(3, "movie"); expect(count).toBe(2); expect(metadata.overview).toBe("English synopsis"); expect(metadata.genres).toEqual(["Drama"]);
  });
  it("includes bounded, ordered movie cast and production details in the detail request", async () => {
    const client = new TmdbClient({ apiKey: "synthetic" }, async (url) => {
      expect(new URL(url).searchParams.get("append_to_response")).toBe("credits");
      return response({ title: "Example", overview: "A story", tagline: "An adventure", spoken_languages: [{ english_name: "Finnish" }],
        production_countries: [{ name: "Finland" }], production_companies: [{ name: "Example Studio" }],
        credits: { cast: [null, { name: "" }, ...Array.from({ length: 8 }, (_, i) => ({ name: `Actor ${i}`, character: `Role ${i}`, order: 7 - i }))],
          crew: [{ name: "Director A", job: "Director" }, { name: "Writer A", job: "Screenplay" }, { name: "Writer A", job: "Story" }, { name: "Editor A", job: "Editor" }] } });
    });
    const metadata = await client.getMetadata(7, "movie");
    expect(metadata.cast).toHaveLength(6);
    expect(metadata.cast?.[0]).toEqual({ name: "Actor 7", character: "Role 7" });
    expect(metadata).toMatchObject({ detailsVersion: 1, directors: ["Director A"], writers: ["Writer A"], spokenLanguages: ["Finnish"], countries: ["Finland"], studios: ["Example Studio"], tagline: "An adventure" });
  });
  it("uses all-season series credits and handles missing or malformed optional fields", async () => {
    const client = new TmdbClient({ apiKey: "synthetic" }, async (url) => {
      expect(new URL(url).searchParams.get("append_to_response")).toBe("aggregate_credits");
      return response({ name: "Example series", overview: "A story", created_by: [null, { name: "Creator A" }], networks: [{ name: "Network A" }],
        number_of_seasons: 3, number_of_episodes: 24, status: "Ended", production_countries: "invalid",
        aggregate_credits: { cast: [{ name: "Actor A", roles: [{ character: "Character A" }] }], crew: null } });
    });
    expect(await client.getMetadata(8, "tv")).toMatchObject({ cast: [{ name: "Actor A", character: "Character A" }], creators: ["Creator A"], networks: ["Network A"], seasonCount: 3, episodeCount: 24, status: "Ended", countries: [], directors: [], writers: [] });
  });
  it("accepts an exact original-title match when the localized title differs", async () => {
    const client = new TmdbClient({ apiKey: "synthetic" }, async () => response({ results: [{ id: 5, title: "Käännetty nimi", original_title: "Example Original", release_date: "2020-03-01", vote_count: 12 }] }));
    const result = await client.resolve("example original", "movie");
    expect(result).toMatchObject({ kind: "match", candidate: { id: 5 } });
  });
  it("matches titles regardless of apostrophe spacing", async () => {
    const client = new TmdbClient({ apiKey: "synthetic" }, async () => response({ results: [{ id: 6, title: "The Example's Story", release_date: "2017-01-01" }, { id: 7, title: "The Example's Story: Extras", release_date: "2013-01-01" }] }));
    expect(await client.resolve("the example s story", "movie")).toMatchObject({ kind: "match", candidate: { id: 6 } });
    expect(await client.resolve("the examples story", "movie")).toMatchObject({ kind: "match", candidate: { id: 6 } });
  });
  it("retries a movie search without the TMDb year filter and tolerates a one-year difference", async () => {
    const years: Array<string | null> = [];
    const client = new TmdbClient({ apiKey: "synthetic" }, async (url) => {
      const year = new URL(url).searchParams.get("year"); years.push(year);
      return response({ results: year ? [] : [{ id: 8, title: "Example Festival Film", release_date: "2023-09-01" }, { id: 9, title: "Example Festival Film", release_date: "1980-01-01" }] });
    });
    expect(await client.resolve("example festival film", "movie", 2024)).toMatchObject({ kind: "match", candidate: { id: 8 } });
    // The exact Finnish title makes the English retry unnecessary.
    expect(years).toEqual(["2024", "2024", null]);
  });
  it("does not treat an empty normalized query as an exact match", async () => {
    const client = new TmdbClient({ apiKey: "synthetic" }, async () => response({ results: [{ id: 10, title: "!!!" }] }));
    expect((await client.resolve("???", "movie")).kind).toBe("ambiguous");
  });
});

const candidate = (id: number, title: string, score: number, year: number | null, votes: number): TmdbCandidate => ({ id, mediaType: "movie", title, originalTitle: title, year, posterUrl: null, score, votes });
describe("chooseTmdbCandidate", () => {
  it("prefers the exact year and then the most-voted same-title film", () => {
    const result = chooseTmdbCandidate("example", [candidate(1, "Example", 1, 2019, 5), candidate(2, "Example", 1, 2019, 300), candidate(3, "Example", 1, 2018, 9000)], 2019);
    expect(result).toMatchObject({ kind: "match", candidate: { id: 2 } });
  });
  it("prefers an exact title over a more popular partial title", () => {
    const result = chooseTmdbCandidate("example", [candidate(1, "Example Two", 0.8, 2019, 9000), candidate(2, "Example", 1, 2019, 3)], 2019);
    expect(result).toMatchObject({ kind: "match", candidate: { id: 2 } });
  });
  it("stays ambiguous for same-year exact titles with tied votes", () => {
    expect(chooseTmdbCandidate("example", [candidate(1, "Example", 1, 2024, 0), candidate(2, "Example", 1, 2024, 0)], 2024).kind).toBe("ambiguous");
  });
  it("without a year, picks a same-title film only when it clearly dominates", () => {
    expect(chooseTmdbCandidate("example", [candidate(1, "Example", 1, 1990, 40), candidate(2, "Example", 1, 2019, 2500)])).toMatchObject({ kind: "match", candidate: { id: 2 } });
    expect(chooseTmdbCandidate("example", [candidate(1, "Example", 1, 2015, 900), candidate(2, "Example", 1, 2018, 2000)]).kind).toBe("ambiguous");
    expect(chooseTmdbCandidate("example", [candidate(1, "Example", 1, 2015, 0), candidate(2, "Example", 1, 2018, 10)]).kind).toBe("ambiguous");
  });
  it("accepts TMDb's only result for a multi-word translated title, but not for one word", () => {
    expect(chooseTmdbCandidate("den lilla exempel", [candidate(1, "The Little Example", 0, 2000, 100)])).toMatchObject({ kind: "match", candidate: { id: 1 } });
    expect(chooseTmdbCandidate("exempel", [candidate(1, "The Little Example", 0, 2000, 100)]).kind).toBe("ambiguous");
    expect(chooseTmdbCandidate("den lilla exempel", [candidate(1, "The Little Example", 0, 2000, 100), candidate(2, "Another Example", 0, 2001, 5)]).kind).toBe("ambiguous");
  });
  it("rejects candidates more than one year away from the hint", () => {
    expect(chooseTmdbCandidate("example", [candidate(1, "Example", 1, 2020, 100)], 2024)).toEqual({ kind: "none" });
  });
});
