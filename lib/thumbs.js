// Ordnet einem erkannten Medium Vorschaubild, Dauer und Titel aus den Seitendaten zu.
// meta: { pages: { [frameId]: { title, image } }, videos: { key: { frameId, src, blob, thumb, poster, duration, height, area, playing } } }

const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|weba|flac)(?:$|[?#])/i;

export function isAudio(item) {
  return /^audio\//i.test(item.mime || "") || AUDIO_EXT.test(item.url);
}

const strip = (u) => String(u || "").split(/[?#]/)[0];

// Läuft das Video gerade? Nur wenn es sich vor kurzem so gemeldet hat (entfernte Elemente melden kein Ende)
export const isPlaying = (v) => !!v?.playing && Date.now() - (v.time || 0) < 12000;

export function mediaFor(item, meta) {
  const vids = Object.values(meta?.videos || {});
  // exakte Quelle; bei mehreren Treffern (wiederverwendete Elemente) den zuletzt gemeldeten
  let v = vids
    .filter((x) => x.src && (x.src === item.url || strip(x.src) === strip(item.url)))
    .sort((a, b) => (b.time || 0) - (a.time || 0))[0];
  if (!v && item.kind !== "subtitle" && !isAudio(item) && item.kind !== "file") {
    // Streams spielen typischerweise über MSE (blob:) – laufendes, sichtbares Video im selben Frame bevorzugen
    const cands = vids.filter((x) => !x.src || x.blob);
    const rank = (x) => (x.frameId === item.frameId ? 8 : 0) + (isPlaying(x) ? 4 : 0) + (x.blob ? 2 : 0) + ((x.visible || 0) > 0.5 ? 1 : 0);
    v = cands.sort((a, b) => rank(b) - rank(a) || (b.playedAt || 0) - (a.playedAt || 0) || (b.area || 0) - (a.area || 0))[0];
  }
  const top = meta?.pages?.[0] || {};
  const own = meta?.pages?.[item.frameId] || {};
  // Bei einem eindeutig zugeordneten Video (eigene Quelle) kein Seitenbild als Ersatz: in Feeds gehört es zu einem anderen Video
  const exact = !!v?.src;
  return {
    img: v?.thumb || v?.poster || (exact && vids.length > 1 ? "" : top.image || own.image) || "",
    duration: v?.duration > 0 ? v.duration : 0,
    live: v?.duration === -1,
    height: v?.height || 0,
    title: v?.label || top.title || own.title || "",
    label: v?.label || "",
    playing: isPlaying(v),
    playedAt: v?.playedAt || 0,
    visible: v?.visible || 0,
  };
}
