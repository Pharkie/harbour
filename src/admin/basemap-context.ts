import { createContext } from "react";

import { DEFAULT_BASEMAP, type BasemapStyles } from "../lib/basemap";

/** The basemap the server chose for this page (AdminApp's `basemap` prop), for
 *  a map mounted deep in a record without threading it through every screen. */
export const BasemapContext = createContext<BasemapStyles>(DEFAULT_BASEMAP);
