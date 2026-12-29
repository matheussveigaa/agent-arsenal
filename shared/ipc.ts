import type { AgentSession } from '../src/features/orchestrator/agents';
import type { CliDiagnostic } from '../src/features/orchestrator/cli-diagnostics';
import type { GitOriginalResult, WorkspaceDirResult, WorkspaceEntry, WorkspaceFileResult } from '../src/features/code-viewer/code-viewer';
import type { AgentArchive, ContextMemory, ContextSummary, MemoryAction, TrashItem } from '../src/features/contexts/contexts';
import type { ChatSkillRef, ComposerDraft, Conversation, ConversationPreview, SessionActivity } from '../src/features/orchestrator/orchestrator';
import type { ProviderLimit } from '../src/features/orchestrator/conversation-usage';
import type { ProjectItem } from '../src/features/projects/projects';
import type { HarnessModel, SessionModel } from '../src/features/orchestrator/session-models';
import type { SpecProject } from '../src/features/specifications/specifications';
import type { Workflow } from '../src/features/workflows/workflows';

export type ProviderId = 'claude' | 'codex' | 'antigravity';

export interface ProviderMetadata {
  id: ProviderId;
  displayName: string;
  cli: string;
  mcpCommand: string;
  mcpDocs: string;
}

export interface Harness {
  id: string;
  name: string;
  path: string | null;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  category: string;
  scope: string;
  usable: boolean;
  repository?: string;
}

export interface Snapshot {
  project: string | null;
  harnesses: Harness[];
  skills: Skill[];
  openspecPath: string | null;
  projects: ProjectItem[];
  hiddenTerminals: string[];
  selection: { contextId?: string; agentId?: string };
}

export interface TelegramUser {
  id: number;
  username: string;
  name: string;
  pairedAt: string;
}

export interface TelegramBotStatus {
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  botUsername: string;
  error: string;
}

export interface TelegramState {
  enabled: boolean;
  hasToken: boolean;
  tokenPreview: string;
  allowedUsers: TelegramUser[];
  defaultDriver: string;
  forumChatId: number | null;
  forumChatTitle: string;
  autoTopics: boolean;
  pairCode: { code: string; expiresAt: number } | null;
  status: TelegramBotStatus;
}

export interface TelegramConfigPatch {
  enabled?: boolean;
  token?: string;
  clearToken?: boolean;
  defaultDriver?: string;
  forumChatId?: number | null;
  forumChatTitle?: string;
  autoTopics?: boolean;
}

export interface TelemetryProcessInfo {
  pid: number;
  type: string;
  name?: string;
  memoryBytes: number;
  peakMemoryBytes?: number;
  privateBytes?: number;
  cpuPercent: number;
}

export interface TelemetryActiveSession {
  id: string;
  driver: string;
  providerName: string;
  mode: string;
  integrated: boolean;
  project: string;
  contextId: string;
  task: string;
  running: boolean;
  bufferBytes: number;
  childPids: number[];
  childMemoryBytes: number | null;
  tokens: number;
}

export interface TelemetryMemory {
  collectedAt: number;
  appTotalBytes: number;
  childProcessesBytes: number;
  combinedAppBytes: number;
  mainHeapUsedBytes: number;
  mainHeapTotalBytes: number;
  mainRssBytes: number;
  systemTotalBytes: number;
  systemFreeBytes: number;
  systemUsedBytes: number;
  appSharePercent: number;
  cpuCount: number;
  uptimeSeconds: number;
  processes: TelemetryProcessInfo[];
  activeSessions: TelemetryActiveSession[];
}

export interface TelemetryModelUsage {
  model: string;
  tokens: number;
  sessions: number;
}

export interface TelemetryProjectUsage {
  projectKey: string;
  projectName: string;
  projectPath: string | null;
  tokens: number;
  sessions: number;
}

export interface TelemetryProviderUsage {
  id: string;
  displayName: string;
  cli: string;
  available: boolean;
  /** true enquanto a detecção do CLI ainda não terminou (primeira abertura). */
  detecting?: boolean;
  binaryPath: string | null;
  totalTokens: number;
  activeTokens: number;
  archivedTokens: number;
  totalSessions: number;
  activeSessions: number;
  orchestratorSessions: number;
  subagentSessions: number;
  lastUsedAt: string | null;
  models: TelemetryModelUsage[];
  byProject: TelemetryProjectUsage[];
  limits: ProviderLimit[];
  canProbeLimits: boolean;
  limitQueryFailed: boolean;
}

