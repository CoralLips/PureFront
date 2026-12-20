import { html, type TemplateResult } from "lit";
import { translateText } from "../Utils";

export type QuickLang = "zh-CN" | "en";

export function quickLangForLocale(locale: string): QuickLang {
  return locale.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function activeQuickLang(): QuickLang {
  const langEl = document.querySelector("lang-selector") as {
    currentLang?: string;
  } | null;
  const raw =
    langEl?.currentLang ??
    localStorage.getItem("lang") ??
    (typeof navigator !== "undefined" ? navigator.language : "en");
  return quickLangForLocale(raw);
}

export function dispatchQuickLang(lang: QuickLang): void {
  if (activeQuickLang() === lang) return;
  window.dispatchEvent(
    new CustomEvent("language-selected", { detail: { lang } }),
  );
}

type MechanicKey = "rally" | "focus" | "cutoff" | "swallow";

function mechanicIcon(kind: MechanicKey): TemplateResult {
  switch (kind) {
    case "rally":
      // 4x4 orthogonal dark shield grid matching the live heavy-garrison shader.
      return html`<svg
        width="32"
        height="32"
        viewBox="0 0 28 28"
        shape-rendering="crispEdges"
        aria-hidden="true"
      >
        <rect width="28" height="28" fill="#091a2a" />
        <rect x="2" y="2" width="24" height="24" fill="#0d4e78" />
        <rect x="3" y="3" width="5" height="5" fill="#24a8ee" />
        <rect x="9" y="3" width="5" height="5" fill="#24a8ee" />
        <rect x="15" y="3" width="5" height="5" fill="#24a8ee" />
        <rect x="21" y="3" width="4" height="5" fill="#24a8ee" />
        <rect x="3" y="9" width="5" height="5" fill="#24a8ee" />
        <rect x="9" y="9" width="5" height="5" fill="#32b8ff" />
        <rect x="15" y="9" width="5" height="5" fill="#32b8ff" />
        <rect x="21" y="9" width="4" height="5" fill="#24a8ee" />
        <rect x="3" y="15" width="5" height="5" fill="#24a8ee" />
        <rect x="9" y="15" width="5" height="5" fill="#32b8ff" />
        <rect x="15" y="15" width="5" height="5" fill="#32b8ff" />
        <rect x="21" y="15" width="4" height="5" fill="#24a8ee" />
        <rect x="3" y="21" width="5" height="4" fill="#24a8ee" />
        <rect x="9" y="21" width="5" height="4" fill="#24a8ee" />
        <rect x="15" y="21" width="5" height="4" fill="#24a8ee" />
        <rect x="21" y="21" width="4" height="4" fill="#24a8ee" />
        <rect x="9" y="9" width="2" height="2" fill="#9de6ff" />
        <rect x="15" y="9" width="2" height="2" fill="#9de6ff" />
        <rect x="9" y="15" width="2" height="2" fill="#9de6ff" />
        <rect x="15" y="15" width="2" height="2" fill="#9de6ff" />
      </svg>`;
    case "focus":
      // Focused blue spearhead piercing across a red frontline into orange territory.
      return html`<svg
        width="32"
        height="32"
        viewBox="0 0 28 28"
        shape-rendering="crispEdges"
        aria-hidden="true"
      >
        <rect width="28" height="28" fill="#091a2a" />
        <rect x="2" y="2" width="24" height="24" fill="#e56c47" />
        <path fill="#ff3b3b" d="M2 2h10v6h5v3h5v6h-5v3h-5v6H2z" />
        <path fill="#22aaf5" d="M2 2h8v7h5v3h5v4h-5v3h-5v7H2z" />
        <path
          fill="#e8f8ff"
          d="M6 13h10v2H6zm7-3h2v2h-2zm2 2h2v4h-2zm-2 4h2v2h-2z"
        />
      </svg>`;
    case "cutoff":
      // Pale faded enemy pocket with 45-degree white diagonal stripes severed by a blue wedge.
      return html`<svg
        width="32"
        height="32"
        viewBox="0 0 28 28"
        shape-rendering="crispEdges"
        aria-hidden="true"
      >
        <rect width="28" height="28" fill="#091a2a" />
        <rect x="2" y="2" width="24" height="24" fill="#a88b7f" />
        <path
          fill="#eef6fc"
          fill-opacity="0.55"
          d="M12 2h3L2 15v-3zm9 0h3L2 24v-3zm5 4v3L9 26H6zm0 9v3l-8 8h-3z"
        />
        <rect x="2" y="2" width="9" height="24" fill="#22aaf5" />
        <rect x="11" y="2" width="2" height="24" fill="#e8f7ff" />
      </svg>`;
    case "swallow":
      // Complete 360-degree blue ring enclosing an orange pocket with inward capture chevrons.
      return html`<svg
        width="32"
        height="32"
        viewBox="0 0 28 28"
        shape-rendering="crispEdges"
        aria-hidden="true"
      >
        <rect width="28" height="28" fill="#091a2a" />
        <rect x="2" y="2" width="24" height="24" fill="#1fa7f0" />
        <rect x="8" y="8" width="12" height="12" fill="#f5fbff" />
        <rect x="10" y="10" width="8" height="8" fill="#f06444" />
        <rect x="13" y="4" width="2" height="3" fill="#b8eeff" />
        <rect x="13" y="21" width="2" height="3" fill="#b8eeff" />
        <rect x="4" y="13" width="3" height="2" fill="#b8eeff" />
        <rect x="21" y="13" width="3" height="2" fill="#b8eeff" />
      </svg>`;
  }
}

const MECHANICS: readonly MechanicKey[] = [
  "rally",
  "focus",
  "cutoff",
  "swallow",
];

/**
 * Shared 4-row minimalist mechanics guide used in both the homepage overlay
 * and the in-game QuickPlay settings modal.
 */
export function renderQuickMechanicsList(): TemplateResult {
  return html`<div class="quick-mechanics-list" data-quick-mechanics>
    ${MECHANICS.map(
      (kind) =>
        html`<div class="quick-mechanic-row">
          <div class="quick-mechanic-icon">${mechanicIcon(kind)}</div>
          <div class="quick-mechanic-text">
            <div class="quick-mechanic-title">
              ${translateText(`quick_play.mech_${kind}_title`)}
            </div>
            <div class="quick-mechanic-desc">
              ${translateText(`quick_play.mech_${kind}_desc`)}
            </div>
          </div>
        </div>`,
    )}
  </div>`;
}
