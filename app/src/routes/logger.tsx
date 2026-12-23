import { createFileRoute } from "@tanstack/react-router";
import { brand } from "#/apps/logger/brand";
import { Logger } from "#/apps/logger/Logger";
import loggerStylesHref from "#/apps/logger/styles.css?url";
import { appIconLinks, appThemeMeta } from "#/core/appBrand";

export const Route = createFileRoute("/logger")({
  head: () => ({
    meta: [
      { title: brand.name },
      appThemeMeta(brand),
      // The editor fills the screen to its edges, and shrinks above the on-screen keyboard.
      {
        name: "viewport",
        content:
          "width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content",
      },
      { name: "mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-status-bar-style", content: "black-translucent" },
    ],
    links: [{ rel: "stylesheet", href: loggerStylesHref }, ...appIconLinks(brand)],
  }),
  component: Logger,
});
