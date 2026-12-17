import { html, LitElement } from "lit";
import { customElement } from "lit/decorators.js";
import { translateText } from "../Utils";
import "./CopyButton";

@customElement("lan-connection-info")
export class LanConnectionInfo extends LitElement {
  createRenderRoot() {
    return this;
  }

  render() {
    const label = translateText("lan.title");
    if (label === "lan.title") return html``;
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(
      location.hostname,
    );
    const origins = (
      local ? (window.BOOTSTRAP_CONFIG?.lanOrigins ?? []) : [location.origin]
    ).map((origin) => new URL("/?classic", origin).href);

    return html`<section
      class="flex min-w-0 flex-col gap-1.5 text-xs text-white/60"
      data-lan-info
    >
      ${origins.map(
        (origin) =>
          html`<div
            class="flex min-w-0 items-center gap-2"
            data-lan-address-row
          >
            <span class="shrink-0">${label}</span>
            <code class="min-w-0 flex-1 truncate text-white/80" title=${origin}
              >${origin}</code
            >
            <copy-button
              class="shrink-0"
              copy-text=${origin}
              display-text=${translateText("common.click_to_copy")}
              .compact=${true}
              .showVisibilityToggle=${false}
            ></copy-button>
          </div>`,
      )}
      ${
        origins.length === 0
          ? html`<div class="flex min-w-0 gap-2">
              <span class="shrink-0">${label}</span>
              <span>${translateText("lan.no_address")}</span>
            </div>`
          : ""
      }
    </section>`;
  }
}
