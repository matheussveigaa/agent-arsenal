import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';

export const ARSENAL_MONACO_THEME = 'arsenal-dark';

let configured = false;

export function ensureMonacoConfigured() {
  if (configured) return;
  configured = true;

  const globalScope = self as typeof self & {
    MonacoEnvironment?: { getWorker: (_moduleId: string, label: string) => Worker };
  };

  globalScope.MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === 'json') return new jsonWorker();
      if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
      if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
      if (label === 'typescript' || label === 'javascript') return new tsWorker();
      return new editorWorker();
    },
  };

  monaco.editor.defineTheme(ARSENAL_MONACO_THEME, {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#111419',
      'editor.foreground': '#d6dbe1',
      'editorGutter.background': '#111419',
      'editorLineNumber.foreground': '#556159',
      'editorLineNumber.activeForeground': '#b9e781',
      'editorCursor.foreground': '#c5f477',
      'editor.selectionBackground': '#34472c',
      'editor.inactiveSelectionBackground': '#263322',
      'editor.lineHighlightBackground': '#181e1a',
      'editorIndentGuide.background1': '#242b26',
      'editorIndentGuide.activeBackground1': '#445542',
      'editorWidget.background': '#171c1b',
      'editorWidget.border': '#323c35',
      'minimap.background': '#111419',
      'scrollbarSlider.background': '#63746a55',
      'scrollbarSlider.hoverBackground': '#8ba97788',
      'scrollbarSlider.activeBackground': '#b9e781aa',
    },
  });

  loader.config({ monaco });
}