export interface TelemetryStorageEntry {
  id: string;
  label: string;
  description: string;
  path: string;
  kind: 'directory' | 'file';
  exists: boolean;
  sizeBytes: number;
  fileCount: number;
  openable: boolean;
}

export interface TelemetryProjectStorage {
  storageKey: string;
  projectName: string;
  projectPath: string | null;
  storagePath: string;
  isSelected: boolean;
  isCataloged: boolean;
  sizeBytes: number;
  fileCount: number;
  contextsCount: number;
  sessionsCount: number;
  handoffsCount: number;
  trashSizeBytes: number;
  trashCount: number;
}

export interface TelemetryDisk {
  userDataPath: string;
  contextMemoryPath: string;
  currentProjectPath: string | null;
  currentProjectMemoryPath: string | null;
  personalSkillsPath: string;
  totalUserDataBytes: number;
  totalUserDataFiles: number;
  contextMemoryBytes: number;
  appConfigBytes: number;
  githubSkillsBytes: number;
  electronCacheBytes: number;
  personalSkillsBytes: number;
  locations: TelemetryStorageEntry[];
  projects: TelemetryProjectStorage[];
}

// pending: sem dados ainda · scanning: dados antigos, atualizando em background · fresh: atualizado.
export type TelemetryScanState = 'pending' | 'scanning' | 'fresh';

export interface TelemetrySnapshot {
  scan: { state: TelemetryScanState; scannedAt: number | null };
  collectedAt: number;
  memory: TelemetryMemory;
  providers: TelemetryProviderUsage[];
  totalTokensAllProviders: number;
  totalSessionsAllProviders: number;
  disk: TelemetryDisk;
}

export interface PlanBlock {
  id: string;
  documentId: string;
  kind: 'heading' | 'paragraph' | 'list' | 'code' | 'blockquote' | 'table';
  section: string;
  label: string;
  lineStart: number;
  lineEnd: number;
  content: string;
}

export interface PlanTask {
  id: string;
  documentId: string;
  blockId: string;
  section: string;
  title: string;
  checkedInFile: boolean;
  line: number;
}

export interface PlanDocument {
  id: string;
  name: string;
  relativePath?: string;
  content: string;
  blocks: PlanBlock[];
  tasks: PlanTask[];
}

export interface PlanComment {
  id: string;
  documentId: string;
  documentName: string;
  blockId: string;
  section: string;
  blockLabel: string;
  lineStart: number;
  lineEnd: number;
  quote: string;
  text: string;
  createdAt: string;
}

export type PlanTaskStatus = 'approved' | 'pending' | 'rejected';

export interface PlanSkillReview {
  id: string;
  skillId: string;
  skillScope: string;
  skillName: string;
  provider: string;
  providerName: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: string;
  completedAt?: string;
  content: string;
  error?: string;
  includeInRevision: boolean;
}

export interface PlanReviewHistoryEntry {
  revision: number;
  decision: 'approved' | 'changes-requested' | 'cancelled';
  decidedAt: string;
  decidedBy: 'desktop' | 'telegram';
  commentCount: number;
  approvedTasks: number;
  totalTasks: number;
}

export interface PlanOpenSpecChange {
  projectDir: string;
  changeName: string;
  relativePath?: string;
  newestMtime?: number;
}

export interface PlanReview {
  id: string;
  status: 'pending' | 'approved' | 'changes-requested' | 'cancelled';
  source: 'chat' | 'openspec' | 'workflow';
  title: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
  decidedBy?: 'desktop' | 'telegram';
  openspecChange?: PlanOpenSpecChange;
  openspecChanges?: (PlanOpenSpecChange & { relativePath: string })[];
  firstOpenSpec?: string;
  workflowRunId?: string;
  workflowStepId?: string;
  workflowStepName?: string;
  defaultReviewSkill?: { id: string; scope: string };
  documents: PlanDocument[];
  comments: PlanComment[];
  taskApprovals: Record<string, PlanTaskStatus>;
  generalNote: string;
  skillReviews?: PlanSkillReview[];
  history: PlanReviewHistoryEntry[];
}

export type PlanReviewOpenPayload = {
  source?: 'chat' | 'openspec' | 'workflow';
  title?: string;
  markdown?: string;
  changeName?: string;
  workflowRunId?: string;
  workflowStepId?: string;
  workflowStepName?: string;
  planSource?: 'openspec' | 'markdown';
};

