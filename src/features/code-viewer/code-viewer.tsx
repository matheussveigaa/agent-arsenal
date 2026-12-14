import { Tabs } from '../../shared/ui/patterns';
import { useId, useLayoutEffect, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Editor, { DiffEditor, type OnMount } from '@monaco-editor/react';
import {
  ChevronDown,
  ChevronRight,
  Code2,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitCompare,
  Lock,
  Map as MapIcon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Save,
  Unlock,
  WrapText,
  X,
} from 'lucide-react';
import { ARSENAL_MONACO_THEME, ensureMonacoConfigured } from './monaco-setup';
import { Button, ConfirmDialog, EmptyState, ErrorAlert, IconButton, LoadingState, SearchField } from '../../shared/ui/ui';
import type { CodeFileTarget } from '../../../shared/ipc';
import './code-viewer.css';

export type CodeFileRequest = CodeFileTarget & { requestId: number };

export type WorkspaceEntry = {
  name: string;
  path: string;
  kind: 'directory' | 'file';
};

export type WorkspaceDirResult = {
  path: string;
  entries: WorkspaceEntry[];
};

export type WorkspaceFileResult = {
  path: string;
  content: string;
  size: number;
  mtimeMs: number;
  language: string;
  binary: boolean;
  tooLarge: boolean;
};

export type GitOriginalResult = {
  available: boolean;
  content: string;
  reason?: string;
};

type OpenTab = {
  path: string;
  name: string;
  language: string;
  content: string;
  savedContent: string;
  size: number;
  mtimeMs: number;
  binary: boolean;
  tooLarge: boolean;
  loading?: boolean;
};

type CursorPosition = {
  line: number;
  column: number;
};

function fileNameOf(filePath: string) {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

function projectNameOf(directory: string) {
  const parts = directory.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || directory;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const FileTreeBranch = memo(function FileTreeBranch({
  dirPath,
  depth,
  treeByDir,
  expanded,
  loadingDirs,
  activePath,
  dirtySet,
  onToggleDir,
  onOpenFile,
}: {
  dirPath: string;
  depth: number;
  treeByDir: Record<string, WorkspaceEntry[]>;
  expanded: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  activePath: string;
  dirtySet: Set<string>;
  onToggleDir: (dirPath: string) => void;
  onOpenFile: (filePath: string) => void;
}) {
  const entries = treeByDir[dirPath];
  if (!entries) {
    return loadingDirs[dirPath] ? (
      <div className="code-tree-status" style={{ paddingLeft: 14 + depth * 14 }}>Carregando…</div>
    ) : null;
  }
  if (entries.length === 0) {
    return <div className="code-tree-status" style={{ paddingLeft: 14 + depth * 14 }}>Pasta vazia</div>;
  }
  return <>
    {entries.map(entry => {
      const isDir = entry.kind === 'directory';
      const isOpen = Boolean(expanded[entry.path]);
      const isActive = !isDir && activePath === entry.path;
      const isDirty = !isDir && dirtySet.has(entry.path);
      return (
        <div key={entry.path}>
          <button
            type="button"
            className={`code-tree-item ${isActive ? 'active' : ''}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            title={entry.path}
            onClick={() => (isDir ? onToggleDir(entry.path) : onOpenFile(entry.path))}
          >
            <span className="code-tree-chevron">
              {isDir ? (isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : null}
            </span>
            <span className={`code-tree-icon ${isDir ? 'dir' : 'file'}`}>
              {isDir ? (isOpen ? <FolderOpen size={14} /> : <Folder size={14} />) : <FileCode2 size={14} />}
            </span>
            <span className="code-tree-name">{entry.name}</span>
            {isDirty && <span className="code-dirty-dot" title="Alterações não salvas" />}
          </button>
          {isDir && isOpen && (
            <FileTreeBranch
              dirPath={entry.path}
              depth={depth + 1}
              treeByDir={treeByDir}
              expanded={expanded}
              loadingDirs={loadingDirs}
              activePath={activePath}
              dirtySet={dirtySet}
              onToggleDir={onToggleDir}
              onOpenFile={onOpenFile}
            />
          )}
        </div>
      );
    })}
  </>;
});

export function CodeViewer({ project, openRequest }: { project: string | null; openRequest?: CodeFileRequest | null }) {
  useEffect(() => { ensureMonacoConfigured(); }, []);

  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 900);
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [treeByDir, setTreeByDir] = useState<Record<string, WorkspaceEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const explorerSearch = useRef<HTMLInputElement>(null);
  const explorerToggle = useRef<HTMLButtonElement>(null);
  const focusExplorer = useRef(false);
  const [failedFile, setFailedFile] = useState('');
  const tabId = useId();
  const focusAfterTabClose = useRef(false);

  useLayoutEffect(() => {
    if (!focusExplorer.current) return;
    focusExplorer.current = false;
    (sidebarOpen ? explorerSearch.current : explorerToggle.current)?.focus();
  }, [sidebarOpen]);

  function changeExplorer(open: boolean) {
    if (open === sidebarOpen) {
      if (open) explorerSearch.current?.focus();
      return;
    }
    focusExplorer.current = true;
    setSidebarOpen(open);
  }
  const [searchResults, setSearchResults] = useState<WorkspaceEntry[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [searchAttempt, setSearchAttempt] = useState(0);

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activePath, setActivePath] = useState<string>('');
  const [pendingCloseTab, setPendingCloseTab] = useState<OpenTab | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [minimap, setMinimap] = useState(true);
  const [wordWrap, setWordWrap] = useState(false);
  const [diffMode, setDiffMode] = useState(false);
  const [diffOriginal, setDiffOriginal] = useState<GitOriginalResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState('');
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, column: 1 });

  const projectRef = useRef(project);
  projectRef.current = project;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const pendingRevealRef = useRef<CodeFileTarget | null>(null);
  const lastRequestIdRef = useRef(0);
  const cursorDisposableRef = useRef<{ dispose(): void } | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const revealTargetInEditor = useCallback((editor: Parameters<OnMount>[0], target: CodeFileTarget) => {
    const model = editor.getModel();
    const maxLine = model ? model.getLineCount() : Number.MAX_SAFE_INTEGER;
    const line = Math.min(Math.max(1, target.line ?? 1), maxLine);
    const column = Math.max(1, target.column ?? 1);
    editor.revealLineInCenter(line);
    if (target.endLine && target.endLine > line) {
      const endLine = Math.min(target.endLine, maxLine);
      const endColumn = model ? model.getLineMaxColumn(endLine) : 1;
      editor.setSelection({
        startLineNumber: line,
        startColumn: column,
        endLineNumber: endLine,
        endColumn,
      });
    } else {
      editor.setPosition({ lineNumber: line, column });
    }
    setCursor({ line, column });
    editor.focus();
  }, []);

  useEffect(() => () => {
    cursorDisposableRef.current?.dispose();
    resizeCleanupRef.current?.();
    editorRef.current = null;
  }, []);

  const activeTab = useMemo(() => tabs.find(tab => tab.path === activePath), [tabs, activePath]);
  const activeDirty = Boolean(activeTab && !activeTab.binary && !activeTab.tooLarge && activeTab.content !== activeTab.savedContent);

  const loadDirectory = useCallback(async (dirPath: string) => {
    const currentProject = projectRef.current;
    if (!currentProject) return;
    setLoadingDirs(previous => ({ ...previous, [dirPath]: true }));
    try {
      const result = await window.arsenal.listWorkspaceDir(currentProject, dirPath);
      if (projectRef.current !== currentProject) return;
      setTreeByDir(previous => ({ ...previous, [dirPath]: result.entries }));
    } catch (err) {
      if (projectRef.current === currentProject) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setLoadingDirs(previous => {
        const next = { ...previous };
        delete next[dirPath];
        return next;
      });
    }
  }, []);

  useEffect(() => {
    setTreeByDir({});
    setExpanded({});
    setSearchQuery('');
    setSearchResults(null);
    setTabs([]);
    setActivePath('');
    setDiffMode(false);
    setDiffOriginal(null);
    setStatusMessage('');
    setFailedFile('');
    setError('');
    setCursor({ line: 1, column: 1 });
    if (project) {
      void loadDirectory('');
    }
  }, [project, loadDirectory]);

  useEffect(() => {
    if (!project) return;
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearchError('');
    setSearching(true);
    const timer = window.setTimeout(() => {
      void window.arsenal.searchWorkspaceFiles(project, trimmed).then(results => {
        if (!cancelled && projectRef.current === project) {
          setSearchResults(results);
        }
      }).catch(err => {
        if (!cancelled && projectRef.current === project) {
          setSearchError(err instanceof Error ? err.message : String(err));
        }
      }).finally(() => {
        if (!cancelled) setSearching(false);
      });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [project, searchQuery, searchAttempt]);

  const loadDiffOriginal = useCallback(async (filePath: string) => {
    const currentProject = projectRef.current;
    if (!currentProject || !filePath) return;
    setDiffLoading(true);
    try {
      const result = await window.arsenal.readGitOriginal(currentProject, filePath);
      if (projectRef.current === currentProject) {
        setDiffOriginal(result);
      }
    } catch (err) {
      if (projectRef.current === currentProject) {
        setDiffOriginal({
          available: false,
          content: '',
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      setDiffLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!diffMode || !activePath) {
      setDiffOriginal(null);
      return;
    }
    void loadDiffOriginal(activePath);
  }, [diffMode, activePath, loadDiffOriginal]);

  const openFile = useCallback(async (filePath: string, { forceReload = false } = {}) => {
    const currentProject = projectRef.current;
    if (!currentProject) return;
    setError('');
    setFailedFile('');
    setStatusMessage('');

    const existing = tabsRef.current.find(tab => tab.path === filePath);
    if (existing && !forceReload) {
      setActivePath(filePath);
      return;
    }

    setTabs(previous => {
      if (previous.some(tab => tab.path === filePath)) {
        return previous.map(tab => (tab.path === filePath ? { ...tab, loading: true } : tab));
      }
      return [
        ...previous,
        {
          path: filePath,
          name: fileNameOf(filePath),
          language: 'plaintext',
          content: '',
          savedContent: '',
          size: 0,
          mtimeMs: 0,
          binary: false,
          tooLarge: false,
          loading: true,
        },
      ];
    });
    setActivePath(filePath);

    try {
      const file = await window.arsenal.readWorkspaceFile(currentProject, filePath);
      if (projectRef.current !== currentProject) return;
      setTabs(previous =>
        previous.map(tab =>
          tab.path === filePath
            ? {
                path: file.path,
                name: fileNameOf(file.path),
                language: file.language,
                content: file.content,
                savedContent: file.content,
                size: file.size,
                mtimeMs: file.mtimeMs,
                binary: file.binary,
                tooLarge: file.tooLarge,
                loading: false,
              }
            : tab,
        ),
      );
    } catch (err) {
      if (projectRef.current !== currentProject) return;
      setError(err instanceof Error ? err.message : String(err));
      setTabs(previous => previous.flatMap(tab => {
        if (tab.path !== filePath || !tab.loading) return [tab];
        return existing ? [{ ...existing, loading: false }] : [];
      }));
      if (!existing && activePathRef.current === filePath) setFailedFile(filePath);
    }
  }, []);

  const saveActiveFile = useCallback(async () => {
    const currentProject = projectRef.current;
    if (!currentProject || !activeTab || readOnly || activeTab.binary || activeTab.tooLarge) return;
    if (activeTab.content === activeTab.savedContent) return;
    setSaving(true);
    setError('');
    try {
      const saved = await window.arsenal.writeWorkspaceFile(currentProject, activeTab.path, activeTab.content);
      if (projectRef.current !== currentProject) return;
      setTabs(previous =>
        previous.map(tab =>
          tab.path === activeTab.path
            ? { ...tab, savedContent: tab.content, size: saved.size, mtimeMs: saved.mtimeMs }
            : tab,
        ),
      );
      setStatusMessage('Salvo');
      window.setTimeout(() => setStatusMessage(current => (current === 'Salvo' ? '' : current)), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [activeTab, readOnly]);

  const saveRef = useRef(saveActiveFile);
  saveRef.current = saveActiveFile;

  const handleEditorMount: OnMount = useCallback((editor, monacoInstance) => {
    editorRef.current = editor;
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS, () => {
      void saveRef.current();
    });
    const position = editor.getPosition();
    if (position) {
      setCursor({ line: position.lineNumber, column: position.column });
    }
    cursorDisposableRef.current?.dispose();
    cursorDisposableRef.current = editor.onDidChangeCursorPosition(event => {
      setCursor({ line: event.position.lineNumber, column: event.position.column });
    });
    const pending = pendingRevealRef.current;
    if (pending && pending.path === activePathRef.current) {
      pendingRevealRef.current = null;
      revealTargetInEditor(editor, pending);
    }
  }, [revealTargetInEditor]);

  useEffect(() => {
    if (!project || !openRequest || openRequest.requestId === lastRequestIdRef.current) return;
    lastRequestIdRef.current = openRequest.requestId;
    setDiffMode(false);
    if (openRequest.line) {
      pendingRevealRef.current = openRequest;
    } else {
      pendingRevealRef.current = null;
    }
    void openFile(openRequest.path).then(() => {
      const pending = pendingRevealRef.current;
      if (pending && pending.path === openRequest.path && editorRef.current && activePathRef.current === openRequest.path) {
        pendingRevealRef.current = null;
        revealTargetInEditor(editorRef.current, pending);
      }
    });
  }, [project, openRequest, openFile, revealTargetInEditor]);

  useEffect(() => {
    if (diffMode || !activeTab || activeTab.loading || activeTab.binary || activeTab.tooLarge) return;
    const pending = pendingRevealRef.current;
    if (pending && pending.path === activeTab.path && editorRef.current) {
      pendingRevealRef.current = null;
      revealTargetInEditor(editorRef.current, pending);
    }
  }, [diffMode, activeTab?.path, activeTab?.loading, activeTab?.binary, activeTab?.tooLarge, revealTargetInEditor]);

  const closeTab = useCallback((targetPath: string, force = false) => {
    const target = tabsRef.current.find(tab => tab.path === targetPath);
    if (!force && target && !target.binary && !target.tooLarge && target.content !== target.savedContent) {
      setPendingCloseTab(target);
      return;
    }
    const previous = tabsRef.current;
    const index = previous.findIndex(tab => tab.path === targetPath);
    if (index < 0) return;
    const next = previous.filter(tab => tab.path !== targetPath);
    focusAfterTabClose.current = true;
    if (activePathRef.current === targetPath) setActivePath((next[index] ?? next[index - 1])?.path ?? '');
    setTabs(next);
  }, []);

  useLayoutEffect(() => {
    if (!focusAfterTabClose.current) return;
    focusAfterTabClose.current = false;
    const index = tabs.findIndex(tab => tab.path === activePath);
    const target = index < 0 ? (sidebarOpen ? explorerSearch.current : explorerToggle.current)
      : document.getElementById(tabId + '-tab-' + index);
    target?.focus();
  }, [activePath, sidebarOpen, tabId, tabs]);

  const toggleDirectory = useCallback((dirPath: string) => {
    setExpanded(previous => {
      const nextOpen = !previous[dirPath];
      if (nextOpen && !treeByDir[dirPath]) {
        void loadDirectory(dirPath);
      }
      return { ...previous, [dirPath]: nextOpen };
    });
  }, [treeByDir, loadDirectory]);

  const refreshTree = useCallback(() => {
    if (!project) return;
    const dirsToReload = ['', ...Object.keys(expanded).filter(dir => expanded[dir])];
    for (const dir of dirsToReload) {
      void loadDirectory(dir);
    }
  }, [project, expanded, loadDirectory]);

  const startResize = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    resizeCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    document.body.classList.add('code-resizing');
    const onMove = (moveEvent: MouseEvent) => {
      const nextWidth = Math.min(480, Math.max(180, startWidth + moveEvent.clientX - startX));
      setSidebarWidth(nextWidth);
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      document.body.classList.remove('code-resizing');
      resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  }, [sidebarWidth]);

  const dirtySet = useMemo(
    () => new Set(tabs.filter(tab => !tab.binary && !tab.tooLarge && tab.content !== tab.savedContent).map(tab => tab.path)),
    [tabs],
  );

  const openFileFromTree = useCallback((filePath: string) => {
    void openFile(filePath);
    if (window.innerWidth <= 900) {
      focusExplorer.current = true;
      setSidebarOpen(false);
    }
  }, [openFile]);

  const diffEditorOptions = useMemo(() => ({
    readOnly: true,
    renderSideBySide: true,
    useInlineViewWhenSpaceIsLimited: true,
    minimap: { enabled: minimap },
    wordWrap: (wordWrap ? 'on' : 'off') as 'on' | 'off',
    fontFamily: 'Cascadia Code, Consolas, monospace',
    fontSize: 13,
    lineHeight: 20,
    automaticLayout: true,
    scrollBeyondLastLine: false,
  }), [minimap, wordWrap]);

  const editorOptions = useMemo(() => ({
    readOnly,
    minimap: { enabled: minimap },
    wordWrap: (wordWrap ? 'on' : 'off') as 'on' | 'off',
    fontFamily: 'Cascadia Code, Consolas, monospace',
    fontSize: 13,
    lineHeight: 20,
    tabSize: 2,
    automaticLayout: true,
    scrollBeyondLastLine: false,
    smoothScrolling: true,
    cursorBlinking: 'smooth' as const,
    renderWhitespace: 'selection' as const,
  }), [readOnly, minimap, wordWrap]);

  if (!project) {
    return (
      <div className="code-empty-wrapper">
        <EmptyState title="Selecione um projeto">
          Escolha uma pasta de projeto no topo para explorar e editar os arquivos.
        </EmptyState>
      </div>
    );
  }

  return (
    <section className="code-workbench" aria-label="Visualização de código">
      {sidebarOpen && (
        <>
          <aside className="code-explorer" style={{ width: sidebarWidth }} aria-label="Explorador de arquivos">
            <div className="code-explorer-header">
              <span className="code-explorer-title" title={project}>{projectNameOf(project)}</span>
              <div className="code-explorer-actions">
                <button type="button" title="Atualizar arquivos" onClick={refreshTree}>
                  <RefreshCw size={13} />
                </button>
                <button type="button" title="Recolher pastas" onClick={() => setExpanded({})}>
                  <ChevronRight size={13} />
                </button>
                <IconButton label="Ocultar explorador" variant="quiet" onClick={() => changeExplorer(false)}><PanelLeftClose size={13}/></IconButton>
              </div>
            </div>
            <SearchField className="code-explorer-search" ref={explorerSearch}
              value={searchQuery} onChange={setSearchQuery} placeholder="Buscar arquivo…"
              label="Buscar arquivo no projeto" clearClassName="code-search-clear"/>
            <div className="code-tree" role="region" aria-label="Arquivos do projeto">
              {searchQuery.trim() ? (
                searchError ? <ErrorAlert action={<Button onClick={() => setSearchAttempt(value => value + 1)}>Repetir busca</Button>}>{searchError}</ErrorAlert>
                  : searching || searchResults === null ? (
                  <LoadingState className="code-tree-status">Buscando…</LoadingState>
                ) : searchResults.length === 0 ? (
                  <div className="code-tree-status">Nenhum arquivo encontrado</div>
                ) : (
                  searchResults.map(entry => (
                    <button
                      key={entry.path}
                      type="button"
                      className={`code-tree-item search-result ${activePath === entry.path ? 'active' : ''}`}
                      title={entry.path}
                      onClick={() => openFileFromTree(entry.path)}
                    >
                      <span className="code-tree-icon file"><FileCode2 size={14} /></span>
                      <span className="code-tree-result-text">
                        <span className="code-tree-name">{entry.name}</span>
                        <small>{entry.path}</small>
                      </span>
                    </button>
                  ))
                )
              ) : (
                <FileTreeBranch
                  dirPath=""
                  depth={0}
                  treeByDir={treeByDir}
                  expanded={expanded}
                  loadingDirs={loadingDirs}
                  activePath={activePath}
                  dirtySet={dirtySet}
                  onToggleDir={toggleDirectory}
                  onOpenFile={openFileFromTree}
                />
              )}
            </div>
          </aside>
          <div className="code-resizer" role="separator" aria-orientation="vertical" aria-label="Largura do explorador"
            tabIndex={0} aria-valuemin={180} aria-valuemax={480} aria-valuenow={sidebarWidth} onMouseDown={startResize}
            onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              setSidebarWidth(width => event.key === 'Home' ? 180 : event.key === 'End' ? 480
                : Math.min(480, Math.max(180, width + (event.key === 'ArrowRight' ? 20 : -20))));
            }}/>
        </>
      )}

      <div className="code-editor-column">
        <div className="code-tabs-bar">
          {!sidebarOpen && <IconButton ref={explorerToggle} variant="quiet" className="code-sidebar-toggle"
            label="Mostrar explorador" onClick={() => changeExplorer(true)}><PanelLeftOpen size={14}/></IconButton>}
          <Tabs id={tabId} label="Arquivos abertos" className="code-tabs-list" value={activePath}
            select={path => { setFailedFile(''); setActivePath(path); }} tabClassName="code-tab-select" items={tabs.map(tab => ({
              id: tab.path, title: tab.path, label: <>
                <FileCode2 size={13} aria-hidden="true"/><span>{tab.name}</span>
                {!tab.binary && !tab.tooLarge && tab.content !== tab.savedContent && <span className="code-dirty-dot" title="Modificado"/>}
              </>,
            }))} wrap={(path, selectTab) => {
              const tab = tabs.find(item => item.path === path)!;
              return <div className={'code-tab' + (activePath === path ? ' active' : '')} role="presentation" title={path}
                onMouseDown={event => {
                  if (event.button === 1) { event.preventDefault(); closeTab(path); }
                }}>
                {selectTab}
                <IconButton variant="quiet" className="code-tab-close" label={'Fechar ' + tab.name} onClick={() => closeTab(path)}>
                  <X size={12}/>
                </IconButton>
              </div>;
            }}/>
        </div>

        {activeTab && (
          <div className="code-toolbar">
            <div className="code-breadcrumbs" title={activeTab.path}>
              {activeTab.path.split('/').map((part, index, list) => (
                <span key={`${part}-${index}`} className="code-breadcrumb-part">
                  {index > 0 && <ChevronRight size={12} />}
                  <span className={index === list.length - 1 ? 'current' : ''}>{part}</span>
                </span>
              ))}
            </div>
            <div className="code-toolbar-actions">
              {!readOnly && activeDirty && (
                <button
                  type="button"
                  className="code-action-btn primary-action"
                  disabled={saving}
                  title="Salvar alterações (Ctrl+S)"
                  onClick={() => void saveActiveFile()}
                >
                  <Save size={13} /> {saving ? 'Salvando…' : 'Salvar'}
                </button>
              )}
              <button
                type="button"
                className={`code-action-btn ${diffMode ? 'active' : ''}`}
                title="Comparar com Git HEAD"
                disabled={activeTab.binary || activeTab.tooLarge}
                onClick={() => setDiffMode(previous => !previous)}
              >
                <GitCompare size={13} /> Diff
              </button>
              <button
                type="button"
                className={`code-action-btn ${readOnly ? 'active' : ''}`}
                title={readOnly ? 'Alternar para modo editável' : 'Alternar para somente leitura'}
                onClick={() => setReadOnly(previous => !previous)}
              >
                {readOnly ? <Lock size={13} /> : <Unlock size={13} />}
                {readOnly ? 'Leitura' : 'Edição'}
              </button>
              <IconButton variant="quiet"
                label="Alternar minimapa"
                className={`code-action-btn ${minimap ? 'active' : ''}`}
                title="Alternar minimapa"
                onClick={() => setMinimap(previous => !previous)}
              >
                <MapIcon size={13} />
              </IconButton>
              <IconButton variant="quiet"
                label="Alternar quebra de linha"
                className={`code-action-btn ${wordWrap ? 'active' : ''}`}
                title="Alternar quebra de linha"
                onClick={() => setWordWrap(previous => !previous)}
              >
                <WrapText size={13} />
              </IconButton>
              <IconButton variant="quiet"
                label="Recarregar do disco"
                className="code-action-btn"
                title="Recarregar do disco"
                onClick={() => void openFile(activeTab.path, { forceReload: true })}
              >
                <RefreshCw size={13} />
              </IconButton>
            </div>
          </div>
        )}

        {error && (
          <div className="code-error-bar">
            <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>
          </div>
        )}

        <div className="code-editor-stage" id={tabId + '-panel'} role={activeTab ? 'tabpanel' : undefined}
          aria-labelledby={activeTab ? tabId + '-tab-' + tabs.indexOf(activeTab) : undefined}>
          {!activeTab ? (
            <EmptyState density="plain" className="code-placeholder" title={failedFile ? 'Não foi possível abrir o arquivo' : 'Abra um arquivo'}
              icon={<Code2 size={24}/>} action={<>
                {failedFile && <Button onClick={() => void openFile(failedFile, { forceReload: true })}>Tentar novamente</Button>}
                {(!sidebarOpen || failedFile) && <Button variant="primary" onClick={() => changeExplorer(true)}>
                  {sidebarOpen ? 'Buscar outro arquivo' : 'Mostrar explorador'}
                </Button>}
              </>}>
              {failedFile || (sidebarOpen ? 'Selecione um arquivo no explorador ou use a busca.' : 'Mostre o explorador para navegar ou buscar arquivos neste projeto.')}
            </EmptyState>
          ) : activeTab.loading ? (
            <LoadingState className="code-placeholder">Carregando {activeTab.name}…</LoadingState>
          ) : activeTab.tooLarge ? (
            <div className="code-placeholder">
              <div className="empty-icon"><FileText size={24} /></div>
              <strong>Arquivo muito grande ({formatBytes(activeTab.size)})</strong>
              <p>Arquivos acima de 2 MB não são abertos automaticamente no editor para preservar o desempenho.</p>
            </div>
          ) : activeTab.binary ? (
            <div className="code-placeholder">
              <div className="empty-icon"><FileText size={24} /></div>
              <strong>Arquivo binário</strong>
              <p>Este arquivo não contém texto legível para exibição no editor.</p>
              <Button onClick={() => changeExplorer(true)}>Abrir outro arquivo</Button>
            </div>
          ) : diffMode ? (
            diffLoading ? (
              <div className="code-placeholder"><p>Carregando diff com Git HEAD…</p></div>
            ) : diffOriginal && !diffOriginal.available ? (
              <div className="code-placeholder">
                <div className="empty-icon"><GitCompare size={24} /></div>
                <strong>Diff indisponível</strong>
                <p>{diffOriginal.reason || 'Não foi possível comparar com o Git HEAD.'}</p>
                <Button onClick={() => setDiffMode(false)}>Voltar ao editor</Button>
              </div>
            ) : diffOriginal?.content === activeTab.content ? (
              <EmptyState density="plain" className="code-placeholder" title="Sem diferenças com Git HEAD"
                icon={<GitCompare size={24}/>} action={<Button onClick={() => setDiffMode(false)}>Voltar ao editor</Button>}>
                O conteúdo aberto corresponde à versão registrada no Git.
              </EmptyState>
            ) : (
              <DiffEditor
                height="100%"
                theme={ARSENAL_MONACO_THEME}
                language={activeTab.language}
                original={diffOriginal?.content ?? ''}
                modified={activeTab.content}
                options={diffEditorOptions}
              />
            )
          ) : (
            <Editor
              height="100%"
              theme={ARSENAL_MONACO_THEME}
              path={activeTab.path}
              language={activeTab.language}
              value={activeTab.content}
              onMount={handleEditorMount}
              onChange={value => {
                if (value === undefined) return;
                setTabs(previous =>
                  previous.map(tab => (tab.path === activeTab.path ? { ...tab, content: value } : tab)),
                );
              }}
              options={editorOptions}
            />
          )}
        </div>

        <footer className="code-statusbar">
          <div className="code-statusbar-left">
            <span>{activeTab ? activeTab.path : projectNameOf(project)}</span>
            {saving && <span className="code-status-pill">Salvando…</span>}
            {!saving && activeDirty && <span className="code-status-pill modified">Modificado</span>}
            {!saving && !activeDirty && statusMessage && <span className="code-status-pill saved">{statusMessage}</span>}
            {diffMode && <span className="code-status-pill">Git HEAD</span>}
          </div>
          <div className="code-statusbar-right">
            {activeTab && !activeTab.binary && !activeTab.tooLarge && (
              <>
                <span>Ln {cursor.line}, Col {cursor.column}</span>
                <span>UTF-8</span>
                <span>{activeTab.language}</span>
                <span>{readOnly ? 'Somente leitura' : 'Editável'}</span>
              </>
            )}
          </div>
        </footer>
      </div>
      {pendingCloseTab && (
        <ConfirmDialog
          title="Fechar arquivo sem salvar?"
          confirm="Descartar alterações"
          onCancel={() => setPendingCloseTab(null)}
          onConfirm={() => {
            const target = pendingCloseTab;
            setPendingCloseTab(null);
            closeTab(target.path, true);
          }}
        >
          O arquivo <strong>{pendingCloseTab.name}</strong> possui alterações não salvas que serão perdidas.
        </ConfirmDialog>
      )}
    </section>
  );
}
