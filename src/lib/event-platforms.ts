// Where an online event actually happens.
//
// This is a real property of the event, not something to infer. A platform
// implied by whether a link box is empty is invisible to whoever fills the
// form in, and it is the wrong way round: the office knows which platform they
// are on before they know whether a link is needed.
//
// ZOOM IS THE ONE HARBOUR INTEGRATES WITH. With Zoom credentials configured it
// creates the meeting through the API and registers every attendee for their own
// join link (services/event-zoom.ts). For the others it holds a link and sends
// it, which is all it can do. So the choice here changes what the form asks for,
// which is exactly why it should be a choice and not a guess.
//
// Client-safe (no db/env), per the shared-vocabulary rule in CLAUDE.md: the admin
// editor and the services both read this list.

export const ONLINE_PLATFORMS = ["zoom", "teams", "meet", "other"] as const;
export type OnlinePlatform = (typeof ONLINE_PLATFORMS)[number];

export const isOnlinePlatform = (s: string): s is OnlinePlatform => (ONLINE_PLATFORMS as readonly string[]).includes(s);

export const ONLINE_PLATFORM_LABEL: Record<OnlinePlatform, string> = {
  zoom: "Zoom",
  teams: "Microsoft Teams",
  meet: "Google Meet",
  other: "Somewhere else",
};

/** Harbour creates and hosts the meeting itself for this platform. Only Zoom —
 *  and only when Zoom is configured, which the caller checks separately. */
export const platformIsIntegrated = (p: OnlinePlatform | null): boolean => p === "zoom";

/** Does the office need to paste a join link for this event? Yes for everything
 *  except a Zoom meeting Harbour is going to create itself. */
export const needsJoinUrl = (p: OnlinePlatform | null, zoomLive: boolean): boolean => !(zoomLive && platformIsIntegrated(p));

/** How an event is attended: the only values `events.format` may hold. */
export const EVENT_FORMATS = ["online", "in_person", "hybrid"] as const;
export type EventFormat = (typeof EVENT_FORMATS)[number];

export const isEventFormat = (s: unknown): s is EventFormat => typeof s === "string" && (EVENT_FORMATS as readonly string[]).includes(s);