export type PlanReviewUpdateAction =
  | { type: 'add-comment'; documentId: string; blockId: string; quote?: string; text: string }
  | { type: 'remove-comment'; commentId: string }
  | { type: 'set-task'; taskId: string; status: PlanTaskStatus }
  | { type: 'set-all-tasks'; status: PlanTaskStatus }
  | { type: 'set-note'; note: string }
  | { type: 'toggle-skill-review'; reviewId: string; include: boolean }
  | { type: 'remove-skill-review'; reviewId: string }
  | { type: 'reload-openspec' };

export interface PlanReviewDecisionResult {
  review: PlanReview;
  prompt?: string;
  dispatched: boolean;
}

export type McpTransport = 'http' | 'sse' | 'stdio';
export type McpScope = 'global' | 'project';
export type McpProviderSyncState = 'synced' | 'out_of_sync' | 'disabled' | 'error' | 'unavailable' | 'unsupported';

export interface McpKeyValueEntry {
  key: string;
  value: string;
  secret: boolean;
  hasValue?: boolean;
  preview?: string;
  keepExisting?: boolean;
}

export interface McpProviderStatus {
  state: McpProviderSyncState;
  syncedAt?: string;
  error?: string;
  warnings?: string[];
  commandPreview?: string;
}

export interface McpServer {
  id: string;
  name: string;
  transport: McpTransport;
  enabled: boolean;
  scope: McpScope;
  projectPath: string | null;
  url: string;
  command: string;
  args: string[];
  headers: McpKeyValueEntry[];
  env: McpKeyValueEntry[];
  providerStatus: Record<string, McpProviderStatus>;
  createdAt: string;
  updatedAt: string;
}

export interface McpProviderInfo {
  id: string;
  displayName: string;
  cli: string;
  available: boolean;
  path: string | null;
}

export interface McpManagerState {
  servers: McpServer[];
  providers: McpProviderInfo[];
  encryptionAvailable: boolean;
}

