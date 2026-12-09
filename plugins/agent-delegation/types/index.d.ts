export type DelegationRole = {
  executor?: string;
  model?: string;
  effort?: string;
  transport?: string;
  purpose?: string;
  fallback?: string;
  startup?: string;
};

export type DelegationModel = {
  id: string;
  efforts?: string[];
};

export type DelegationCatalog = {
  executor: string;
  available: boolean;
  authMode?: string | null;
  error?: string | null;
  models?: DelegationModel[] | null;
};

export type DelegationCheck = {
  modelListed?: boolean | null;
  effortListed?: boolean | null;
} | null;

export type DelegationModelsResult = {
  roles?: Record<string, DelegationRole>;
  checks?: Record<string, DelegationCheck>;
  catalogs?: DelegationCatalog[];
  userConfigPath?: string;
  projectConfig?: string | null;
  warning?: string;
};

/** A role as edited in the draft; only executor/model/effort/fallback change. */
export type ModelDraft = DelegationRole;

/** All state behind the /models form in the AbovePrompt band. */
export type ModelsFormState = {
  editing: boolean;
  /** Resolved data root, handed to every runner call as AGENT_DELEGATION_DATA. */
  dataRoot: string;
  dataError: string;
  /** Catalog results, cached in the atom for the session. */
  catalogs: DelegationCatalog[];
  catalogError: string;
  catalogsLoading: boolean;
  /** Static facts from the --no-probe pass. */
  configPath: string;
  projectConfig: string | null;
  warning: string;
  /** Baseline roles, for change detection and Save. */
  roles: Record<string, DelegationRole>;
  /** The uncommitted copy the form edits. */
  draft: Record<string, DelegationRole>;
  /** Which role the sidebar has selected ('' when none); its body is drawn. */
  openRole: string;
  /** Active provider tab: 'all' or one executor name. */
  scope: string;
  filter: string;
  customMode: boolean;
  customId: string;
  newRoleMode: boolean;
  newRoleName: string;
  /** Status line text. */
  status: string;
};

/** One row of the live delegation-workers band. */
export type WorkerTaskView = {
  id: string;
  source?: 'native';
  role: string;
  model: string;
  effort: string;
  title: string;
  status: string;
  phase: string;
  /** Timestamp of the newest event in the task's events directory. */
  lastEventMs: number;
  startedMs: number;
  finishedMs: number;
  workspace: string;
  parentWorkspace?: string;
  lastActivity?: string;
  changedFiles?: string[];
  worktreeStatus?: string;
  worktreePath?: string;
  canInterrupt?: boolean;
  checks: { command?: string; exitCode?: number; timedOut?: boolean }[];
  passed: number;
  checkFailed: boolean;
  error: string;
  logFile: string;
};

/** Cached worker rows, elapsed reference and the open detail row. */
export type WorkersViewState = {
  openTaskId: string;
  tasks: WorkerTaskView[];
  nowMs: number;
  actionStatus?: string;
  actionBusy?: boolean;
};

declare module 'claude-code' {
  interface PluginState {
    'agent-delegation': { modelsForm: ModelsFormState; workersView: WorkersViewState };
  }
}
