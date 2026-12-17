// This is presentation state, separate from LAN availability and the
// per-match quickPlay flag. Set before first paint by index.html.
export function isTerritoryHome(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.hasAttribute("data-territory")
  );
}
