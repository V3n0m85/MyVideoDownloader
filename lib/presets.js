// Umwandlungs-Voreinstellungen und Zuschnitt (gleiche Bedeutung wie im lokalen Helfer native/host.py).

export const PRESETS = ["none", "1080p", "720p", "480p", "360p", "gif"];

export function presetInfo(preset) {
  const m = /^(\d+)p$/.exec(preset || "");
  if (m) {
    const h = Number(m[1]);
    return {
      reencode: true,
      ext: "mp4",
      video: ["-filter:v:0", `scale=-2:'min(${h},ih)'`, "-c:v:0", "libx264", "-preset", "veryfast", "-crf", h <= 360 ? "28" : "23", "-pix_fmt:v:0", "yuv420p"],
      audio: ["-c:a", "aac", "-b:a", h <= 360 ? "96k" : "128k"],
    };
  }
  if (preset === "gif") {
    return {
      reencode: true,
      ext: "gif",
      video: ["-filter:v:0", "fps=12,scale='min(480,iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse"],
      audio: null, // GIF hat keinen Ton
    };
  }
  return null;
}

// "75", "1:15", "01:02:03.5" -> Sekunden; leer/ungültig -> null
export function parseTime(v) {
  const s = String(v ?? "").trim().replace(",", ".");
  if (!s) return null;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(s)) return null;
  return s.split(":").reduce((acc, p) => acc * 60 + parseFloat(p), 0);
}

// Zuschnitt: schnelles Suchen vor der Eingabe, Dauer als Ausgabe-Option
export function trimArgs(trim) {
  const start = parseTime(trim?.start);
  const end = parseTime(trim?.end);
  const pre = start ? ["-ss", String(start)] : [];
  const post = end != null && end > (start || 0) ? ["-t", String(end - (start || 0))] : [];
  return { pre, post, active: !!(pre.length || post.length) };
}
