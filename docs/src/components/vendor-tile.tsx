import Image from "next/image";
import { PlaywrightMark } from "./landing/tool-logos";

// One tile for every product, ours included: white so dark marks stay visible in dark mode.
const TILE = "inline-flex shrink-0 items-center justify-center rounded-lg border border-fd-border bg-white";
const LOGO = "size-[62%] object-contain";

/** The Supercheck logo in a tile, sized to sit beside a VendorTile. */
export function SupercheckTile({ className = "size-10" }: { className?: string }) {
  return (
    <span className={`${TILE} ${className}`}>
      <Image unoptimized src="/supercheck-logo.png" alt="" width={24} height={24} className={LOGO} />
    </span>
  );
}

// Logos from CC0 sets (Iconify logos, Simple Icons) or the vendor's own site and repo.
const VENDOR_LOGO: Record<string, string> = {
  Checkly: "/vendor-logos/checkly.svg",
  Datadog: "/vendor-logos/datadog.svg",
  "Datadog Synthetic Monitoring": "/vendor-logos/datadog.svg",
  "Datadog Synthetics": "/vendor-logos/datadog.svg",
  "Better Stack": "/vendor-logos/better-stack.svg",
  "Grafana Cloud Synthetic Monitoring": "/vendor-logos/grafana.svg",
  "Grafana Cloud": "/vendor-logos/grafana.svg",
  "Grafana Cloud k6": "/vendor-logos/grafana.svg",
  "Uptime Kuma": "/vendor-logos/uptime-kuma.svg",
  Gatus: "/vendor-logos/gatus.svg",
  BrowserStack: "/vendor-logos/browserstack.svg",
  OpenStatus: "/vendor-logos/openstatus.png",
  UptimeRobot: "/vendor-logos/uptimerobot.png",
};

/** A vendor's logo on a white tile, or its initial when there is no logo. */
export function VendorTile({ name, className = "size-10 text-base" }: { name: string; className?: string }) {
  const logo = VENDOR_LOGO[name];
  if (name.startsWith("Playwright")) {
    return (
      <span aria-hidden="true" className={`${TILE} ${className}`}>
        <PlaywrightMark className={LOGO} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`${TILE} ${logo ? "" : "font-semibold text-black/60"} ${className}`}
    >
      {logo ? <Image unoptimized src={logo} alt="" width={24} height={24} className={LOGO} /> : name.charAt(0)}
    </span>
  );
}