export interface McpServerInput {
  id?: string;
  name: string;
  transport: McpTransport;
  enabled?: boolean;
  scope: McpScope;
  projectPath?: string | null;
  url?: string;
  command?: string;
  args?: string[] | string;
  headers?: McpKeyValueEntry[];
  env?: McpKeyValueEntry[];
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpTestResult {
  ok: boolean;
  latencyMs: number;
  protocolVersion?: string;
  serverInfo?: { name: string; version: string } | null;
  tools: McpToolInfo[];
  error?: string;
}

export interface McpDiscoveredServer {
  name: string;
  transport: McpTransport;
  url: string;
  command: string;
  args: string[];
  headers: McpKeyValueEntry[];
  env: McpKeyValueEntry[];
  scope: McpScope;
  sources: string[];
  alreadyManaged: boolean;
}

export interface McpDiscoverResult {
  discovered: McpDiscoveredServer[];
  providerErrors: Record<string, string>;
}

export type CronSchedule =
  | { kind: 'cron'; expression: string }
  | { kind: 'interval'; intervalSeconds: number }
  | { kind: 'once'; runAt: string; delaySeconds?: number };

export interface CronRun {
  id: string;
  sessionId?: string;
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'succeeded' | 'failed' | 'canceled';
  exitCode?: number;
  summary?: string;
  error?: string;
}

export interface CronJob {
  id: string;
  parentId: string;
  project: string;
  contextId: string;
  name: string;
  task: string;
  context: string;
  schedule: CronSchedule;
  scheduleLabel: string;
  status: 'active' | 'paused' | 'completed' | 'canceled';
  running: boolean;
  activeRunId?: string;
  activeSessionId?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: 'orchestrator' | 'user' | 'telegram';
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: 'succeeded' | 'failed' | 'canceled';
  runCount: number;
  skippedCount: number;
  maxRuns?: number;
  runs: CronRun[];
}

export interface CronCreateInput {
  name?: string;
  task: string;
  context?: string;
  scheduleType: 'cron' | 'interval' | 'once';
  cronExpression?: string;
  intervalSeconds?: number;
  delaySeconds?: number;
  runAt?: string;
  maxRuns?: number;
  createdBy?: 'orchestrator' | 'user' | 'telegram';
}

export interface CronLifecycleEvent {
  type: 'created' | 'started' | 'completed' | 'failed' | 'skipped' | 'paused' | 'resumed' | 'canceled';
  job: CronJob;
  run?: CronRun;
  manual?: boolean;
  reason?: string;
}

export interface ArsenalEvent {
  type: string;
  id?: string;
  parentId?: string;
  project?: string;
  contextId?: string;
  data?: string;
  text?: string;
  exitCode?: number;
  activity?: SessionActivity;
  preview?: ConversationPreview;
  session?: AgentSession;
  provider?: Pick<AgentSession, 'driver' | 'name' | 'model' | 'effort' | 'nativeResume'>;
  status?: TelegramBotStatus;
  planReview?: PlanReview | null;
  updater?: UpdaterState;
  cronEvent?: CronLifecycleEvent;
  shell?: ShellSession;
  queue?: SubagentQueueState;
}

export interface ShellProfile {
  id: string;
  name: string;
  command: string;
  args: string[];
  default: boolean;
}

export interface ShellSession {
  id: string;
  title: string;
  profileId: string;
  profileName: string;
  command: string;
  cwd: string;
  project: string;
  createdAt: string;
  exited: boolean;
  exitCode?: number;
}

export interface ShellCreateOptions {
  project?: string;
  cwd?: string;
  profileId?: string;
  title?: string;
  cols?: number;
  rows?: number;
}

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error';

export interface UpdaterReleaseAsset {
  name: string;
  downloadUrl: string;
  size: number;
  kind: 'windows-nsis' | 'linux-run' | 'linux-appimage';
}

export interface UpdaterProgress {
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
}

export interface UpdaterState {
  status: UpdaterStatus;
  currentVersion: string;
  availableVersion: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  asset: UpdaterReleaseAsset | null;
  downloadedFilePath: string | null;
  progress: UpdaterProgress | null;
  error: string | null;
  lastCheckedAt: string | null;
  supported: boolean;
  installMode: 'windows-nsis' | 'linux-run' | 'linux-appimage' | 'unsupported';
}

export type CavemanMode = 'off' | 'lite' | 'full' | 'ultra';

export interface TurnCheckpointSkipped {
  secrets: number;
  tooLarge: number;
  outsideRoot: number;
}

export type TurnCheckpointAction = 'create' | 'modify' | 'delete';
export type TurnCheckpointConflict = 'modified-after-turn' | 'created-after-turn' | 'deleted-after-turn' | null;

export interface TurnCheckpointSummary {
  id: string;
  kind: 'turn' | 'pre-restore';
  phase: 'before' | 'after' | 'pre-restore';
  turnId?: string;
  label?: string;
  createdAt: string;
  isBaseline?: boolean;
  skipped: TurnCheckpointSkipped;
}

export interface TurnCheckpointListResult {
  workingDirectory: string;
  exists: boolean;
  isGitRepo: boolean;
  checkpoints: TurnCheckpointSummary[];
}

export interface TurnCheckpointDiffFile {
  path: string;
  action: TurnCheckpointAction;
  conflict: TurnCheckpointConflict;
  binary: boolean;
  diff: string;
  added: number;
  removed: number;
  truncated?: boolean;
}

export interface TurnCheckpointPreview {
  checkpoint: TurnCheckpointSummary;
  workingDirectory: string;
  isGitRepo: boolean;
  hasWorkflow: boolean;
  stateToken: string;
  files: TurnCheckpointDiffFile[];
  skipped: TurnCheckpointSkipped;
  counts: {
    total: number;
    create: number;
    modify: number;
    delete: number;
    conflicts: number;
  };
}

export interface TurnCheckpointRestoreOptions {
  stateToken: string;
  includePaths?: string[];
}

export interface TurnCheckpointRestoreResult {
  checkpointId: string;
  targetCheckpointId: string;
  appliedCount: number;
  appliedPaths: string[];
  skipped: TurnCheckpointSkipped;
  isGitRepo: boolean;
}

export type ConversationGit = {
  branch?: string;
  detached?: string;
  headSha?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  pullRequests?: { number: number; url: string }[];
} & Partial<GithubPrSummary>;

export type GithubAccessState = 'ok' | 'gh_missing' | 'unauthenticated' | 'forbidden' |
  'not_found_or_private' | 'rate_limited' | 'network_error' | 'not_github_repo' | 'detached_head';
export type GithubCiState = 'passing' | 'pending' | 'failing' | 'neutral' | 'none' | 'access_error' | 'unavailable';
export type GithubPull = { repository: string; number: number; title: string; url: string;
  headSha?: string; headBranch: string; headRepository?: string; baseBranch: string };
export type GithubPrSummary = {
  accessState: GithubAccessState;
  accessMessage?: string;
  repository?: string;
  source?: string;
  baseBranch?: string;
  headBranch?: string;
  permissions?: { pull: boolean; push: boolean; archived: boolean };
  pull?: GithubPull;
  creationBlock?: string;
  pushBlock?: string;
  remoteHeadSha?: string;
  remoteAhead?: number;
  remoteBehind?: number;
  remoteDiverged?: boolean;
  unpublished?: boolean;
  needsPush?: boolean;
  outdated?: boolean;
  ciState: GithubCiState;
  checksState: 'ok' | 'access_denied' | 'unavailable';
  checksAccessError?: string;
  externalPrAvailable?: boolean;
};
export type GithubCheck = { id: string; name: string; status: string;
  state: 'passing' | 'pending' | 'failing' | 'neutral'; summary?: string; detail?: string; url?: string };
export type GithubComment = { id: string; kind: 'inline' | 'review' | 'issue'; author: string;
  body: string; createdAt?: string; url?: string; path?: string; line?: number | null;
  originalLine?: number | null; threadId?: string; diffHunk?: string; resolved?: boolean };
export type GithubPrDetails = ConversationGit & GithubPrSummary & {
  checks: GithubCheck[]; comments: GithubComment[]; commentsAccessError?: string;
};
export type GithubPrCreate = {
  headSha?: string; branch?: string; repository?: string; source?: string; headBranch?: string; baseBranch?: string;
  title: string; body: string; push: boolean;
};
export type GithubPrCreated = { created: boolean; existing: boolean; pull: GithubPull };

export interface TokenBreakdown {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface TokenUsageSummary {
  total?: number;
  totals?: TokenBreakdown;
  totalsPartial?: boolean;
}

export interface SubagentUsageItem {
  id: string;
  title: string;
  driver?: string;
  providerName?: string;
  model?: string;
  effort?: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  workflowChild?: boolean;
  cronManaged?: boolean;
  startedAt?: string;
  endedAt?: string;
  usage: TokenUsage;
}

export interface TokenUsageComposition {
  orchestrator: TokenUsageSummary;
  subagents: TokenUsageSummary & {
    count: number;
    runningCount: number;
    items: SubagentUsageItem[];
  };
  combined: TokenUsageSummary;
}

export interface TokenUsage {
  current?: number;
  total?: number;
  nativeTotal?: number;
  breakdown?: TokenBreakdown;
  nativeBreakdown?: TokenBreakdown;
  totals?: TokenBreakdown;
  totalsPartial?: boolean;
  byProvider?: Record<string, number>;
  composition?: TokenUsageComposition;
}

export interface SessionWorktree {
  path: string;
  branch: string;
  baseBranch?: string;
  repoRoot?: string;
}

export interface WorktreeHooksConfig {
  copyFiles: string[];
  setup: string[];
  teardown: string[];
  exists?: boolean;
}

export interface WorktreeInspection {
  available: boolean;
  repoRoot: string | null;
  currentBranch: string | null;
  hasCommits: boolean;
  config: WorktreeHooksConfig;
}

export interface WorktreeSessionRef {
  id: string;
  name: string;
  task: string;
  contextId: string;
  live: boolean;
}

export interface WorktreeInfo {
  path: string;
  head: string;
  branch: string | null;
  baseBranch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  isMain: boolean;
  managed: boolean;
  orphan: boolean;
  exists: boolean;
  dirty: boolean;
  changedFiles: number;
  ahead: number;
  behind: number;
  sessions: WorktreeSessionRef[];
}

export interface SubagentScope {
  read?: string[];
  write?: string[];
}

export interface SubagentQueueBlocker {
  id: string | null;
  parentId: string | null;
  task: string;
  driver: string | null;
  scope: SubagentScope | null;
  startedAt: string | null;
}

export interface SubagentQueuePendingItem {
  id: string | null;
  parentId: string | null;
  task: string;
  driver: string | null;
  model: string | null;
  effort: string | null;
  scope: SubagentScope | null;
  project: string | null;
  contextId: string | null;
  enqueuedAt: string;
  position: number;
  waitReason: 'slot_limit' | 'scope_conflict';
  blockedBy: SubagentQueueBlocker[];
}

export interface SubagentQueueState {
  limit: number;
  activeCount: number;
  pendingCount: number;
  active: SubagentQueueBlocker[];
  pending: SubagentQueuePendingItem[];
}

export interface LaunchOptions extends SessionModel {
  canvasOperation?: string;
  canvasRole?: 'terminal' | 'orchestrator';
  driver: string;
  integrated?: boolean;
  mode: string;
  project: string;
  prompt: string;
  skills?: { id: string; scope: string }[];
  contextId: string;
  parentId?: string;
  cavemanMode?: CavemanMode;
  isolateWorktree?: boolean;
  worktreeBranch?: string;
  subagentScope?: SubagentScope;
  allowQueued?: boolean;
}

export interface ResumeOptions {
  canvas?: boolean;
  useProjectDirectory?: boolean;
  project: string;
  contextId: string;
  id: string;
  fresh: boolean;
  integrated?: boolean;
}

export interface WorkflowRunOptions {
  mode?: 'full' | 'from-step' | 'single-step';
  startStepId?: string;
  stepPrompt?: string;
  reusePrevious?: boolean;
  replaceUnfinished?: boolean;
}

export type WorkflowGenerationSource = 'request' | 'openspec' | 'plan';

export interface WorkflowGenerationPlanInput {
  title?: string;
  source?: string;
  openspecChange?: { changeName: string; relativePath?: string };
  documents?: { id?: string; name: string; relativePath?: string; content: string }[];
  approvedTasks?: string[];
  pendingTasks?: string[];
  rejectedTasks?: string[];
  generalNote?: string;
  markdown?: string;
}

export interface WorkflowGenerateInput {
  requestId: string;
  source: WorkflowGenerationSource;
  project?: string | null;
  request?: string;
  changeName?: string;
  instructions?: string;
  plan?: WorkflowGenerationPlanInput;
  providerId: ProviderId;
  model?: string;
  effort?: string;
  previousDraft?: Workflow;
  adjustmentNote?: string;
}

export interface WorkflowGenerateResult {
  workflow: Workflow;
  warnings: string[];
  summary: string;
  provider: ProviderId;
  model: string | null;
}

export interface CodeFileTarget {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
}

export type ConversationLinkResult =
  | { kind: 'external' }
  | { kind: 'folder' }
  | { kind: 'file' }
  | ({ kind: 'code' } & CodeFileTarget);

export interface ArsenalApi {
  // Projetos e workspace
  chooseProject(): Promise<Snapshot>;
  selectProject(project: string): Promise<Snapshot>;
  removeProject(project: string): Promise<Snapshot>;
  rememberSelection(project: string, context: string, agent?: string): Promise<void>;
  snapshot(): Promise<Snapshot>;

