import { callable } from "@decky/api";

import type {
  BackendStatus,
  InstalledTrainer,
  TrainerBindingIdentity,
  TrainerBindingRecord,
  TrainerBridgePreparation,
  TrainerDeckSettings,
  TrainerEntry,
  TrainerRuntimeSnapshot,
  TrainerVersionList,
  TrainerHealth,
} from "./types";

export const getBackendStatus = callable<[], BackendStatus>("backend_status");

export const trainerDiagnostics = callable<
  [appId: number, exportReport: boolean], { report: TrainerHealth; path: string }
>("trainer_diagnostics");

export const getSettings = callable<[], TrainerDeckSettings>("get_settings");

export const saveSettings = callable<
  [settings: TrainerDeckSettings],
  TrainerDeckSettings
>("save_settings");

export const listTrainerVersions = callable<
  [installationId: string, installationFolder: string], TrainerVersionList
>("list_trainer_versions");

export const downloadTrainerVersion = callable<
  [installationId: string, installationFolder: string, candidateId: string], InstalledTrainer
>("download_trainer_version");

export const downloadTrainer = callable<
  [entry: TrainerEntry],
  InstalledTrainer
>("download_trainer");

export const listInstalled = callable<[], InstalledTrainer[]>("list_installed");
export const librarySnapshot = callable<[], {
  installations: InstalledTrainer[];
  bindings: TrainerBindingRecord[];
}>("library_snapshot");

export const setBindingSuspended = callable<
  [appId: number, installationId: string, boundAt: string, suspended: boolean], InstalledTrainer
>("set_binding_suspended");

export const confirmTrainerBinding = callable<
  [appId: number, installationId: string, boundAt: string], InstalledTrainer
>("confirm_trainer_binding");

export const deleteInstallation = callable<
  [installationId: string, folder: string, forceBindings?: TrainerBindingIdentity[]],
  boolean
>("delete_installation");

export const getOptionFavorites = callable<
  [appId: number, trainerSha256: string],
  string[]
>("get_option_favorites");

export const setOptionFavorite = callable<
  [appId: number, trainerSha256: string, optionId: string, favorite: boolean],
  string[]
>("set_option_favorite");

export const getBinding = callable<
  [appId: number],
  InstalledTrainer | null
>("get_binding");

export const listBindings = callable<[], TrainerBindingRecord[]>("list_bindings");

export const bindTrainer = callable<
  [
    appId: number,
    installationId: string,
    managedLaunchExecutable: string,
    originalLaunchOptions: string | null,
    appliedLaunchOptions: string,
    displayName: string,
    targetType: "steam" | "shortcut",
    shortcutExe: string,
    launchOptionsField?: "app" | "shortcut",
    installationFolder?: string,
    pendingConfirmation?: boolean,
    deferActivation?: boolean,
  ],
  InstalledTrainer
>("bind_trainer");

export const unbindTrainer = callable<
  [appId: number, launchOptionsRestored: boolean],
  boolean
>(
  "unbind_trainer",
);

export const forgetTrainerBinding = callable<
  [appId: number, expectedInstallationId: string, expectedBoundAt: string],
  boolean
>("forget_trainer_binding");

export const prepareTrainerBridge = callable<
  [appId: number, installationId: string, installationFolder?: string, deferActivation?: boolean],
  TrainerBridgePreparation
>("prepare_trainer_bridge");

export const getChangedTrainerRuntime = callable<
  [appId: number, epoch: number, sessionId: string, revision: number],
  TrainerRuntimeSnapshot | null
>("get_changed_trainer_runtime");

export const getTrainerRuntime = callable<
  [appId: number],
  TrainerRuntimeSnapshot
>("get_trainer_runtime");

export const setTrainerOption = callable<
  [
    appId: number,
    sessionId: string,
    optionId: string,
    desired: boolean,
    expectedRevision: number,
  ],
  TrainerRuntimeSnapshot
>("set_trainer_option");

export const setTrainerOptionValue = callable<
  [
    appId: number,
    sessionId: string,
    optionId: string,
    value: string,
    expectedValue: string,
    expectedRevision: number,
    fromList?: boolean,
  ],
  TrainerRuntimeSnapshot
>("set_trainer_option_value");

export const invokeTrainerOption = callable<
  [
    appId: number,
    sessionId: string,
    optionId: string,
    expectedRevision: number,
  ],
  TrainerRuntimeSnapshot
>("invoke_trainer_option");
