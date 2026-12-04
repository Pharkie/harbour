import { InstitutionsSection } from "./InstitutionsSection";
import { SettingsSubPage } from "./SectionNav";
import { usePeopleRail } from "./SectionRails";

// Institutions management as a People-section sub-page (was a Settings block).
export function InstitutionsPage() {
  const rail = usePeopleRail();
  return (
    <SettingsSubPage backTo="/" backLabel="People" title="Institutions" rail={rail} railFromLg>
      <InstitutionsSection />
    </SettingsSubPage>
  );
}
