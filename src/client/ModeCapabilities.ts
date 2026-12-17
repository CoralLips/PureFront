// Session permissions (local host, spectator and replay) are additional gates.
// They must never be inferred just from the choice of HUD.
const classic = {
  hud: "classic",
  tolerateUnavailableSettings: false,
  classicActions: true,
  directLandOrders: false,
  guardBrush: false,
  focusSlider: false,
  gold: true,
  helpMessages: true,
  showDiscordOnCrash: true,
} as const;

const quick = {
  hud: "quick",
  tolerateUnavailableSettings: true,
  classicActions: false,
  directLandOrders: true,
  guardBrush: true,
  focusSlider: true,
  gold: false,
  helpMessages: false,
  showDiscordOnCrash: false,
} as const;

export function modeCapabilities(game?: { readonly quickPlay: boolean }) {
  return game?.quickPlay ? quick : classic;
}
