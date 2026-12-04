# Setting and Access

**Setting is the parent question; Access is its in-person half.** Every surface
asks it that way: the two member forms, the public listing, and the Find a
therapist rail. "Online" lives in one place, Setting.

## What is stored

| | Column | Values |
|---|---|---|
| **Setting** | `members.settings`, a jsonb string array | `SETTING_OPTIONS`: `"In person"`, `"Online"` ([`src/lib/member-options.ts`](../src/lib/member-options.ts)) |
| **Access**, per address | `member_work_locations.access_features` | `ACCESS_OPTIONS`, eight building features ([`src/lib/directory-fields.ts`](../src/lib/directory-fields.ts)) |
| **Access**, own address | `members.home_access_features` | the same eight |

Access is true of a door, not of a person (§78), so each address carries its own
answer. The member-level value is the union across published addresses
(`accessAcrossLocations()`), computed at read time.

**"Online only" is not stored.** `isOnlineOnly()` derives it (offers Online, not
In person); an empty `settings` is not online-only. It is a tag on the public
listing and nothing else.

## Where each is asked

| | Onboarding wizard | Account profile | Admin |
|---|---|---|---|
| **Setting** | `listing-about`, one radio (`PracticeModeField`) | the same radio | the same radio (`admin/ListingFields.tsx`) |
| **Access** | `StepListingWhere.astro`, per address card | `PlaceList` cards under "Where you see clients in person" | the same cards, under "Where they see clients in person" on the listing page (`MemberWorkLocations.tsx`) |

Access is asked only of a member who sees people in person: `seesInPerson()`,
which reads an empty `settings` as both (`practiceSettingsFrom`). The wizard's
addresses step exists only for them; the profile and the admin draw the access
rows only for them. The admin reads the listing's Setting as it stands on
screen, so ticking In person there brings the rows.

**Staff set access through the address routes** (`/api/members/[id]/work-locations`):
`accessFeatures` on a work address's POST and PATCH, `homeAccessFeatures` on the
collection's PATCH. A home address's ticks save as pressed; a work address's
with its card. Each write is audited as "Profile edited" (`auditAddressEdit`).

`setting` is also a field of a supervision arrangement
(`api/account/accreditation.ts`). Unrelated; it will mislead a grep.

## The Find a therapist rail

Setting is one group: **In person** first, then **Online** (given order, not
count order, so the group beneath does not move). **Access** is a dependent group
drawn inside it, beneath "In person", indented, with the member forms' word for
its legend.

- **It appears only while In person is ticked.** CSS (`:has()` in
  `FacetGroup.astro`) hides it otherwise, so it appears the moment the box is
  ticked with JavaScript or without. A browser without `:has()` shows it
  throughout.
- **Its ticks count only beside In person**, and only `ACCESS_OPTIONS` count.
  `accessInEffect()` drops the rest, so an old link's "Online only" filters
  nothing; the page and the service both ask it, so the rail draws them
  unticked and "Clear N" counts what filters.
- **It narrows In person and nothing else.** In person + Step-free + Online
  gives the step-free in-person members and every online one (`settingsOf` in
  `facetDirectory`).
- **Counts.** An Access count is "in-person members with this feature", over
  every other group but Setting. In person's count is narrowed by the Access
  ticks; Online's is not. Ticking an option under In person returns the number
  it showed (`tests/unit/directory.service.test.ts`).
- **An online-only member's old access answer counts for nothing**: the facet
  reads access only from members whose `settings` include In person.

Setting shows once an option reaches `MIN_FACET_COVERAGE` (5); Access, inside
it, at 1, with Languages and the other two §78 groups. If Setting does not
render, neither does Access: a member with an empty `settings` is not "In person"
to the rail, so their access answers are not reachable from it. The forms write
`settings` on every save of the radio, so that member is rare.
