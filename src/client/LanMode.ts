/** Enabled by host configuration, never by a URL parameter. */
export function isLanMode(): boolean {
  return (
    typeof window !== "undefined" && window.BOOTSTRAP_CONFIG?.lanMode === true
  );
}
