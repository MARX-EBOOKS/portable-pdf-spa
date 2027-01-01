const t = globalThis.MewTranslate || String.raw;
// index.html application: documents, persistence, Monaco models and commands.
let editor, monaco, source, previewTimer = 0, openRevision = 0, closing = false;
const PREVIEW_DELAY = 200;
const library = await fetch('../mew-reader.json', { cache: 'no-store' }).then(response => response.json());
const { advanced, issueUrl, issueRoot } = library.settings;
const pages = new Map();
for (const book of library.volumes) {
  for (const [page, file] of Object.entries(book.files)) pages.set(file, { book, page });
}
function rawUrl(path, directory = false) {
  const name = path.split('/').map(encodeURIComponent).join('/');
  return new URL('../' + name + (directory && name ? '/' : ''), location.href).href;
}
const issueMode = advanced === 'issue';
if (issueMode) {
  const url = new URL(issueUrl);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid Issue URL');
  const provider = url.pathname.includes('/-/issues/new') ? 'gitlab' : 'github';
  window.MewIssueReader = {
    git: { provider, repository: url.pathname.replace(/\/(?:-\/)?issues\/new\/?$/, ''), branch: 'static',
      issueUrl, issueRoot, apiUrl: url.origin },
    rawUrl,
    async read(path) {
      if (!pages.has(path)) throw new Error('Unknown page');
      const response = await fetch(rawUrl(path), { cache: 'no-store' });
      if (!response.ok) throw new Error(response.statusText);
      const bytes = await response.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const version = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
      return { text: new TextDecoder().decode(bytes), version };
    }
  };
  await import('./git-platform.js');
}
const ui = window.MewEditorUI;
if (!ui) throw new Error(t`MewEditorUI 未载入`);
const { byId, notify } = ui;
const state = { path: "", docs: new Map(), cssText: "" };
const pendingOpens = new Map();
let loadEpoch = 0;
let sessionKey = '', backupTimer = 0, backupWarning = false;
let sessionReady = Promise.resolve();
let restoringSession = true;

function persistSession() {
  clearTimeout(backupTimer);
  if (restoringSession || !sessionKey || !editor) return;
  saveEditorView();
  try {
    sessionStorage.setItem(sessionKey, JSON.stringify({
      version: 1, active: state.path,
      documents: [...state.docs.values()].map(d => ({
        path: d.path, viewState: d.viewState,
        ...(d.dirty ? { content: d.content, savedContent: d.savedContent, mtime: d.mtime } : {})
      }))
    }));
    backupWarning = false;
  } catch {
    if (!backupWarning) notify(t`页面暂存失败；请先保存文件，刷新可能丢失未保存的修改`);
    backupWarning = true;
  }
}
function scheduleSessionBackup() {
  clearTimeout(backupTimer);
  backupTimer = setTimeout(persistSession, 200);
}
async function restoreSession() {
  try {
    const workspace = await api('/api/tree');
    const config = window.MEWBackend?.config;
    sessionKey = 'mew.editor.session.v1:' + JSON.stringify([location.pathname, workspace.root,
      config ? [config.provider, config.apiUrl, config.repository, config.branch, config.root, ...(issueMode ? ["issue"] : [])] : null]);
    const saved = JSON.parse(sessionStorage.getItem(sessionKey) || 'null');
    if (saved?.version !== 1 || !Array.isArray(saved.documents)) return;
    for (const entry of saved.documents) {
      if (typeof entry.path !== 'string' || !entry.path || state.docs.has(entry.path)) continue;
      const options = documentOptions(entry.path);
      const hasDraft = typeof entry.content === 'string' && typeof entry.savedContent === 'string';
      let d;
      try { d = await DocumentModel.load(options); }
      catch (error) {
        if (!hasDraft) { notify(t`无法恢复 ${entry.path}: ${error.message}`); continue; }
        d = new DocumentModel({ ...options, text: entry.savedContent, mtime: entry.mtime });
        notify(t`已恢复 ${entry.path} 的暂存内容，但无法读取磁盘文件：${error.message}`);
      }
      if (hasDraft && d.content !== entry.content) {
        if (d.savedContent !== entry.savedContent) {
          // Keep the original disk version so saving still detects the conflict.
          d.update(d.content, { text: entry.savedContent, mtime: entry.mtime });
          notify(t`${entry.path} 在暂存后已被外部修改；已保留暂存内容，保存时将检查冲突`);
        }
        d.update(entry.content);
        d.model.setValue(d.content);
      }
      Object.assign(d, { path: entry.path, viewState: entry.viewState });
      state.docs.set(d.path, d);
    }
    const active = state.docs.has(saved.active) ? saved.active : state.docs.keys().next().value;
    if (active) switchDoc(active);
  } catch (error) {
    sessionKey = '';
    notify(t`页面暂存不可用：${error.message}`);
  } finally {
    restoringSession = false;
  }
}
const core = window.MewEditorCore;
if (!core) throw new Error(t`MewEditorCore 未载入`);
const tagPanel = window.MewTagPanel;
if (!tagPanel) throw new Error(t`MewTagPanel 未载入`);
const { DocumentModel, MonacoController, languageForPath } = core;
let tagEditor;
let workbenchChordTimer = 0, workbenchChordPending = false;

