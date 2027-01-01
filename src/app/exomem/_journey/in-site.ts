import { createContext } from "react";

/**
 * True on a flow page that stands in the public site, whose ground and header stay while its pages
 * change ((site)/PublicSite.tsx). Every other flow page brings its own.
 */
export const InSite = createContext(false);