  // Skills e OpenSpec
  importGithubSkills(repository: string): Promise<{ repository: string; count: number; snapshot: Snapshot }>;
  workspaceSpecs(project: string): Promise<SpecProject[]>;
  initializeOpenSpec(project: string): Promise<{ status: 'created' | 'existing'; snapshot: Snapshot }>;

  // Editor de código
  listWorkspaceDir(project: string, relativePath?: string): Promise<WorkspaceDirResult>;
  searchWorkspaceFiles(project: string, query?: string): Promise<WorkspaceEntry[]>;
  readWorkspaceFile(project: string, relativePath: string): Promise<WorkspaceFileResult>;
  writeWorkspaceFile(project: string, relativePath: string, content: string): Promise<{ path: string; size: number; mtimeMs: number }>;
  readGitOriginal(project: string, relativePath: string): Promise<GitOriginalResult>;
  resolveWorkspaceFiles(project: string, candidates: string[]): Promise<Record<string, CodeFileTarget>>;

  // Contextos e memória
  listContexts(project: string): Promise<ContextSummary[]>;
  readContext(project: string, id: string): Promise<ContextMemory>;
  createContext(project: string, name: string): Promise<ContextSummary>;
  saveMemory(project: string, id: string, kind: 'context' | 'project', text: string): Promise<void>;
  saveHandoff(project: string, id: string, session: string, text: string): Promise<void>;
  listTrash(project: string): Promise<TrashItem[]>;
  archiveMemory(project: string, id: string, action: MemoryAction): Promise<void>;
  restoreMemory(project: string, trashId: string): Promise<void>;
  purgeMemory(project: string, trashId: string): Promise<void>;
  copyFollowup(id: string, task: string): Promise<void>;
  copyHandoff(project: string, context: string, id: string): Promise<void>;