function handleWorkbenchChord(event) {
  if (event.isComposing) return;
  const key = event.key.toLowerCase();
  if (workbenchChordPending) {
    if (['control', 'meta', 'shift', 'alt'].includes(key)) return;
    clearTimeout(workbenchChordTimer);
    workbenchChordPending = false;
    const action = !event.altKey && !event.shiftKey && { s: saveAll, u: () => closeAll(true), w: () => closeAll(false) }[key];
    if (!action) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    action();
    return;
  }
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || key !== 'k') return;
  event.preventDefault();
  event.stopImmediatePropagation();
  workbenchChordPending = true;
  clearTimeout(workbenchChordTimer);
  workbenchChordTimer = setTimeout(() => { workbenchChordPending = false; }, 2000);
}
function viewInReader() {
  const target = pages.get(state.path);
  if (!target) return;
  const url = new URL('../book/', location.href);
  url.search = new URLSearchParams({ v: target.book.id, p: target.page });
  window.open(url, '_blank', 'noopener');
}

async function api(url, options) {
  if (url.startsWith('/api/tree')) {
    const dir = new URL(url, location.href).searchParams.get('path');
    const prefix = dir ? dir + '/' : '';
    const items = new Map();
    for (const file of pages.keys()) {
      if (!file.startsWith(prefix)) continue;
      const [name, child] = file.slice(prefix.length).split('/');
      items.set(name, { name, path: prefix + name, type: child ? 'dir' : 'file' });
    }
    const entries = [...items.values()].sort((a, b) => a.type.localeCompare(b.type) ||
      a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { root: library.title + '/' + issueRoot, entries };
  }
  if (window.MEWBackend) return window.MEWBackend.api(url, options);
  return fetch(url, options).then(async r => {
    const type = r.headers.get("content-type") || "";
    const data = type.includes("json") ? await r.json() : await r.text();
    if (!r.ok || data.error) {
      const error = new Error(data.error || data);
      error.status = r.status;
      if (data && typeof data === 'object') Object.assign(error, data);
      throw error;
    }
    return data;
  });
}
function postJson(url, data) {
  return api(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data)
  });
}
function hasDirtyDocuments() {
  for (const d of state.docs.values()) if (d.dirty) return true;
  return false;
}
function doc() { return state.docs.get(state.path); }
async function openFile(rel) {
  await sessionReady;
  if (closing) return;
  const request = ++openRevision;
  if (state.docs.has(rel)) return switchDoc(rel);
  const epoch = loadEpoch;
  try {
    let loading = pendingOpens.get(rel);
    if (!loading) {
      loading = DocumentModel.load({
        read: async () => {
          const data = await api(`/api/file?path=${encodeURIComponent(rel)}`);
          return { ...data, ...documentOptions(data.path) };
        }
      });
      pendingOpens.set(rel, loading);
      loading.finally(() => {
        if (pendingOpens.get(rel) === loading) pendingOpens.delete(rel);
      }).catch(() => {});
    }
    const d = await loading;
    if (epoch !== loadEpoch) return;
    if (!state.docs.has(d.path)) state.docs.set(d.path, d);
    if (request === openRevision) switchDoc(d.path);
    else renderTabs();
  } catch (error) { notify(error.message); }
}
async function openSiblingFile(direction) {
  if (!(await core.saveBeforeNavigation(() => Boolean(doc()?.dirty), save))) return;
  if (!state.path) return notify("Open a file first");
  const request = ++openRevision;
  const parts = state.path.split("/");
  const currentName = parts.pop();
  const dir = parts.join("/");
  try {
    const data = await api(`/api/tree?path=${encodeURIComponent(dir)}`);
    if (request !== openRevision || closing) return;
    const files = data.entries.filter(entry => entry.type === "file");
    const currentIndex = files.findIndex(entry => entry.name === currentName);
    if (currentIndex < 0 || files.length < 2) return notify("No other file in this folder");
    const target = files[(currentIndex + direction + files.length) % files.length];
    await openFile(target.path);
  } catch (e) {
    notify(e.message);
  }
}

