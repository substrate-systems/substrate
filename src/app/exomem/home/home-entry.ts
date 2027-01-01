import { cache } from "react";
import {
  cloudCollectionsEnabled,
  cloudCollectionsReleased,
  cloudLibraryEnabled,
  cloudLibraryReleased,
} from "@/lib/exomem-hosted/cloud-library";
import { type HomeSession, homeSession } from "../_factors/home-session";

// The layout and the page must see the same recovery decision for this request.
export const homeEntry = cache(homeSession);

/** Library's pages exist for an account that has them; who is signed out is asked to sign in. */
export const libraryOpen = (session: HomeSession): boolean =>
  session.kind === "owner" ? cloudLibraryEnabled(session.tenantId) : cloudLibraryReleased();

/** The same for the pages of Collections and Plans. */
export const collectionsOpen = (session: HomeSession): boolean =>
  session.kind === "owner" ? cloudCollectionsEnabled(session.tenantId) : cloudCollectionsReleased();