  // Workflows
  listWorkflows(): Promise<Workflow[]>;
  saveWorkflow(workflow: Workflow): Promise<Workflow[]>;
  removeWorkflow(id: string): Promise<Workflow[]>;
  exportWorkflow(workflow: Workflow): Promise<{ canceled: true } | { canceled: false; filePath: string }>;
  generateWorkflow(input: WorkflowGenerateInput): Promise<WorkflowGenerateResult>;
  cancelWorkflowGeneration(requestId: string): Promise<{ canceled: boolean }>;
  controlWorkflow(id: string, run: string, action: 'resume' | 'cancel' | 'stop-loop', confirmed: boolean): Promise<void>;

  // Revisão de Planos e OpenSpec
  getPlanReview(project: string, context: string, id: string): Promise<PlanReview | null>;
  openPlanReview(project: string, context: string, id: string, payload: PlanReviewOpenPayload): Promise<PlanReview>;
  updatePlanReview(project: string, context: string, id: string, action: PlanReviewUpdateAction): Promise<PlanReview>;
  runPlanSkillReview(project: string, context: string, id: string, options: { skill: { id: string; scope: string }; provider?: string; awaitCompletion?: boolean }): Promise<PlanReview>;
  decidePlanReview(project: string, context: string, id: string, options: { decision: 'approve' | 'revise' | 'cancel'; note?: string; execute?: boolean; firstOpenSpec?: string; reviewId?: string }): Promise<PlanReviewDecisionResult>;

