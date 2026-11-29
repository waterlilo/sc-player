import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { URL } from "node:url";
import { app } from "electron";
import type { MusicProvider } from "@shared/provider";
import { artwork, type Page, type Playlist, type Track, type User } from "@shared/types";
import { flushFollows, followsData } from "../main/local-follows";
import { flushLocalLikes, savedPlaylists, visiblePlaylists, withLocalLikes } from "../main/local-likes";
import { flushLocalPlaylists, isLocal, localIds, localPlaylists } from "../main/local-playlists";
import { flushLyrics, lyricsFor } from "../main/lyrics";
import { auth, authStatus, provider, toErrorInfo } from "../main/soundcloud";
import { flushAlternatives } from "../main/soundcloud/alternatives";
import { normalize, versionMarks } from "../main/soundcloud/match";
import { prefs, store } from "../main/store";
import { signIn, signOut } from "../main/sync/accounts";
import { initSync, syncNow, syncStatus } from "../main/sync/engine";
import { normText, splitArtistNames, STOP_WORDS, textSimilarity } from "./search-match";

/**
 * Headless HTTP daemon for sc player: runs the SoundCloud client, waveform-checked DRM/preview substitution, personal
 * library index and two-way vault sync without Electron or a display server, so home servers, NAS boxes and voice
 * assistants can search, stream, rate and sync the user's library over JSON.
 */

// Headless servers run around the clock and should never inflate the daily desktop install counter.
process.env.SC_NO_COUNT = "1";

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8792);
const API_TOKEN = process.env.SCPLAYER_API_TOKEN?.trim() || "";
const LIB_CACHE_PATH = () => join(app.getPath("userData"), "library-tracks-cache.json");
const data: MusicProvider = withLocalLikes(provider, () => prefs().localLikes);
const searchTracks = (query: string) => data.search(query, "tracks", null) as Promise<Page<Track>>;

const MIN_TRACK_SIM = 0.48;

export interface ApiTrack {
  id: string;
  title: string;
  artists: string;
  duration_ms: number;
  cover: string;
  playability: string;
  plays?: number;
  likes?: number;
}

function toApiTrack(t: Track): ApiTrack {
  return {
    id: String(t.id),
    title: t.title || "",
    artists: t.artist || t.user?.username || "",
    duration_ms: Math.max(0, Math.round(t.durationMs || 0)),
    cover: (t.artworkUrl ? artwork(t.artworkUrl, "t500x500") ?? t.artworkUrl : "") || "",
    playability: t.playability,
    plays: t.plays ?? 0,
    likes: t.likes ?? 0,
  };
}

function usableTrack(t: Track | null | undefined): t is Track {
  if (!t || !t.id || t.durationMs <= 0) return false;
  if (t.playability === "ok" || t.playability === "preview") return true;
  return prefs().substitute && t.playability === "drm";
}

function directOkTrack(t: Track | null | undefined): t is Track {
  return !!t && !!t.id && t.durationMs > 0 && t.playability === "ok";
}

async function tracksOf(ids: number[]): Promise<Track[]> {
  const out: Track[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    out.push(...(await data.getTracks(ids.slice(i, i + 200))));
  }
  return out;
}

function shuffled<T>(list: readonly T[]): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

// ---- Persistent Personal Library Cache (Liked Tracks + Playlists + Top Artists) -------------------------------------

const libraryById = new Map<number, Track>();
let likedIdOrder: number[] = [];
let topLibraryArtists: string[] = [];
let refreshInFlight: Promise<void> | null = null;

function loadLibraryCacheFromDisk() {
  try {
    const path = LIB_CACHE_PATH();
    if (!existsSync(path)) return;
    const raw = JSON.parse(readFileSync(path, "utf8")) as { tracks?: Track[] };
    for (const t of raw.tracks ?? []) {
      if (t && typeof t.id === "number" && t.title) libraryById.set(t.id, t);
    }
    rebuildTopArtists();
    console.log(`[scplayer] loaded ${libraryById.size} cached library tracks (${topLibraryArtists.length} top artists)`);
  } catch (e) {
    console.warn("[scplayer] failed to read library cache:", e);
  }
}

function saveLibraryCacheToDisk() {
  try {
    const tracks = [...libraryById.values()];
    writeFileSync(LIB_CACHE_PATH(), JSON.stringify({ updatedAt: Date.now(), tracks }), "utf8");
  } catch (e) {
    console.warn("[scplayer] failed to save library cache:", e);
  }
}

