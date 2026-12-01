import React, { useCallback, useEffect, useRef, useState } from "react";
import { Plus, RefreshCw, X } from "lucide-react";
import { useI18n } from "../../../../application/i18n/I18nProvider";
import {
  EXTERNAL_MCP_PERMISSION_MODES,
  normalizeFleetCommandBlocklist,
  useFleetSettingsState,
  validateFleetBlocklistPattern,
  whenFleetPolicyPushed,
  type ExternalMcpPermissionMode,
  type FleetAuditEntry,
} from "../../../../application/state/fleetSettings";
import { cn } from "../../../../lib/utils";
import { Button } from "../../../ui/button";
import { Select, SettingCard, SettingRow, Toggle } from "../../../settings/settings-ui";
import { ToolSettingsDialog } from "./ToolSettingsDialog";
import { getBridge } from "./types";

const PERMISSION_MODE_LABEL_KEYS: Record<ExternalMcpPermissionMode, string> = {
  inherit: "ai.externalMcp.permissionMode.inherit",
  observer: "ai.safety.permissionMode.observer",
  confirm: "ai.safety.permissionMode.confirm",
  auto: "ai.safety.permissionMode.auto",
};

const AUDIT_SCOPE_LABEL_KEYS: Record<FleetAuditEntry["scope"], string> = {
  external: "ai.externalMcp.fleet.scope.external",
  catty: "ai.externalMcp.fleet.scope.catty",
  all: "ai.externalMcp.fleet.scope.all",
};

const AUDIT_DISPLAY_LIMIT = 50;

/** Calls `onChanged` after the main process has the new policy, so status reflects it. */
function useNotifyAfterPush(onChanged?: () => void) {
  return useCallback(() => {
    if (!onChanged) return;
    void whenFleetPolicyPushed().then(() => onChanged());
  }, [onChanged]);
}

/** External MCP write permission override (inherit | observer | confirm | auto). */
export const ExternalMcpPermissionModeSelect: React.FC<{ onChanged?: () => void }> = ({ onChanged }) => {
  const { t } = useI18n();
  const { policy, setExternalPermissionMode } = useFleetSettingsState();
  const notify = useNotifyAfterPush(onChanged);
  return (
    <Select
      value={policy.externalPermissionMode}
      options={EXTERNAL_MCP_PERMISSION_MODES.map((mode) => ({
        value: mode,
        label: t(PERMISSION_MODE_LABEL_KEYS[mode]),
      }))}
      onChange={(value) => {
        setExternalPermissionMode(value as ExternalMcpPermissionMode);
        notify();
      }}
      className="w-60"
    />
  );
};

/**
 * Draft editor for the fleet blocklist. Rows are edited locally; only trimmed,
 * unique, compiling patterns are saved, so a half-typed regex never disappears.
 */
export const FleetBlocklistEditor: React.FC<{
  patterns: string[];
  onChange: (next: string[]) => void;
  onReset: () => void;
}> = ({ patterns, onChange, onReset }) => {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string[]>(patterns);
  const committedKey = useRef(patterns.join("\n"));

  useEffect(() => {
    const key = patterns.join("\n");
    if (key === committedKey.current) return;
    committedKey.current = key;
    setDraft(patterns);
  }, [patterns]);

  const commit = useCallback((next: string[]) => {
    setDraft(next);
    const valid = normalizeFleetCommandBlocklist(next);
    committedKey.current = valid.join("\n");
    onChange(valid);
  }, [onChange]);

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs text-muted-foreground leading-5">
          {t("ai.externalMcp.fleet.blocklist.description")}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="shrink-0 text-xs"
          onClick={() => {
            committedKey.current = "";
            onReset();
          }}
        >
          {t("ai.safety.blocklist.reset")}
        </Button>
      </div>
      <div className="space-y-1.5" data-testid="fleet-blocklist-rows">
        {draft.map((pattern, idx) => {
          const error = pattern.trim() ? validateFleetBlocklistPattern(pattern) : null;
          return (
            <div key={idx} className="space-y-0.5">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={pattern}
                  aria-label={t("ai.externalMcp.fleet.blocklist.pattern", { index: String(idx + 1) })}
                  aria-invalid={error ? true : undefined}
                  onChange={(event) => {
                    const next = [...draft];
                    next[idx] = event.currentTarget.value;
                    commit(next);
                  }}
                  className={cn(
                    "flex-1 h-8 rounded-md border bg-background px-3 text-xs font-mono focus-visible:outline-none focus-visible:ring-1",
                    error ? "border-destructive focus-visible:ring-destructive" : "border-input focus-visible:ring-ring",
                  )}
                  placeholder={t("ai.safety.blocklist.placeholder")}
                />
                <button
                  type="button"
                  aria-label={t("ai.externalMcp.fleet.blocklist.remove", { index: String(idx + 1) })}
                  onClick={() => commit(draft.filter((_, i) => i !== idx))}
                  className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
                >
                  <X size={14} />
                </button>
              </div>
              {error ? <p className="text-[11px] text-destructive pl-1">{error}</p> : null}
            </div>
          );
        })}
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="text-xs"
        onClick={() => setDraft([...draft, ""])}
      >
        <Plus size={14} className="mr-1" />
        {t("ai.safety.blocklist.add")}
      </Button>
    </div>
  );
};

