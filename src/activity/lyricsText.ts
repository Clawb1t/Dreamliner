/* Tidying video titles and channel names for lyric searches. Copied from the website's src/lib/lyrics.ts. */

/** Bits that video titles carry but song titles don't: "(Official Video)", "[Lyrics]", "ft. X"... */
const NOISE_BRACKETS =
  /\s*[([【]\s*[^)\]】]*?(official|video|audio|lyric|lyrics|visuali[sz]er|mv|m\/v|hd|hq|4k|remaster(ed)?|live|explicit|clean|color coded|colour coded|extended|radio edit|full song|prod\.?|ft\.?|feat\.?)[^)\]】]*[)\]】]/gi;
const FEATURING = /\s+(ft\.|ft|feat\.|feat|featuring)\s+.+$/i;

export function cleanTrackTitle(raw: string): string {
  let title = raw.normalize("NFKC");
  title = title.replace(NOISE_BRACKETS, "");
  title = title.replace(FEATURING, "");
  title = title.replace(/\s*\|\s*.*$/, ""); // "Song | Channel name"
  title = title.replace(/["“”]/g, "");
  title = title.replace(/\s{2,}/g, " ").trim();
  title = title.replace(/[\s\-–—:]+$/, "").trim();
  return title || raw.trim();
}

export function cleanArtistName(raw: string | null | undefined): string {
  if (!raw) return "";
  let artist = raw.normalize("NFKC");
  artist = artist.replace(/\s*-\s*topic$/i, "");
  artist = artist.replace(/vevo$/i, "");
  artist = artist.replace(/\s*(official( channel)?|music)$/i, "");
  artist = artist.replace(FEATURING, "");
  artist = artist.split(/\s*[,&]\s*|\s+x\s+/i)[0] ?? artist;
  return artist.replace(/\s{2,}/g, " ").trim();
}