function rebuildTopArtists() {
  const counts = new Map<string, { display: string; score: number }>();
  const bump = (name: string, weight: number) => {
    const key = normText(name);
    if (!key || key.length < 2) return;
    const cur = counts.get(key);
    if (cur) cur.score += weight;
    else counts.set(key, { display: name.normalize("NFKC").trim(), score: weight });
  };

  for (const f of Object.values(followsData())) {
    if (f?.user?.username) bump(f.user.username, 6);
  }
  const ids = likedIdOrder.length ? likedIdOrder : [...libraryById.keys()];
  ids.forEach((id, idx) => {
    const t = libraryById.get(id);
    if (!t) return;
    const recencyWeight = idx < 250 ? 2.0 : 1.0;
    for (const a of splitArtistNames(t.artist)) bump(a, recencyWeight);
    if (t.user?.username) {
      for (const a of splitArtistNames(t.user.username)) bump(a, recencyWeight * 0.5);
    }
  });

  topLibraryArtists = [...counts.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 100)
    .map((x) => x.display);
}

async function refreshLibraryIndex(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const likedIds = await data.getLikedIds().catch(() => [] as number[]);
      likedIdOrder = likedIds;
      const allIds = new Set<number>(likedIds);
      for (const pl of localPlaylists()) {
        for (const id of localIds(pl.id)) allIds.add(id);
      }
      const missing = [...allIds].filter((id) => !libraryById.has(id));
      if (missing.length > 0) {
        for (let i = 0; i < missing.length; i += 200) {
          const batch = await tracksOf(missing.slice(i, i + 200)).catch(() => [] as Track[]);
          for (const t of batch) libraryById.set(t.id, t);
          rebuildTopArtists();
        }
        saveLibraryCacheToDisk();
      } else {
        rebuildTopArtists();
      }
    } catch (e) {
      console.warn("[scplayer] refreshLibraryIndex error:", e);
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

// ---- Library & Wave -------------------------------------------------------------------------------------------------

async function allUserPlaylists(): Promise<Playlist[]> {
  const own = [...localPlaylists(), ...savedPlaylists()];
  if (!auth.token()) return own;
  try {
    const sc = await data.getPlaylists(null);
    return [...own, ...visiblePlaylists(sc.items)];
  } catch {
    return own;
  }
}

async function playlistTracks(pl: Playlist, max = 100, randomize = false): Promise<Track[]> {
  const allIds = isLocal(pl.id)
    ? localIds(pl.id)
    : await data.getSourceIds({ kind: "playlist", playlistId: pl.id, cursor: null });
  const pickedIds = (randomize ? shuffled(allIds) : allIds).slice(0, max);
  return (await tracksOf(pickedIds)).filter(usableTrack);
}

async function buildWave(mode: "wave" | "likes"): Promise<{ title: string; tracks: ApiTrack[] }> {
  const likedIds = await data.getLikedIds().catch(() => [] as number[]);
  const favList = [...likedIds];
  for (const pl of localPlaylists()) {
    if (/^(любимые треки|liked tracks|favorites)(\s+\d+)?$/i.test(pl.title.trim())) {
      for (const id of localIds(pl.id)) if (!favList.includes(id)) favList.push(id);
    }
  }

  if (mode === "likes" && favList.length > 0) {
    const picks = shuffled(favList).slice(0, 80);
    const tracks = (await tracksOf(picks)).filter(directOkTrack);
    if (tracks.length) return { title: "Likes", tracks: tracks.slice(0, 60).map(toApiTrack) };
  }

  if (favList.length > 0) {
    const recentSlice = shuffled(favList.slice(0, 250)).slice(0, 22);
    const deepSlice = shuffled(favList.slice(250)).slice(0, 22);
    const ownSampleIds = [...new Set([...recentSlice, ...deepSlice])];
    const seedIds = shuffled(favList.slice(0, 300)).slice(0, 4);

    const [ownTracks, ...relatedBatches] = await Promise.all([
      tracksOf(ownSampleIds).catch(() => [] as Track[]),
      ...seedIds.map((sid) => data.getRelated(sid).catch(() => [] as Track[])),
    ]);
    const ownOk = shuffled(ownTracks.filter(directOkTrack));
    const relatedOk = shuffled(relatedBatches.flat().filter(directOkTrack));

    const seen = new Set<number>();
    const mixed: Track[] = [];
    let oi = 0;
    let ri = 0;
    while (mixed.length < 50 && (oi < ownOk.length || ri < relatedOk.length)) {
      for (let k = 0; k < 2 && oi < ownOk.length && mixed.length < 50; k++) {
        const c = ownOk[oi++]!;
        if (!seen.has(c.id)) {
          seen.add(c.id);
          mixed.push(c);
        }
      }
      if (ri < relatedOk.length && mixed.length < 50) {
        const r = relatedOk[ri++]!;
        if (!seen.has(r.id)) {
          seen.add(r.id);
          mixed.push(r);
        }
      }
    }
    if (mixed.length > 0) {
      return { title: "Wave", tracks: mixed.map(toApiTrack) };
    }
  }

  const fallback = await searchTracks("electronic chill hits");
  return { title: "Wave", tracks: shuffled(fallback.items.filter(directOkTrack)).slice(0, 30).map(toApiTrack) };
}

// ---- Stream Resolution (Waveform DRM substitution + full-upload fallback for 30s Go+ previews) ----------------------

const fallbackUploadCache = new Map<number, number>();

async function findPlayableUpload(original: Track): Promise<Track | null> {
  const cachedId = fallbackUploadCache.get(original.id);
  if (cachedId) {
    const [hit] = await tracksOf([cachedId]).catch(() => [] as Track[]);
    if (hit && hit.playability === "ok") return hit;
  }
  const cleanArtist = original.artist
    .replace(/\b([A-Za-z])\.(?=[A-Za-z])/g, "$1")
    .replace(/\./g, "")
    .trim();
  const cleanTitle = original.title
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const searchQs = [
    ...new Set(
      [
        `${original.artist} ${cleanTitle}`.trim(),
        `${cleanArtist} ${cleanTitle}`.trim(),
        cleanTitle.split(" ").length >= 2 ? cleanTitle : "",
      ].filter((s) => s.length >= 3),
    ),
  ];

  const origMarks = versionMarks(`${original.title} ${original.artist}`);
  const pool = new Map<number, Track>();

  for (const sq of searchQs) {
    const page = await searchTracks(sq).catch(() => ({ items: [] as Track[], next: null }));
    for (const item of page.items) {
      if (!item || item.id === original.id || item.playability !== "ok") continue;
      if (!pool.has(item.id)) pool.set(item.id, item);
    }
    if (pool.size >= 20) break;
  }

  const targetDur = original.durationMs;
  const ranked = [...pool.values()]
    .map((c) => {
      if (c.durationMs < 45_000) return { c, score: -1 };
      if (targetDur >= 45_000 && Math.abs(c.durationMs - targetDur) > 22_000) return { c, score: -1 };

      const candMarks = versionMarks(`${c.title} ${c.user.username}`);
      for (const m of candMarks) {
        if (!origMarks.has(m)) return { c, score: -1 };
      }

      const titleSim = Math.max(
        textSimilarity(cleanTitle, c.title),
        textSimilarity(`${original.artist} ${cleanTitle}`, `${c.artist} ${c.title}`),
      );
      if (titleSim < 0.68) return { c, score: -1 };

      const artistKnown =
        textSimilarity(original.artist, c.artist) >= 0.68 ||
        normText(`${c.artist} ${c.title} ${c.user.username}`).includes(normText(cleanArtist));
      const durCloseness =
        targetDur >= 45_000 ? Math.max(0, 1 - Math.abs(c.durationMs - targetDur) / 22_000) * 0.15 : 0;
      const pop = Math.min(0.2, Math.log10((c.plays ?? 0) + 1) * 0.035);
      return { c, score: titleSim + (artistKnown ? 0.18 : 0) + durCloseness + pop };
    })
    .filter((x) => x.score > 0.72)
    .sort((a, b) => b.score - a.score);

  const chosen = ranked[0]?.c ?? null;
  if (chosen) fallbackUploadCache.set(original.id, chosen.id);
  return chosen;
}

async function resolveStream(trackId: number) {
  const [track] = await data.getTracks([trackId]);
  let targetId = trackId;
  const allowSub = prefs().substitute;

  // Protected (DRM) or 30s Go+ preview track: first check sc player's waveform match, then fall back to a public full upload on SoundCloud.
  if (track && track.playability !== "ok" && allowSub) {
    const alts = await data.getAlternatives(trackId).catch(() => [] as Track[]);
    if (alts[0]) {
      targetId = alts[0].id;
    } else {
      const fb = await findPlayableUpload(track).catch(() => null);
      if (fb) {
        targetId = fb.id;
      } else if (track.playability !== "preview") {
        throw new Error(`Track ${trackId} is DRM-protected and no playable public upload was found`);
      }
    }
  }

  let info = await data.getStreamUrl(targetId);

  // If SoundCloud still served a 30s preview URL, check for a full public upload before settling for the snippet.
  if (info.snipped && targetId === trackId && allowSub && track) {
    const alts = await data.getAlternatives(trackId).catch(() => [] as Track[]);
    const subCandidate = alts[0] ?? (await findPlayableUpload(track).catch(() => null));
    if (subCandidate) {
      try {
        const altInfo = await data.getStreamUrl(subCandidate.id);
        if (!altInfo.snipped) {
          info = altInfo;
          targetId = subCandidate.id;
        }
      } catch {
        /* keep original preview if alternative failed */
      }
    }
  }

  return {
    url: info.url,
    protocol: info.protocol,
    mime: info.mime,
    snipped: info.snipped,
    streamTrackId: targetId,
  };
}

// ---- Smart Search (Playlists + Personal Likes + Favorite Artists + Multi-Query SoundCloud + Popularity) -------------

interface SearchHints {
  kind: string;
  q: string;
  rawQuery: string;
  altQueries: string[];
  artistHint: string;
  titleHint: string;
}

function searchPersonalLibrary(queries: string[], artistHint: string, titleHint: string): Track[] {
  if (libraryById.size === 0) return [];
  const scored: { t: Track; s: number }[] = [];
  for (const t of libraryById.values()) {
    if (!usableTrack(t)) continue;
    const full = `${t.artist} ${t.title}`;
    let sim = Math.max(...queries.map((qq) => Math.max(textSimilarity(qq, full), textSimilarity(qq, t.title) * 0.94)));
    if (titleHint) {
      const tSim = textSimilarity(titleHint, t.title);
      const aSim = artistHint ? Math.max(textSimilarity(artistHint, t.artist), textSimilarity(artistHint, full)) : 0;
      sim = Math.max(sim, artistHint ? tSim * 0.65 + aSim * 0.35 : tSim * 0.95);
    }
    if (sim >= 0.62) scored.push({ t, s: sim });
  }
  return scored
    .sort((a, b) => b.s - a.s)
    .slice(0, 15)
    .map((x) => x.t);
}

function expandWithArtistFuzzy(queries: string[]): string[] {
  if (topLibraryArtists.length === 0) return [];
  const extra: string[] = [];
  for (const src of queries.slice(0, 2)) {
    const words = normText(src)
      .split(" ")
      .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
    if (words.length < 2) continue;
    const replaced = words.map((w) => {
      if (w.length < 4) return w;
      let bestA = "";
      let bestS = 0;
      for (const art of topLibraryArtists) {
        if (art.includes(" ")) continue;
        const s = textSimilarity(w, art);
        if (s > bestS) {
          bestS = s;
          bestA = art;
        }
      }
      return bestS >= 0.76 ? bestA : w;
    });
    const joined = replaced.join(" ");
    if (normText(joined) !== normText(src)) extra.push(joined);
  }
  return extra;
}

async function resolveSearch(hints: SearchHints): Promise<{ title: string; kind: string; tracks: ApiTrack[] } | null> {
  const { kind, q, rawQuery, altQueries, artistHint, titleHint } = hints;
  const cleanedRaw = normText(rawQuery)
    .split(" ")
    .filter((w) => !STOP_WORDS.has(w))
    .join(" ");

  const allQueries = [
    ...new Set(
      [q, ...altQueries, artistHint && titleHint ? `${artistHint} ${titleHint}` : "", titleHint, cleanedRaw || rawQuery]
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];

  // 1. User's own sc player playlists first.
  const userLists = await allUserPlaylists();
  if (userLists.length > 0) {
    let bestPl: Playlist | null = null;
    let bestScore = 0;
    for (const pl of userLists) {
      const cleanTitle = pl.title.replace(/[^\p{Script=Latin}\p{Script=Cyrillic}\p{N}\s]+/gu, " ").trim();
      for (const candQ of allQueries) {
        const strippedQ = candQ.replace(/^(плейлист|playlist|мои|мой|my)\s+/i, "").trim();
        const s = Math.max(textSimilarity(strippedQ, pl.title), cleanTitle ? textSimilarity(strippedQ, cleanTitle) : 0);
        if (s > bestScore) {
          bestScore = s;
          bestPl = pl;
        }
      }
    }
    const threshold = kind === "playlist" ? 0.58 : 0.84;
    if (bestPl && bestScore >= threshold) {
      const tracks = await playlistTracks(bestPl, 100, true);
      if (tracks.length > 0) {
        return { title: bestPl.title, kind: "playlist", tracks: tracks.map(toApiTrack) };
      }
    }
  }

  // 2. Public SoundCloud playlists / albums when explicitly requested.
  if (kind === "playlist" || kind === "album") {
    const page = (await data.search(q, "playlists", null)) as Page<Playlist>;
    const candidates = page.items.filter((p) =>
      kind === "album" ? p.isAlbum || page.items.every((x) => !x.isAlbum) : true,
    );
    const best = candidates
      .map((p) => ({
        p,
        s: textSimilarity(q, `${p.user.username} ${p.title}`) * 0.6 + textSimilarity(q, p.title) * 0.4,
      }))
      .sort((a, b) => b.s - a.s)[0]?.p;
    if (best) {
      const tracks = await playlistTracks(best, 80);
      if (tracks.length > 0) {
        return { title: best.title, kind, tracks: tracks.map(toApiTrack) };
      }
    }
  }

  // 3. Artist station when no specific track title was asked for.
  if (kind === "artist" && !titleHint) {
    const follows = Object.values(followsData()).map((f) => f.user);
    let chosenUser: { id: number; username: string; score: number } | null = null;
    for (const u of follows) {
      const s = Math.max(...allQueries.map((qq) => textSimilarity(qq, u.username)));
      if (s >= 0.78 && (!chosenUser || s > chosenUser.score)) {
        chosenUser = { id: u.id, username: u.username, score: s + 0.2 };
      }
    }
    if (!chosenUser) {
      const usersPage = (await data.search(q, "users", null)) as Page<User>;
      const rankedUsers = usersPage.items
        .filter((u) => (u.trackCount ?? 0) > 0 || (u.followers ?? 0) >= 100)
        .map((u) => {
          const nameSim = Math.max(...allQueries.map((qq) => textSimilarity(qq, u.username)));
          const popBonus = Math.min(0.22, Math.log10((u.followers ?? 0) + 1) / 25);
          return { u, nameSim, score: nameSim + popBonus };
        })
        .filter((x) => x.nameSim >= 0.76 && (x.u.followers ?? 0) >= 50)
        .sort((a, b) => b.score - a.score);
      if (rankedUsers[0]) {
        chosenUser = { id: rankedUsers[0].u.id, username: rankedUsers[0].u.username, score: rankedUsers[0].score };
      }
    }

    if (chosenUser) {
      const likedByArtist = [...libraryById.values()].filter(
        (t) => directOkTrack(t) && textSimilarity(chosenUser.username, t.artist) >= 0.78,
      );
      const ownUploads = (
        await data.getUserTracks(chosenUser.id, null).catch(() => ({ items: [] as Track[], next: null }))
      ).items.filter(directOkTrack);
      const searched = (await searchTracks(chosenUser.username)).items.filter(directOkTrack);
      const seen = new Set<number>();
      const artistTracks: Track[] = [];
      for (const t of [...shuffled(likedByArtist), ...ownUploads, ...searched]) {
        if (!seen.has(t.id)) {
          seen.add(t.id);
          artistTracks.push(t);
        }
        if (artistTracks.length >= 40) break;
      }
      if (artistTracks.length > 0) {
        return { title: chosenUser.username, kind: "artist", tracks: artistTracks.map(toApiTrack) };
      }
    }
  }

  // 4. Track search: personal library + parallel SoundCloud queries.
  const fuzzyArtistQs = expandWithArtistFuzzy(allQueries);
  const scQueries = [...new Set([...allQueries, ...fuzzyArtistQs])].slice(0, 4);

  const candidateMap = new Map<number, Track>();
  for (const libTrack of searchPersonalLibrary(scQueries, artistHint, titleHint)) {
    candidateMap.set(libTrack.id, libTrack);
  }

  const pages = await Promise.all(
    scQueries.map((sq) => searchTracks(sq).catch(() => ({ items: [] as Track[], next: null }))),
  );
  for (const page of pages) {
    for (const t of page.items) {
      if (usableTrack(t) && !candidateMap.has(t.id)) candidateMap.set(t.id, t);
    }
  }

  if (candidateMap.size < 5) {
    const subQueries = new Set<string>();
    for (const src of [cleanedRaw, q]) {
      const words = normText(src)
        .split(" ")
        .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
      const cyrWords = words.filter((w) => /[\p{Script=Cyrillic}]/u.test(w));
      if (cyrWords.length >= 1 && cyrWords.length < words.length) subQueries.add(cyrWords.join(" "));
      if (words.length >= 3) {
        subQueries.add(words.slice(1).join(" "));
        subQueries.add(words.slice(0, -1).join(" "));
      } else if (words.length === 2) {
        for (const w of words) if (w.length >= 4) subQueries.add(w);
      }
    }
    const subPages = await Promise.all(
      [...subQueries]
        .slice(0, 4)
        .map((sq) => searchTracks(sq).catch(() => ({ items: [] as Track[], next: null }))),
    );
    for (const page of subPages) {
      for (const t of page.items) {
        if (usableTrack(t) && !candidateMap.has(t.id)) candidateMap.set(t.id, t);
      }
    }
  }

  if (candidateMap.size === 0) return null;

  const knownFavArtistNorms = new Set(topLibraryArtists.map((a) => normText(a)).filter(Boolean));
  const wantedMarks = versionMarks(`${scQueries.join(" ")} ${rawQuery}`);
  const wantsLong = /\b(mix|set|микс|сет|сказк|аудиокниг|подкаст|hour|час)\b/i.test(`${q} ${rawQuery}`);

  const primaryQueries = [
    ...new Set(
      [q, artistHint && titleHint ? `${artistHint} ${titleHint}` : "", cleanedRaw || rawQuery, ...fuzzyArtistQs]
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];

  const refWords = normText(q || cleanedRaw)
    .split(" ")
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));

  const scored = [...candidateMap.values()]
    .map((t) => {
      const cleanTitle = t.title.replace(/\(.*?\)|\[.*?\]/g, " ").replace(/\s+/g, " ").trim() || t.title;
      const fullLabel = `${t.artist} ${t.title}`;
      const cleanFull = `${t.artist} ${cleanTitle}`;

      let sim = Math.max(
        ...primaryQueries.map((qq) =>
          Math.max(
            textSimilarity(qq, fullLabel),
            textSimilarity(qq, cleanFull),
            textSimilarity(qq, cleanTitle) * (artistHint ? 0.8 : 0.93),
            textSimilarity(normalize(qq), normalize(fullLabel)),
          ),
        ),
      );

      if (titleHint) {
        const tSim = Math.max(textSimilarity(titleHint, cleanTitle), textSimilarity(titleHint, t.title));
        const aSim = artistHint
          ? Math.max(textSimilarity(artistHint, t.artist), textSimilarity(artistHint, fullLabel))
          : 0;
        if (artistHint && tSim >= 0.72 && aSim >= 0.72) {
          sim = Math.max(sim, tSim * 0.58 + aSim * 0.42 + 0.14);
        } else if (!artistHint) {
          sim = Math.max(sim, tSim * 0.96);
        }
      }

      let coverageBonus = 0;
      if (refWords.length >= 2) {
        const candWords = normText(fullLabel).split(" ").filter(Boolean);
        let matchedWords = 0;
        for (const rw of refWords) {
          if (candWords.some((cw) => cw === rw || textSimilarity(rw, cw) >= 0.76)) matchedWords++;
        }
        coverageBonus = (matchedWords / refWords.length) * 0.16;
      }

      const candMarks = versionMarks(`${t.title} ${t.user.username}`);
      let unwantedVersion = false;
      for (const m of candMarks) {
        if (!wantedMarks.has(m)) {
          unwantedVersion = true;
          break;
        }
      }

      const tooLongPenalty = !wantsLong && t.durationMs > 15 * 60_000 ? -0.45 : 0;
      const tooShortPenalty = t.durationMs < 40_000 ? -0.35 : 0;
      const tikTokNoise = !/tiktok|tik tok/i.test(`${q} ${rawQuery}`) && /tik\s*tok/i.test(t.title) ? -0.25 : 0;
      const versionPenalty = unwantedVersion ? -0.3 : 0;

      const plays = t.plays ?? 0;
      const likes = t.likes ?? 0;
      const popBonus = Math.min(0.24, Math.log10(plays + 1) * 0.033 + Math.log10(likes + 1) * 0.01);

      const isLiked = libraryById.has(t.id);
      const likedBonus = isLiked && sim >= 0.65 ? 0.18 : 0;
      const favArtistBonus =
        sim >= 0.62 && splitArtistNames(t.artist).some((a) => knownFavArtistNorms.has(normText(a))) ? 0.09 : 0;

      const directPlayBonus = t.playability === "ok" ? 0.07 : t.playability === "preview" ? -0.04 : -0.08;

      return {
        t,
        sim,
        score:
          sim +
          coverageBonus +
          popBonus +
          likedBonus +
          favArtistBonus +
          directPlayBonus +
          versionPenalty +
          tooLongPenalty +
          tooShortPenalty +
          tikTokNoise,
      };
    })
    .filter((x) => x.sim >= MIN_TRACK_SIM)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return null;

  let first: Track | null = null;
  let fallbackPreview: Track | null = null;
  for (const item of scored.slice(0, 6)) {
    if (item.t.playability === "ok") {
      first = item.t;
      break;
    }
    try {
      const st = await resolveStream(item.t.id);
      if (!st.snipped) {
        first = item.t;
        break;
      }
      fallbackPreview ??= item.t;
    } catch {
      /* unresolvable DRM track — skip before returning a dead queue head */
    }
  }
  first ??= fallbackPreview ?? scored.find((x) => x.t.playability === "ok")?.t ?? null;
  if (!first) return null;

  const related = (await data.getRelated(first.id).catch(() => [] as Track[])).filter(directOkTrack);
  const seen = new Set<number>([first.id]);
  const queue: Track[] = [first];
  for (const r of related) {
    if (!seen.has(r.id)) {
      seen.add(r.id);
      queue.push(r);
    }
    if (queue.length >= 30) break;
  }
  return { title: first.title, kind: "track", tracks: queue.map(toApiTrack) };
}

// ---- HTTP Server ----------------------------------------------------------------------------------------------------

function sendJson(res: ServerResponse, code: number, payload: unknown) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

function authorized(req: IncomingMessage): boolean {
  if (!API_TOKEN) return true;
  const hdr = req.headers.authorization || "";
  const m = hdr.match(/^Bearer\s+(.+)$/i);
  if (!m?.[1]) return false;
  const got = Buffer.from(m[1].trim(), "utf8");
  const expected = Buffer.from(API_TOKEN, "utf8");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > 1024 * 1024) throw new Error("body too large");
    chunks.push(b);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
  const u = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const path = u.pathname;
  try {
    if (req.method === "GET" && path === "/health") {
      const likedIds = await data.getLikedIds().catch(() => [] as number[]);
      const aStatus = await authStatus().catch(() => ({ mode: "public" as const, user: null }));
      const sync = syncStatus();
      return sendJson(res, 200, {
        ok: true,
        version: app.getVersion(),
        auth: { mode: aStatus.mode, username: aStatus.user?.username ?? null },
        likesCount: likedIds.length,
        cachedLibraryTracks: libraryById.size,
        topArtistsCount: topLibraryArtists.length,
        localPlaylistsCount: localPlaylists().length,
        savedPlaylistsCount: savedPlaylists().length,
        followsCount: Object.keys(followsData()).length,
        sync: {
          available: sync.available,
          mode: sync.mode,
          login: sync.login,
          state: sync.state,
          at: sync.at,
          error: sync.error,
        },
      });
    }

    if (req.method === "GET" && path === "/library-artists") {
      const lists = await allUserPlaylists().catch(() => [] as Playlist[]);
      return sendJson(res, 200, {
        artists: topLibraryArtists.slice(0, 75),
        playlists: lists.map((p) => p.title),
      });
    }

    if (req.method === "GET" && path === "/playlists") {
      const lists = await allUserPlaylists();
      return sendJson(res, 200, {
        playlists: lists.map((p) => ({
          id: p.id,
          title: p.title,
          trackCount: p.trackCount,
          isLocal: isLocal(p.id),
        })),
      });
    }

    if (req.method === "GET" && path === "/wave") {
      const mode = u.searchParams.get("mode") === "likes" ? "likes" : "wave";
      return sendJson(res, 200, await buildWave(mode));
    }

    if (req.method === "GET" && path === "/search") {
      const kind = u.searchParams.get("kind") || "track";
      const q = (u.searchParams.get("q") || "").trim();
      const raw = (u.searchParams.get("raw") || q).trim();
      const artistHint = (u.searchParams.get("artist") || "").trim();
      const titleHint = (u.searchParams.get("title") || "").trim();
      let altQueries: string[] = [];
      const altsParam = u.searchParams.get("alts");
      if (altsParam) {
        try {
          const parsed = JSON.parse(altsParam) as unknown;
          if (Array.isArray(parsed)) altQueries = parsed.map(String).filter(Boolean);
        } catch {
          /* ignore malformed alts */
        }
      }
      if (!q && !raw) return sendJson(res, 400, { error: "empty query" });
      const found = await resolveSearch({
        kind,
        q: q || raw,
        rawQuery: raw || q,
        altQueries,
        artistHint,
        titleHint,
      });
      return sendJson(res, 200, found ?? { title: q, kind, tracks: [] });
    }

    if (req.method === "GET" && path === "/related") {
      const id = Number(u.searchParams.get("id"));
      if (!Number.isSafeInteger(id) || id <= 0) return sendJson(res, 400, { error: "bad id" });
      const rel = (await data.getRelated(id).catch(() => [] as Track[])).filter(directOkTrack);
      if (rel.length < 3) {
        const [orig] = await tracksOf([id]).catch(() => [] as Track[]);
        if (orig) {
          const [byUser, bySearch] = await Promise.all([
            data.getUserTracks(orig.user.id, null).then(
              (p) => p.items,
              () => [] as Track[],
            ),
            searchTracks(orig.artist || orig.user.username).then(
              (p) => p.items,
              () => [] as Track[],
            ),
          ]);
          const seen = new Set<number>([id, ...rel.map((t) => t.id)]);
          for (const c of [...byUser, ...bySearch].filter(directOkTrack)) {
            if (!seen.has(c.id)) {
              seen.add(c.id);
              rel.push(c);
            }
            if (rel.length >= 25) break;
          }
        }
      }
      return sendJson(res, 200, { tracks: rel.map(toApiTrack) });
    }

    if (req.method === "GET" && path === "/tracks") {
      const ids = (u.searchParams.get("ids") || "")
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isSafeInteger(n) && n > 0);
      const tracks = (await tracksOf(ids)).map(toApiTrack);
      return sendJson(res, 200, { tracks });
    }

    if (req.method === "GET" && path === "/stream") {
      const id = Number(u.searchParams.get("id"));
      if (!Number.isSafeInteger(id) || id <= 0) return sendJson(res, 400, { error: "bad id" });
      return sendJson(res, 200, await resolveStream(id));
    }

    if (req.method === "GET" && path === "/lyrics") {
      const id = Number(u.searchParams.get("id"));
      if (!Number.isSafeInteger(id) || id <= 0) return sendJson(res, 400, { error: "bad id" });
      const [track] = await tracksOf([id]);
      if (!track) return sendJson(res, 404, { error: "track not found" });
      const lyrics = await lyricsFor({
        trackId: track.id,
        artist: track.artist,
        title: track.title,
        durationMs: track.durationMs,
      });
      return sendJson(res, 200, { lyrics });
    }

    if (req.method === "POST" && path === "/rate") {
      const body = await readJsonBody(req);
      const id = Number(body.id);
      const like = Boolean(body.like);
      if (!Number.isSafeInteger(id) || id <= 0) return sendJson(res, 400, { error: "bad id" });
      if (like) {
        await data.like(id);
        const [t] = await tracksOf([id]).catch(() => [] as Track[]);
        if (t) {
          libraryById.set(id, t);
          likedIdOrder = [id, ...likedIdOrder.filter((x) => x !== id)];
          rebuildTopArtists();
          saveLibraryCacheToDisk();
        }
      } else {
        await data.unlike(id);
        libraryById.delete(id);
        likedIdOrder = likedIdOrder.filter((x) => x !== id);
        rebuildTopArtists();
      }
      flushLocalLikes();
      return sendJson(res, 200, { ok: true, id, like });
    }

    if (req.method === "POST" && path === "/sync") {
      await syncNow();
      void refreshLibraryIndex();
      const sync = syncStatus();
      return sendJson(res, 200, {
        ok: true,
        state: sync.state,
        at: sync.at,
        error: sync.error,
      });
    }

    if (req.method === "POST" && path === "/account/signin") {
      const body = await readJsonBody(req);
      const login = typeof body.login === "string" ? body.login.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!login || !password) return sendJson(res, 400, { error: "login and password required" });
      await signIn(login, password);
      await syncNow();
      void refreshLibraryIndex();
      const sync = syncStatus();
      return sendJson(res, 200, { ok: true, login: sync.login, mode: sync.mode, state: sync.state });
    }

    if (req.method === "POST" && path === "/account/signout") {
      await signOut();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && path === "/auth/token") {
      const body = await readJsonBody(req);
      const token = typeof body.token === "string" ? body.token.trim() : "";
      if (!token) {
        await auth.logout();
        return sendJson(res, 200, { ok: true, mode: "public", username: null });
      }
      auth.useToken(token);
      const st = await authStatus();
      void refreshLibraryIndex();
      return sendJson(res, 200, { ok: true, mode: st.mode, username: st.user?.username ?? null });
    }

    return sendJson(res, 404, { error: "not found" });
  } catch (err) {
    const info = toErrorInfo(err);
    console.error(`[scplayer] ${req.method} ${path} -> ${info.code}: ${info.message}`);
    return sendJson(res, 502, { error: info.message, code: info.code });
  }
}

async function start() {
  loadLibraryCacheFromDisk();
  await auth.restore().catch(() => false);
  initSync(() => null);
  // Refresh the cached track metadata after the initial vault sync settles and periodically while running.
  setTimeout(() => void refreshLibraryIndex(), 8000).unref();
  setInterval(() => void refreshLibraryIndex(), 10 * 60_000).unref();

  const srv = createServer((req, res) => {
    void handleRequest(req, res);
  });

  const shutdown = () => {
    flushLocalLikes();
    flushLocalPlaylists();
    flushFollows();
    flushAlternatives();
    flushLyrics();
    store().flush();
    srv.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  srv.listen(PORT, HOST, () => {
    console.log(`[scplayer] headless sc player ${app.getVersion()} listening on ${HOST}:${PORT} (sync=${syncStatus().mode})`);
    void refreshLibraryIndex();
  });
}

void start();