async function reviewFiles() {
  const current = state.path, dir = current.split('/').slice(0, -1).join('/');
  const data = await api(`/api/tree?path=${encodeURIComponent(dir)}`);
  return { current, files: data.entries.filter(entry => entry.type === 'file' && /\.html?$/i.test(entry.name)).map(entry => entry.path),
    async open(path) { await openFile(path); return state.path === path; } };
}

function openFileWindow() {
  if (!state.path) return notify("Open a file first");
  const url = new URL(location.href);
  url.searchParams.set("file", state.path);
  window.open(url, "_blank");
}
async function save({ model } = {}) {
  const d = model ? [...state.docs.values()].find(d => d.model === model) : doc();
  if (!d) return notify("Open a file first");
  try {
    const data = await d.save(d.content);
    renderDocumentState(d);
    notify(issueMode && !d.dirty ? t`已保存到本地：${data.path}` : `Saved ${data.path}${d.dirty ? "; newer edits remain unsaved" : ""}`);
    return !d.dirty;
  } catch (e) {
    notify(e.message);
    return false;
  }
}
async function saveAll() {
  for (const d of [...state.docs.values()]) {
    if (!d.dirty) continue;
    try {
      await d.save(d.content);
    } catch (e) {
      switchDoc(d.path); notify(e.message); return;
    }
  }
  renderDocumentState();
  notify(hasDirtyDocuments() ? "Saved snapshots; newer edits remain unsaved" : issueMode ? t`已全部保存到本地` : "Saved all");
}
function refreshPreview() {
  clearTimeout(previewTimer);
  if (!state.path) return;
  ui.renderPreview({
    path: state.path,
    cssText: state.cssText,
    html: editor.getValue(),
    rawUrl
  });
}
function openRaw() {
  if (state.path) {
    const { bg, ink } = ui.themeColors();
    if (window.MEWBackend) return window.MEWBackend.openRaw(state.path, editor.getValue(), state.cssText, { bg, ink });
    window.open(rawUrl(state.path), "_blank", "noopener");
  }
}
const externalCheckTimers = new Map();
async function checkExternalUpdate(path) {
  const d = state.docs.get(path);
  if (!d) return;
  try {
    const result = await d.refresh();
    if (state.docs.get(path) !== d) return;
    if (result === "conflict") notify(`External update pending for ${d.path}; close and reopen to reload`);
    else if (result === "updated") applyExternalUpdate(d);
    else if (result === "saved") renderDocumentState(d);
  } catch (e) {
    notify(`External file unavailable: ${d.path}`);
  }
}
function scheduleExternalUpdate(path) {
  clearTimeout(externalCheckTimers.get(path));
  externalCheckTimers.set(path, setTimeout(() => {
    externalCheckTimers.delete(path);
    checkExternalUpdate(path);
  }, 80));
}
function connectFileEvents() {
  const handleChange = change => {
    if (change.event === "ready" || !change.path) {
      for (const path of state.docs.keys()) scheduleExternalUpdate(path);
      checkCssUpdate();
    }
    if (change.path === "mewde.css") checkCssUpdate();
    if (state.docs.has(change.path)) scheduleExternalUpdate(change.path);
    if (change.event === "change" && change.path) return;
    ui.tree.scheduleRefresh();
  };
  if (window.MEWBackend) return window.MEWBackend.connectEvents(handleChange);
  const events = new EventSource("/api/events");
  events.onmessage = event => {
    let change;
    try { change = JSON.parse(event.data); } catch { return; }
    handleChange(change);
  };
}
async function checkCssUpdate() {
  try {
    const path = state.path;
    const css = pages.get(path)?.book.css;
    const text = await fetch(css ? rawUrl(css) : './mewde.css').then(r => r.text());
    if (path !== state.path) return;
    const changed = text !== state.cssText;
    state.cssText = text;
    if (changed) refreshPreview();
  } catch {}
}
// Each opened file owns one Monaco model and view state. All commands address
// this same document registry; ui.js owns its visual representation.
function documentOptions(path) {
  return {
    path, api: monaco, language: languageForPath(monaco, path),
    uri: monaco.Uri.from({ scheme: 'mew', path: '/' + path }),
    read: () => api(`/api/file?path=${encodeURIComponent(path)}`),
    write: value => postJson('/api/save', { path, ...value }),
    onChange: (d, wasDirty) => {
      if (wasDirty !== d.dirty) renderDocumentState(d);
      else scheduleSessionBackup();
      if (d === doc()) scheduleEditorRefresh();
    }
  };
}
function saveEditorView() {
  const d = doc();
  if (!d || editor.getModel() !== d.model) return;
  d.viewState = editor.saveViewState();
}
function renderDocumentState(changed = doc()) {
  if (changed !== doc()) return renderTabs();
  ui.renderDocumentState(changed, state.docs.values());
  scheduleSessionBackup();
}
function renderTabs() {
  ui.renderTabs(state.docs.values(), doc());
  scheduleSessionBackup();
}
function switchDoc(path) {
  saveEditorView();
  const d = state.docs.get(path);
  if (!d) return;
  state.path = path;
  source.setDocument(d);
  const language = d.model.getLanguageId();
  editor.updateOptions({
    readOnly: !d.editable,
    colorDecorators: ["html", "css", "scss", "less"].includes(language),
    defaultColorDecorators: language === "html" ? "never" : "auto"
  });
  const label = monaco.languages.getLanguages().find(item => item.id === language)?.aliases?.[0] || language;
  ui.setLanguage(`${label} · UTF-8`);
  if (d.viewState) editor.restoreViewState(d.viewState);
  checkCssUpdate();
  ui.tree.setActive(path); renderDocumentState(); refreshPreview(); editor.focus();
}
function scheduleEditorRefresh() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(refreshPreview, PREVIEW_DELAY);
}
function applyExternalUpdate(d) {
  // Also update inactive models; otherwise switching tabs could restore stale text.
  if (d.model && d.model.getValue() !== d.content) {
    const view = d === doc() ? editor.saveViewState() : null;
    d.model.setValue(d.content);
    if (view) editor.restoreViewState(view);
  }
  renderDocumentState();
  if (d === doc()) refreshPreview();
  notify(`Updated ${d.path}`);
}
function editTag(tag) {
  const current = doc();
  if (!current) return notify('Open a file first');
  if (current.editable) tagEditor.applyTag(tag);
}
async function closeDocs(paths) {
  if (closing) return;
  closing = true;
  ++openRevision;
  ++loadEpoch;
  pendingOpens.clear();
  const order = [...state.docs.keys()];
  const activePath = state.path;
  try {
    for (const path of paths) {
      const d = state.docs.get(path);
      if (!d) continue;
      if (d.dirty) {
        const choice = await ui.askClose(d);
        if (choice === 'cancel' || !choice) break;
        if (choice === 'save') {
          try { await d.saveUntilClean(); }
          catch (error) { notify(error.message); break; }
        }
      }
      if (state.docs.get(path) !== d) continue;
      if (doc() === d) { source.setDocument(null); state.path = ''; }
      state.docs.delete(path);
      clearTimeout(externalCheckTimers.get(path));
      externalCheckTimers.delete(path);
      d.dispose();
    }
    if (!doc()) {
      const i = order.indexOf(activePath);
      let next = null;
      for (let k = i - 1; k >= 0 && !next; k--) if (state.docs.has(order[k])) next = order[k];
      for (let k = i + 1; k < order.length && !next; k++) if (state.docs.has(order[k])) next = order[k];
      if (!next) next = state.docs.keys().next().value; 
      if (next) return switchDoc(next);
      else {
        source.setDocument(null);
        ui.clearPreview();
        ui.tree.setActive();
      }
    }
    renderDocumentState();
  } finally { closing = false; }
}
function closeAll(savedOnly = false) {
  const paths = [];
  for (const d of state.docs.values()) if (!savedOnly || !d.dirty) paths.push(d.path);
  return closeDocs(paths);
}
function setTheme(dark) {
  ui.setTheme(dark);
  core.setMonacoTheme(monaco, dark);
  refreshPreview();
}
async function initMonaco(editorApi) {
  monaco = editorApi;
  byId('newFileBtn').hidden = byId('saveAsBtn').hidden = true;
  const dark = localStorage.getItem('mewDark') === '1';
  source = new MonacoController(monaco, byId('monacoEditor'), {
    scale: ui.editorScale(), dark
  });
  tagEditor = new tagPanel.TagEditor(source);
  editor = source.editor;
  editor.addAction({
    id: 'mew.openReader', label: t`在阅读器中打开`,
    contextMenuGroupId: 'navigation', contextMenuOrder: 1,
    run: viewInReader
  });
  editor.onDidChangeCursorPosition(event => {
    ui.setPosition(event.position.lineNumber, event.position.column);
    scheduleSessionBackup();
  });
  editor.onDidScrollChange(scheduleSessionBackup);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, save);
  // Capture tag shortcuts and keep closed-find option keys from revealing Monaco's standalone widget.
  byId('monacoEditor').addEventListener('keydown', event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || !editor.hasTextFocus()) return;
    if (!event.altKey && !byId('instant').checked) return;
    const key = event.key.toLowerCase();
    const findVisible = editor.getDomNode()?.querySelector('.find-widget')?.classList.contains('visible');
    if (event.altKey && findVisible && ['c', 'w', 'r', 'p'].includes(key)) return;
    const tag = tagPanel.tagForKeyEvent(event);
    const suppressClosedFindOption = event.altKey && key === 'w';
    if (tag || suppressClosedFindOption) {
      event.preventDefault(); event.stopPropagation();
      if (tag) editTag(tag);
    }
  }, true);
  document.addEventListener('keydown', handleWorkbenchChord, true);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 's') { event.preventDefault(); if (!event.shiftKey) save(); }
  });
  ui.mountTagPanel(source, editTag, openSiblingFile);
  ui.bindWorkbench({
    importIssue: () => import('./issue.js').then(module => module.importIssue(state.docs, openFile, issueRoot)).catch(error => notify(error.message)),
    submitChanges: window.MEWBackend && (async () => {
      if (issueMode && hasDirtyDocuments()) {
        await saveAll();
        if (hasDirtyDocuments()) return;
      }
      await window.MEWBackend.submitChanges(state.path, checkExternalUpdate).catch(error => notify(error.message));
    }),
    save, saveAll,
    undo: () => source.undo(), redo: () => source.redo(), find: () => source.toggleFind(),
    navigate: openSiblingFile,
    openWindow: openFileWindow,
    closeAll,
    toggleDark() {
      const dark = !ui.isDark();
      setTheme(dark);
    },
    refreshPreview,
    openRaw,
    activePath: () => state.path,
    closeDocuments: closeDocs,
    moveTab(path, targetPath, after) {
      if (!state.docs.has(path) || path === targetPath || (targetPath && !state.docs.has(targetPath))) return;
      const entries = [...state.docs].filter(([key]) => key !== path);
      const index = targetPath ? entries.findIndex(([key]) => key === targetPath) + (after ? 1 : 0) : entries.length;
      entries.splice(index, 0, [path, state.docs.get(path)]);
      state.docs.clear();
      for (const [key, document] of entries) state.docs.set(key, document);
      renderTabs();
      persistSession();
    },
    activateDocument(path) { ++openRevision; switchDoc(path); }
  });
  setTheme(dark);
  sessionReady = restoreSession();
  await sessionReady;
  connectFileEvents();
  const file = new URLSearchParams(location.search).get('file');
  if (file) openFile(file);
  window.addEventListener('beforeunload', event => {
    persistSession();
    if (hasDirtyDocuments()) { event.preventDefault(); event.returnValue = ''; }
  });
  window.addEventListener('pagehide', persistSession);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistSession();
  });
  window.mewWorkbench = { editor, documents: state.docs, openFile, save, reviewFiles };
}
// The explorer does not depend on Monaco. Load it immediately so an editor
// loader failure or delay cannot leave the file tree blank.
ui.tree.configure({
  read: rel => api(`/api/tree?path=${encodeURIComponent(rel)}`),
  open: rel => editor ? openFile(rel) : notify(t`编辑器仍在加载`),
  activePath: () => state.path
});
ui.tree.refresh();
core.loadMonaco(new URL('../node_modules/monaco-editor/min/vs', location.href).href).then(initMonaco, error => {
  ui.showMonacoError(error);
});
