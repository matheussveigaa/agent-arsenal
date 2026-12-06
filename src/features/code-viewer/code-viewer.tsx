import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  Search,
  Unlock,
  WrapText,
  X,
} from 'lucide-react';
import { ARSENAL_MONACO_THEME, ensureMonacoConfigured } from './monaco-setup';
import { EmptyState, ErrorAlert } from '../../shared/ui/ui';
import './code-viewer.css';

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

export function CodeViewer({ project }: { project: string | null }) {
  ensureMonacoConfigured();

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [treeByDir, setTreeByDir] = useState<Record<string, WorkspaceEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<WorkspaceEntry[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activePath, setActivePath] = useState<string>('');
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
    setSearching(true);
    const timer = window.setTimeout(() => {
      void window.arsenal.searchWorkspaceFiles(project, trimmed).then(results => {
        if (!cancelled && projectRef.current === project) {
          setSearchResults(results);
        }
      }).catch(err => {
        if (!cancelled && projectRef.current === project) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }).finally(() => {
        if (!cancelled) setSearching(false);
      });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [project, searchQuery]);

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
    setStatusMessage('');

    const existing = tabs.find(tab => tab.path === filePath);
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
      setTabs(previous => previous.filter(tab => tab.path !== filePath || !tab.loading));
    }
  }, [tabs]);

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
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS, () => {
      void saveRef.current();
    });
    const position = editor.getPosition();
    if (position) {
      setCursor({ line: position.lineNumber, column: position.column });
    }
    editor.onDidChangeCursorPosition(event => {
      setCursor({ line: event.position.lineNumber, column: event.position.column });
    });
  }, []);

  const closeTab = useCallback((targetPath: string) => {
    setTabs(previous => {
      const index = previous.findIndex(tab => tab.path === targetPath);
      if (index < 0) return previous;
      const next = previous.filter(tab => tab.path !== targetPath);
      if (activePath === targetPath) {
        const fallback = next[index] ?? next[index - 1];
        setActivePath(fallback ? fallback.path : '');
      }
      return next;
    });
  }, [activePath]);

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
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    const onMove = (moveEvent: MouseEvent) => {
      const nextWidth = Math.min(480, Math.max(180, startWidth + moveEvent.clientX - startX));
      setSidebarWidth(nextWidth);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [sidebarWidth]);

  if (!project) {
    return (
      <div className="code-empty-wrapper">
        <EmptyState title="Selecione um projeto">
          Escolha uma pasta de projeto no topo para explorar e editar o código no estilo VS Code.
        </EmptyState>
      </div>
    );
  }

  const dirtySet = new Set(
    tabs.filter(tab => !tab.binary && !tab.tooLarge && tab.content !== tab.savedContent).map(tab => tab.path),
  );

  const renderTree = (dirPath: string, depth: number) => {
    const entries = treeByDir[dirPath];
    if (!entries) {
      return loadingDirs[dirPath] ? (
        <div className="code-tree-status" style={{ paddingLeft: 14 + depth * 14 }}>Carregando…</div>
      ) : null;
    }
    if (entries.length === 0 && depth === 0) {
      return <div className="code-tree-status">Pasta vazia</div>;
    }
    return entries.map(entry => {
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
            onClick={() => (isDir ? toggleDirectory(entry.path) : void openFile(entry.path))}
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
          {isDir && isOpen && renderTree(entry.path, depth + 1)}
        </div>
      );
    });
  };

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
                <button type="button" title="Ocultar explorador" onClick={() => setSidebarOpen(false)}>
                  <PanelLeftClose size={13} />
                </button>
              </div>
            </div>
            <div className="code-explorer-search">
              <Search size={13} />
              <input
                type="search"
                value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                placeholder="Buscar arquivo…"
                aria-label="Buscar arquivo no projeto"
              />
              {searchQuery && (
                <button type="button" className="code-search-clear" title="Limpar busca" onClick={() => setSearchQuery('')}>
                  <X size={12} />
                </button>
              )}
            </div>
            <div className="code-tree" role="tree">
              {searchResults !== null ? (
                searching ? (
                  <div className="code-tree-status">Buscando…</div>
                ) : searchResults.length === 0 ? (
                  <div className="code-tree-status">Nenhum arquivo encontrado</div>
                ) : (
                  searchResults.map(entry => (
                    <button
                      key={entry.path}
                      type="button"
                      className={`code-tree-item search-result ${activePath === entry.path ? 'active' : ''}`}
                      title={entry.path}
                      onClick={() => void openFile(entry.path)}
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
                renderTree('', 0)
              )}
            </div>
          </aside>
          <div className="code-resizer" role="separator" aria-orientation="vertical" onMouseDown={startResize} />
        </>
      )}

      <div className="code-editor-column">
        <div className="code-tabs-bar" role="tablist" aria-label="Arquivos abertos">
          {!sidebarOpen && (
            <button type="button" className="code-sidebar-toggle" title="Mostrar explorador" onClick={() => setSidebarOpen(true)}>
              <PanelLeftOpen size={14} />
            </button>
          )}
          <div className="code-tabs-list">
            {tabs.map(tab => {
              const dirty = !tab.binary && !tab.tooLarge && tab.content !== tab.savedContent;
              return (
                <div
                  key={tab.path}
                  className={`code-tab ${activePath === tab.path ? 'active' : ''}`}
                  role="tab"
                  aria-selected={activePath === tab.path}
                  title={tab.path}
                  onMouseDown={event => {
                    if (event.button === 1) {
                      event.preventDefault();
                      closeTab(tab.path);
                    }
                  }}
                >
                  <button type="button" className="code-tab-select" onClick={() => setActivePath(tab.path)}>
                    <FileCode2 size={13} />
                    <span>{tab.name}</span>
                    {dirty && <span className="code-dirty-dot" title="Modificado" />}
                  </button>
                  <button
                    type="button"
                    className="code-tab-close"
                    aria-label={`Fechar ${tab.name}`}
                    onClick={() => closeTab(tab.path)}
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
          </div>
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
              <button
                type="button"
                className={`code-action-btn ${minimap ? 'active' : ''}`}
                title="Alternar minimapa"
                onClick={() => setMinimap(previous => !previous)}
              >
                <MapIcon size={13} />
              </button>
              <button
                type="button"
                className={`code-action-btn ${wordWrap ? 'active' : ''}`}
                title="Alternar quebra de linha"
                onClick={() => setWordWrap(previous => !previous)}
              >
                <WrapText size={13} />
              </button>
              <button
                type="button"
                className="code-action-btn"
                title="Recarregar do disco"
                onClick={() => void openFile(activeTab.path, { forceReload: true })}
              >
                <RefreshCw size={13} />
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="code-error-bar">
            <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>
          </div>
        )}

        <div className="code-editor-stage">
          {!activeTab ? (
            <div className="code-placeholder">
              <div className="empty-icon"><Code2 size={24} /></div>
              <strong>Visualização de código (Monaco)</strong>
              <p>Selecione um arquivo no explorador à esquerda ou use a busca para abrir.</p>
            </div>
          ) : activeTab.loading ? (
            <div className="code-placeholder">
              <p>Carregando {activeTab.name}…</p>
            </div>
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
            </div>
          ) : diffMode ? (
            diffLoading ? (
              <div className="code-placeholder"><p>Carregando diff com Git HEAD…</p></div>
            ) : diffOriginal && !diffOriginal.available ? (
              <div className="code-placeholder">
                <div className="empty-icon"><GitCompare size={24} /></div>
                <strong>Diff indisponível</strong>
                <p>{diffOriginal.reason || 'Não foi possível comparar com o Git HEAD.'}</p>
              </div>
            ) : (
              <DiffEditor
                height="100%"
                theme={ARSENAL_MONACO_THEME}
                language={activeTab.language}
                original={diffOriginal?.content ?? ''}
                modified={activeTab.content}
                options={{
                  readOnly: true,
                  renderSideBySide: true,
                  minimap: { enabled: minimap },
                  wordWrap: wordWrap ? 'on' : 'off',
                  fontFamily: 'Cascadia Code, Consolas, monospace',
                  fontSize: 13,
                  lineHeight: 20,
                  automaticLayout: true,
                  scrollBeyondLastLine: false,
                }}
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
              options={{
                readOnly,
                minimap: { enabled: minimap },
                wordWrap: wordWrap ? 'on' : 'off',
                fontFamily: 'Cascadia Code, Consolas, monospace',
                fontSize: 13,
                lineHeight: 20,
                tabSize: 2,
                automaticLayout: true,
                scrollBeyondLastLine: false,
                smoothScrolling: true,
                cursorBlinking: 'smooth',
                renderWhitespace: 'selection',
              }}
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
    </section>
  );
}