type AuditState = {
  loading: boolean;
  error: string | null;
  totalOperations: number;
  entries: FleetAuditEntry[];
};

function formatAuditTime(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toLocaleTimeString();
}

/** Recent fleet operations from the main-process audit ring (no secrets). */
export const FleetAuditList: React.FC<{ active: boolean }> = ({ active }) => {
  const { t } = useI18n();
  const [state, setState] = useState<AuditState>({ loading: false, error: null, totalOperations: 0, entries: [] });
  const generation = useRef(0);

  const load = useCallback(async () => {
    const current = ++generation.current;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const result = await getBridge()?.aiMcpGetFleetAudit?.(AUDIT_DISPLAY_LIMIT);
      if (current !== generation.current) return;
      if (!result?.ok) {
        setState((prev) => ({ ...prev, loading: false, error: result?.error || t("ai.externalMcp.fleet.unavailable") }));
        return;
      }
      setState({
        loading: false,
        error: null,
        totalOperations: result.totalOperations ?? 0,
        entries: Array.isArray(result.entries) ? result.entries : [],
      });
    } catch (error) {
      if (current !== generation.current) return;
      setState((prev) => ({ ...prev, loading: false, error: error instanceof Error ? error.message : String(error) }));
    }
  }, [t]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground" role="status">
          {t("ai.externalMcp.fleet.audit.total", { count: String(state.totalOperations) })}
        </p>
        <Button type="button" variant="ghost" size="sm" className="text-xs" disabled={state.loading} onClick={() => void load()}>
          <RefreshCw size={13} className={cn("mr-1", state.loading && "animate-spin")} />
          {t("ai.externalMcp.fleet.audit.refresh")}
        </Button>
      </div>
      {state.error ? (
        <p role="alert" className="text-xs text-destructive">
          {t("ai.externalMcp.fleet.audit.loadFailed", { error: state.error })}
        </p>
      ) : null}
      {state.entries.length === 0 && !state.error ? (
        <p className="text-xs text-muted-foreground">{t("ai.externalMcp.fleet.audit.empty")}</p>
      ) : (
        <ul className="space-y-1.5" data-testid="fleet-audit-entries">
          {state.entries.map((entry, idx) => {
            const detail = entry.command || entry.path || entry.reason || "";
            return (
              <li key={`${entry.at}-${idx}`} className="rounded-md border border-border/60 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-muted-foreground tabular-nums">{formatAuditTime(entry.at)}</span>
                  <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px]">
                    {t(AUDIT_SCOPE_LABEL_KEYS[entry.scope] ?? AUDIT_SCOPE_LABEL_KEYS.all)}
                  </span>
                  <span className="font-mono">{entry.action ? `${entry.tool} ${entry.action}` : entry.tool}</span>
                  {typeof entry.hostCount === "number" ? (
                    <span className="text-muted-foreground">
                      {t("ai.externalMcp.fleet.audit.hosts", { count: String(entry.hostCount) })}
                    </span>
                  ) : null}
                  {entry.sudo ? <span className="text-amber-600 dark:text-amber-400">sudo</span> : null}
                  {entry.outcome ? <span className="font-mono text-muted-foreground">{entry.outcome}</span> : null}
                </div>
                {detail ? <div className="mt-1 truncate font-mono text-muted-foreground" title={detail}>{detail}</div> : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

type StopMessage = { tone: "ok" | "error"; text: string };

/** External MCP Fleet Mode, the fleet blocklist, and the fleet activity log + kill switch. */
export const ExternalMcpFleetSection: React.FC<{ onPolicyChanged?: () => void }> = ({ onPolicyChanged }) => {
  const { t } = useI18n();
  const { policy, setExternalFleetMode, setFleetCommandBlocklist, resetFleetCommandBlocklist } = useFleetSettingsState();
  const notify = useNotifyAfterPush(onPolicyChanged);
  const [auditOpen, setAuditOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopMessage, setStopMessage] = useState<StopMessage | null>(null);

  const stopAll = useCallback(async () => {
    setStopping(true);
    setStopMessage(null);
    try {
      const cancel = getBridge()?.aiMcpCancelFleetOperations;
      if (!cancel) throw new Error(t("ai.externalMcp.fleet.unavailable"));
      const result = await cancel();
      if (!result?.ok) {
        setStopMessage({ tone: "error", text: t("ai.externalMcp.fleet.stopAll.failed", { error: result?.error || "" }) });
        return;
      }
      setStopMessage({
        tone: "ok",
        text: t("ai.externalMcp.fleet.stopAll.done", {
          jobs: String(result.cancelledJobs ?? 0),
          requests: String(result.cancelledRequests ?? 0),
        }),
      });
    } catch (error) {
      setStopMessage({
        tone: "error",
        text: t("ai.externalMcp.fleet.stopAll.failed", { error: error instanceof Error ? error.message : String(error) }),
      });
    } finally {
      setStopping(false);
    }
  }, [t]);

  return (
    <SettingCard divided>
      <SettingRow
        label={t("ai.externalMcp.fleet.title")}
        description={t("ai.externalMcp.fleet.description")}
      >
        <Toggle
          checked={policy.externalFleetMode}
          onChange={(next) => {
            setExternalFleetMode(next);
            notify();
          }}
          ariaLabel={t("ai.externalMcp.fleet.title")}
        />
      </SettingRow>
      {policy.externalFleetMode ? (
        <p role="note" className="py-3 text-xs leading-5 text-amber-600 dark:text-amber-400" data-testid="external-mcp-fleet-warning">
          {t("ai.externalMcp.fleet.warning")}
        </p>
      ) : null}
      <SettingRow
        label={t("ai.externalMcp.fleet.blocklist")}
        description={t("ai.externalMcp.fleet.blocklist.count", { count: String(policy.fleetCommandBlocklist.length) })}
      >
        <ToolSettingsDialog
          title={t("ai.externalMcp.fleet.blocklist")}
          triggerLabel={t("ai.externalMcp.fleet.blocklist.configure")}
          immediate
        >
          <FleetBlocklistEditor
            patterns={policy.fleetCommandBlocklist}
            onChange={setFleetCommandBlocklist}
            onReset={resetFleetCommandBlocklist}
          />
        </ToolSettingsDialog>
      </SettingRow>
      <SettingRow
        label={t("ai.externalMcp.fleet.audit")}
        description={t("ai.externalMcp.fleet.audit.description")}
      >
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={stopping}
            onClick={() => void stopAll()}
          >
            {t("ai.externalMcp.fleet.stopAll")}
          </Button>
          <ToolSettingsDialog
            title={t("ai.externalMcp.fleet.audit")}
            triggerLabel={t("ai.externalMcp.fleet.audit.open")}
            open={auditOpen}
            onOpenChange={setAuditOpen}
          >
            <FleetAuditList active={auditOpen} />
          </ToolSettingsDialog>
        </div>
      </SettingRow>
      {stopMessage ? (
        <p
          role={stopMessage.tone === "error" ? "alert" : "status"}
          className={cn("py-2 text-xs", stopMessage.tone === "error" ? "text-destructive" : "text-muted-foreground")}
        >
          {stopMessage.text}
        </p>
      ) : null}
    </SettingCard>
  );
};
