import { cache } from "react";
import { homeSession } from "../_factors/home-session";

// The layout and the page must see the same recovery decision for this request.
export const homeEntry = cache(homeSession);
