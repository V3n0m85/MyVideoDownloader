// Einordnung erkannter Netzwerk-Antworten und seitenbezogene Hinweise.

const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|mp3|m4a|aac|ogg|opus|wav|m3u8|mpd)(?:$|[?#])/i;
const SUB_EXT = /\.(vtt|srt)(?:$|[?#])/i;

// Teilstücke von Plattformen, die sich nicht als Ganzes laden lassen (z. B. YouTube: verschlüsselte,
// signierte Stückchen im UMP-Format). Sie würden nur als scheinbar ladbare, aber kaputte Videos erscheinen.
export function isFragment(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (/(^|\.)googlevideo\.com$/i.test(u.hostname) && /\/videoplayback/.test(u.pathname)) return true;
  return false;
}

export function classify(url, mime) {
  if (isFragment(url)) return null;
  if (/mpegurl/i.test(mime) || /\.m3u8(?:$|[?#])/i.test(url)) return "hls";
  if (/dash\+xml/i.test(mime) || /\.mpd(?:$|[?#])/i.test(url)) return "dash";
  if (/^text\/vtt|x-subrip/i.test(mime) || (SUB_EXT.test(url) && /^(text\/plain|application\/octet-stream|)$/i.test(mime))) return "subtitle";
  if (/^video\/(mp2t|iso\.segment)/i.test(mime) || /vnd\.yt-ump/i.test(mime)) return null; // Stream-Segmente
  if (/^(video|audio)\//i.test(mime)) return "file";
  if (MEDIA_EXT.test(url) && /octet-stream|binary|^$/i.test(mime)) return "file";
  return null;
}

// Seiten, die sich nur über den lokalen Helfer (yt-dlp) laden lassen
const HELPER_SITES = [
  { name: "YouTube", re: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i },
];
export function helperSite(pageUrl) {
  try {
    const host = new URL(pageUrl).hostname;
    return HELPER_SITES.find((s) => s.re.test(host)) || null;
  } catch {
    return null;
  }
}