  // Sessões, orquestrador e provedores
  launch(options: LaunchOptions): Promise<AgentSession & { queued?: boolean; waitInfo?: SubagentQueuePendingItem }>;
  subagentQueue(parentId?: string): Promise<SubagentQueueState>;
  cancelQueuedSubagent(id: string, reason?: string): Promise<boolean>;
  resumeAgent(options: ResumeOptions): Promise<AgentSession>;
  /** Com `includeSubagents`, cancela e apaga também todos os subagentes vinculados. */
  deleteAgent(project: string, context: string, id: string, options?: { includeSubagents?: boolean }): Promise<{ deletedIds: string[] }>;
  renameAgent(project: string, context: string, id: string, title: string): Promise<void>;
  readAgentArchive(project: string, context: string, id: string): Promise<AgentArchive>;
  readConversationGit(project: string, context: string, id: string, includePulls: boolean): Promise<ConversationGit>;
  readConversationPrDetails(project: string, context: string, id: string): Promise<GithubPrDetails>;
  createConversationPr(project: string, context: string, id: string, input: GithubPrCreate): Promise<GithubPrCreated>;
  readConversation(project: string, context: string, id: string, before?: number): Promise<Conversation>;
  listCheckpoints(project: string, context: string, id: string): Promise<TurnCheckpointListResult>;
  previewCheckpoint(project: string, context: string, id: string, checkpointId: string): Promise<TurnCheckpointPreview>;
  restoreCheckpoint(project: string, context: string, id: string, checkpointId: string, options: TurnCheckpointRestoreOptions): Promise<TurnCheckpointRestoreResult>;
  sendPrompt(id: string, text: string, images?: string[], workflow?: string, skills?: ChatSkillRef[], options?: { force?: boolean; workflow?: WorkflowRunOptions }): Promise<void>;
  removeMessage(id: string, messageId: string): Promise<void>;
  recoverMessage(id: string, messageId: string): Promise<ComposerDraft>;
  forceMessage(id: string, messageId: string): Promise<void>;
  interrupt(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  listCrons(parentId: string): Promise<CronJob[]>;
  createCron(parentId: string, input: CronCreateInput): Promise<CronJob>;
  pauseCron(parentId: string, cronId: string, paused: boolean): Promise<CronJob>;
  cancelCron(parentId: string, cronId: string): Promise<CronJob>;
  runCronNow(parentId: string, cronId: string): Promise<CronJob>;
  decideApproval(project: string, context: string, id: string, request: string, allowed: boolean, remember?: boolean): Promise<void>;
  setAutonomous(project: string, context: string, id: string, enabled: boolean): Promise<void>;
  setCavemanMode(project: string, context: string, id: string, mode: CavemanMode): Promise<void>;
  answerQuestion(project: string, context: string, id: string, request: string, answers: string[][] | null): Promise<void>;
  openConversationLink(project: string, href: string): Promise<ConversationLinkResult>;
  refreshSessionLimits(project: string, context: string, id: string): Promise<void>;
  harnessModels(project: string, driver: string): Promise<HarnessModel[]>;
  changeSessionModel(project: string, context: string, id: string, options: SessionModel): Promise<void>;
  changeSessionProvider(project: string, context: string, id: string, provider: string): Promise<void>;
  harnessDiagnostic(id: string): Promise<CliDiagnostic>;
  redetectHarnesses(): Promise<Harness[]>;

  // Terminal
  setTerminalHidden(project: string, id: string, hidden: boolean): Promise<void>;
  copyTerminal(text: string): Promise<void>;
  pasteTerminal(): Promise<string>;
  attach(id: string): void;
  written(id: string): void;
  detach(id: string): void;
  write(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;

  // Terminal Nativo do SO (Shell)
  listShellProfiles(): Promise<ShellProfile[]>;
  listShells(): Promise<ShellSession[]>;
  createShell(options?: ShellCreateOptions): Promise<ShellSession>;
  renameShell(id: string, title: string): Promise<ShellSession>;
  killShell(id: string): Promise<void>;
  attachShell(id: string): void;
  writtenShell(id: string): void;
  detachShell(id: string): void;
  writeShell(id: string, data: string): void;
  resizeShell(id: string, cols: number, rows: number): void;

  // Telegram
  telegramState(): Promise<TelegramState>;
  telegramSave(patch: TelegramConfigPatch): Promise<TelegramState>;
  telegramCreatePairCode(): Promise<TelegramState>;
  telegramRemoveUser(userId: number): Promise<TelegramState>;

  // Telemetria e armazenamento
  telemetrySnapshot(options?: { force?: boolean }): Promise<TelemetrySnapshot>;
  telemetryRefreshLimits(): Promise<TelemetrySnapshot>;
  telemetryOpenPath(targetPath: string): Promise<void>;

  // Git Worktrees
  inspectWorktrees(project: string): Promise<WorktreeInspection>;
  listWorktrees(project: string): Promise<WorktreeInfo[]>;
  readWorktreePrSummary(project: string, path: string): Promise<ConversationGit & GithubPrSummary>;
  readWorktreePrDetails(project: string, path: string): Promise<GithubPrDetails>;
  createWorktreePr(project: string, path: string, input: GithubPrCreate): Promise<GithubPrCreated>;
  openWorktreePr(project: string, path: string, branch: string, baseBranch?: string, push?: boolean): Promise<{ url: string; pushed: boolean }>;
  saveWorktreeConfig(project: string, config: WorktreeHooksConfig): Promise<WorktreeHooksConfig>;
  openWorktreeFolder(targetPath: string): Promise<void>;
  openWorktreeTerminal(targetPath: string): Promise<void>;
  mergeWorktree(project: string, worktreePath: string, branch: string, targetBranch?: string, mode?: 'merge' | 'rebase'): Promise<{ ok: boolean; mode: string; message: string }>;
  removeWorktree(project: string, worktreePath: string, branch?: string | null, force?: boolean, deleteBranch?: boolean): Promise<{ ok: boolean }>;

  // MCP Visual Manager
  mcpState(project?: string | null): Promise<McpManagerState>;
  mcpSave(payload: McpServerInput, options?: { sync?: boolean; projectPath?: string | null }): Promise<{ server: McpServer; state: McpManagerState }>;
  mcpToggle(id: string, enabled: boolean, project?: string | null): Promise<{ server: McpServer; state: McpManagerState }>;
  mcpRemove(id: string, project?: string | null): Promise<{ result: { removed: boolean; id: string; name: string }; state: McpManagerState }>;
  mcpSync(id: string, providerIds?: string[] | null, project?: string | null): Promise<{ server: McpServer; state: McpManagerState }>;
  mcpSyncAll(project?: string | null): Promise<McpManagerState>;
  mcpTest(idOrPayload: string | McpServerInput): Promise<McpTestResult>;
  mcpDiscover(project?: string | null): Promise<McpDiscoverResult>;
  mcpImport(item: McpDiscoveredServer, options?: { syncAll?: boolean; projectPath?: string | null }): Promise<{ server: McpServer; state: McpManagerState }>;

  // Atualizador automático
  updaterState(): Promise<UpdaterState>;
  updaterCheck(): Promise<UpdaterState>;
  updaterDownload(): Promise<UpdaterState>;
  updaterCancel(): Promise<UpdaterState>;
  updaterInstall(): Promise<UpdaterState>;
  updaterOpenRelease(): Promise<void>;

  // Eventos do processo principal
  onEvent(fn: (event: ArsenalEvent) => void): () => void;
}
