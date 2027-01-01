"use client";

import { Analytics } from "@vercel/analytics/react";
import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useRef } from "react";
import { switchAnalyticsOff } from "@/lib/analytics";
import {
  filterVercelAnalyticsEvent,
  isSignInPath,
  shouldMountAnalytics,
  shouldReloadAnalyticsDocument,
} from "@/lib/exomem-hosted/privacy";

export function PrivacySafeAnalytics() {
  const pathname = usePathname();
  const analyticsEnabled = shouldMountAnalytics(pathname);
  const analyticsWasMountedRef = useRef(false);

  // Before the first frame of the sign-in page, and before its parts can send anything.
  useLayoutEffect(() => {
    if (isSignInPath(pathname)) switchAnalyticsOff();
  }, [pathname]);

  useEffect(() => {
    if (shouldReloadAnalyticsDocument(analyticsWasMountedRef.current, pathname)) {
      window.location.replace(window.location.href);
      return;
    }
    if (analyticsEnabled) analyticsWasMountedRef.current = true;
  }, [analyticsEnabled, pathname]);

  if (!analyticsEnabled) return null;
  return <Analytics beforeSend={filterVercelAnalyticsEvent} />;
}
