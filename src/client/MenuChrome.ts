// Track prestart teardown independently of the in-game signal, so cancelling
// while terrain loads still restores the menu lifecycle.
let tornDown = false;

export function menuChromeIsTornDown(): boolean {
  return tornDown;
}

export function hideMenuChrome(): void {
  tornDown = true;
}

export function restoreMenuChrome(): void {
  tornDown = false;
}
