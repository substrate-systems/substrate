"use client";

import { useLayoutEffect } from "react";
import { applyExomemTheme, followDeviceTheme } from "@/lib/exomem/theme";

/**
 * Applies the Evermatter theme on a page whose address does not name an Evermatter page: a wrong
 * address at the product site's root. It mounts after ExomemThemeScope, which goes by the address.
 */
export function WearTheme() {
  useLayoutEffect(() => {
    applyExomemTheme(document.documentElement);
    return followDeviceTheme(document.documentElement);
  }, []);
  return null;
}
