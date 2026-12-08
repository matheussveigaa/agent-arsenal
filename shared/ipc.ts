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

export interface TelemetrySnapshot {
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
  openspecChange?: { projectDir: string; changeName: string; relativePath?: string; newestMtime?: number };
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

export interface ArsenalEvent {
  type: string;
  id?: string;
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
}

export type CavemanMode = 'off' | 'lite' | 'full' | 'ultra';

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

export interface LaunchOptions extends SessionModel {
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
}

export interface ResumeOptions {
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
  controlWorkflow(id: string, run: string, action: 'resume' | 'cancel' | 'stop-loop', confirmed: boolean): Promise<void>;

  // Revisão de Planos e OpenSpec
  getPlanReview(project: string, context: string, id: string): Promise<PlanReview | null>;
  openPlanReview(project: string, context: string, id: string, payload: PlanReviewOpenPayload): Promise<PlanReview>;
  updatePlanReview(project: string, context: string, id: string, action: PlanReviewUpdateAction): Promise<PlanReview>;
  runPlanSkillReview(project: string, context: string, id: string, options: { skill: { id: string; scope: string }; provider?: string }): Promise<PlanReview>;
  decidePlanReview(project: string, context: string, id: string, options: { decision: 'approve' | 'revise' | 'cancel'; note?: string; execute?: boolean }): Promise<PlanReviewDecisionResult>;

  // Sessões, orquestrador e provedores
  launch(options: LaunchOptions): Promise<AgentSession>;
  resumeAgent(options: ResumeOptions): Promise<AgentSession>;
  deleteAgent(project: string, context: string, id: string): Promise<void>;
  readAgentArchive(project: string, context: string, id: string): Promise<AgentArchive>;
  readConversation(project: string, context: string, id: string, before?: number): Promise<Conversation>;
  sendPrompt(id: string, text: string, images?: string[], workflow?: string, skills?: ChatSkillRef[], options?: { force?: boolean; workflow?: WorkflowRunOptions }): Promise<void>;
  removeMessage(id: string, messageId: string): Promise<void>;
  recoverMessage(id: string, messageId: string): Promise<ComposerDraft>;
  forceMessage(id: string, messageId: string): Promise<void>;
  interrupt(id: string): Promise<void>;
  stop(id: string): Promise<void>;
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

  // Terminal
  setTerminalHidden(project: string, id: string, hidden: boolean): Promise<void>;
  copyTerminal(text: string): Promise<void>;
  pasteTerminal(): Promise<string>;
  attach(id: string): void;
  written(id: string): void;
  detach(id: string): void;
  write(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;

  // Telegram
  telegramState(): Promise<TelegramState>;
  telegramSave(patch: TelegramConfigPatch): Promise<TelegramState>;
  telegramCreatePairCode(): Promise<TelegramState>;
  telegramRemoveUser(userId: number): Promise<TelegramState>;

  // Telemetria e armazenamento
  telemetrySnapshot(): Promise<TelemetrySnapshot>;
  telemetryRefreshLimits(): Promise<TelemetrySnapshot>;
  telemetryOpenPath(targetPath: string): Promise<void>;

  // Git Worktrees
  inspectWorktrees(project: string): Promise<WorktreeInspection>;
  listWorktrees(project: string): Promise<WorktreeInfo[]>;
  saveWorktreeConfig(project: string, config: WorktreeHooksConfig): Promise<WorktreeHooksConfig>;
  openWorktreeFolder(targetPath: string): Promise<void>;
  openWorktreeTerminal(targetPath: string): Promise<void>;
  mergeWorktree(project: string, worktreePath: string, branch: string, targetBranch?: string, mode?: 'merge' | 'rebase'): Promise<{ ok: boolean; mode: string; message: string }>;
  openWorktreePr(project: string, worktreePath: string, branch: string, baseBranch?: string, push?: boolean): Promise<{ url: string; pushed: boolean }>;
  removeWorktree(project: string, worktreePath: string, branch?: string | null, force?: boolean, deleteBranch?: boolean): Promise<{ ok: boolean }>;

  // Eventos do processo principal
  onEvent(fn: (event: ArsenalEvent) => void): () => void;
}
