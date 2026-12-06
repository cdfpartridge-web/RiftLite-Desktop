/** The card registry also uses these catalogue mirrors for prints outside Riot's gallery. */
export function isCardArtMirror(url: URL): boolean {
  if (url.username || url.password) return false;
  return (url.origin === "https://openrift.app"
      && /^\/media\/cards\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-full\.webp$/i.test(url.pathname))
    || (url.origin === "https://assets.riftatlas-workers.com"
      && /^\/riftbound\/cards\/original\/[A-Z0-9*-]+\.webp$/i.test(url.pathname));
}
