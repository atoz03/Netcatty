import React, { useCallback, useEffect, useRef } from "react";
import type { PortForwardingRule } from "../../../domain/models";
import type {
  SyncAppliedPayload,
  SyncApplyContext,
  SyncPayload,
} from "../../../domain/sync";
import {
  buildCloudSyncPayload,
  prepareSyncPayloadApply,
  getEffectivePortForwardingRulesForSync,
  prepareLocalVaultPayloadApply,
  prepareRebasedPayloadApply,
  withLiveLocalPayloadReader,
  type PreparedRebasedPayloadApply,
} from "../../../application/syncPayload";
import { applyProtectedSyncPayload } from "../../../application/localVaultBackups";
import type { AiSessionSyncBaseline, SyncableVaultData } from "../../../application/syncPayload";
import { useI18n } from "../../../application/i18n/I18nProvider";
import { getEffectiveKnownHosts } from "../../../infrastructure/syncHelpers";
import { CloudSyncSettings } from "../../CloudSyncSettings";
import { SettingsTabContent } from "../settings-ui";

export default function SettingsSyncTab(props: {
  vault: SyncableVaultData;
  portForwardingRules: PortForwardingRule[];
  importDataFromString: (data: string) => void | Promise<void>;
  importPortForwardingRules: (rules: PortForwardingRule[]) => void;
  clearVaultData: () => void;
  onSettingsApplied?: () => void;
}) {
  const {
    vault,
    portForwardingRules,
    importDataFromString,
    importPortForwardingRules,
    clearVaultData,
    onSettingsApplied,
  } = props;
  const { t } = useI18n();

  const getEffectivePortForwardingRules = useCallback((): PortForwardingRule[] => {
    return getEffectivePortForwardingRulesForSync(portForwardingRules) ?? [];
  }, [portForwardingRules]);

  const onBuildPayload = useCallback((): Promise<SyncPayload> => {
    return buildCloudSyncPayload(vault, getEffectivePortForwardingRules());
  }, [vault, getEffectivePortForwardingRules]);

  // Appliers live for many renders but must read the newest vault when they
  // rebase an incoming payload, so they go through a ref rather than the
  // closure of the render that created them.
  const onBuildPayloadRef = useRef(onBuildPayload);
  useEffect(() => {
    onBuildPayloadRef.current = onBuildPayload;
  }, [onBuildPayload]);

  const onBuildLocalPayload = useCallback(async (): Promise<SyncPayload> => {
    const effectiveKnownHosts = getEffectiveKnownHosts(vault.knownHosts);
    const { buildLocalVaultPayloadAsync } = await import('../../../application/syncPayload');
    return buildLocalVaultPayloadAsync(
      { ...vault, knownHosts: effectiveKnownHosts ?? [] },
      getEffectivePortForwardingRules(),
    );
  }, [vault, getEffectivePortForwardingRules]);

  const onPrepareMigrationPayload = useCallback(
    (payload: SyncPayload, aiSessionBaseline?: AiSessionSyncBaseline) =>
      prepareSyncPayloadApply(payload, {
        importVaultData: importDataFromString,
        importPortForwardingRules,
        onSettingsApplied,
      }, { currentHosts: vault.hosts, aiSessionBaseline }),
    [importDataFromString, importPortForwardingRules, onSettingsApplied, vault.hosts],
  );

  // Settings-window appliers write the whole vault too, so they rebase the
  // incoming payload over edits made after the cycle captured its snapshot.
  // `onBuildPayload` is the same builder the captured payload came from.
  // This window's captured payload is always built by `onBuildPayload`, so the
  // freshness reader defaults to it when the caller does not supply one.
  const withFreshLocalReader = useCallback(
    (context: SyncApplyContext | undefined): SyncApplyContext | undefined =>
      withLiveLocalPayloadReader(context, () => onBuildPayloadRef.current()),
    [],
  );

  const onApplyPayload = useCallback(
    async (
      payload: SyncPayload,
      context?: SyncApplyContext,
    ): Promise<SyncAppliedPayload> => {
      let prepared: PreparedRebasedPayloadApply | null = null;
      await applyProtectedSyncPayload({
        buildPreApplyPayload: onBuildLocalPayload,
        prepareApply: async () => {
          prepared = await prepareRebasedPayloadApply(
            withFreshLocalReader(context),
            payload,
            onPrepareMigrationPayload,
          );
          return (prepared as PreparedRebasedPayloadApply).apply;
        },
        translateProtectiveBackupFailure: (message) =>
          t("cloudSync.localBackups.protectiveBackupFailed", { message }),
      });
      const applied = prepared ? (prepared as PreparedRebasedPayloadApply).appliedPayload() : payload;
      return applied !== payload ? applied : undefined;
    },
    [onPrepareMigrationPayload, onBuildLocalPayload, withFreshLocalReader, t],
  );

  const onApplyConvergentPayload = useCallback(
    async (
      payload: SyncPayload,
      commitReplica: () => Promise<void>,
      context?: SyncApplyContext,
    ): Promise<SyncAppliedPayload> => {
      let prepared: PreparedRebasedPayloadApply | null = null;
      await applyProtectedSyncPayload({
        buildPreApplyPayload: onBuildLocalPayload,
        prepareApply: async () => {
          prepared = await prepareRebasedPayloadApply(
            withFreshLocalReader(context),
            payload,
            async (toApply, aiSessionBaseline) => {
              const applyPreparedPayload = await onPrepareMigrationPayload(toApply, aiSessionBaseline);
              return async () => {
                await applyPreparedPayload();
                await commitReplica();
              };
            },
          );
          return (prepared as PreparedRebasedPayloadApply).apply;
        },
        translateProtectiveBackupFailure: (message) =>
          t("cloudSync.localBackups.protectiveBackupFailed", { message }),
      });
      const applied = prepared ? (prepared as PreparedRebasedPayloadApply).appliedPayload() : payload;
      return applied !== payload ? applied : undefined;
    },
    [onPrepareMigrationPayload, onBuildLocalPayload, withFreshLocalReader, t],
  );

  const onApplyLocalPayload = useCallback(
    (payload: SyncPayload) =>
      applyProtectedSyncPayload({
        buildPreApplyPayload: onBuildLocalPayload,
        prepareApply: () =>
          prepareLocalVaultPayloadApply(payload, {
            importVaultData: importDataFromString,
            importPortForwardingRules,
            onSettingsApplied,
          }),
        translateProtectiveBackupFailure: (message) =>
          t("cloudSync.localBackups.protectiveBackupFailed", { message }),
      }),
    [importDataFromString, importPortForwardingRules, onBuildLocalPayload, onSettingsApplied, t],
  );

  const clearAllLocalData = useCallback(() => {
    clearVaultData();
    importPortForwardingRules([]);
  }, [clearVaultData, importPortForwardingRules]);

  return (
    <SettingsTabContent value="sync">
      <CloudSyncSettings
        onBuildPayload={onBuildPayload}
        onBuildLocalPayload={onBuildLocalPayload}
        onPrepareMigrationPayload={onPrepareMigrationPayload}
        onApplyPayload={onApplyPayload}
        onApplyConvergentPayload={onApplyConvergentPayload}
        onApplyLocalPayload={onApplyLocalPayload}
        onClearLocalData={clearAllLocalData}
      />
    </SettingsTabContent>
  );
}
