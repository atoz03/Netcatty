import React from "react";
import { useI18n } from "../../../../application/i18n/I18nProvider";
import { useFleetSettingsState } from "../../../../application/state/fleetSettings";
import { SettingCard, SettingRow, Toggle } from "../../../settings/settings-ui";

/** Catty (in-app agents) Fleet Mode toggle for Settings → AI → Safety. */
export const CattyFleetModeCard: React.FC = () => {
  const { t } = useI18n();
  const { policy, setCattyFleetMode } = useFleetSettingsState();
  return (
    <SettingCard divided>
      <SettingRow
        label={t("ai.safety.cattyFleet")}
        description={t("ai.safety.cattyFleet.description")}
      >
        <Toggle
          checked={policy.cattyFleetMode}
          onChange={setCattyFleetMode}
          ariaLabel={t("ai.safety.cattyFleet")}
        />
      </SettingRow>
      {policy.cattyFleetMode ? (
        <p role="note" className="py-3 text-xs leading-5 text-amber-600 dark:text-amber-400" data-testid="catty-fleet-warning">
          {t("ai.safety.cattyFleet.warning")}
        </p>
      ) : null}
    </SettingCard>
  );
};
