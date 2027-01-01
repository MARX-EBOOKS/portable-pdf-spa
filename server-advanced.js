import path from "node:path";
import { start } from "./server.js";

await start(async ({ exporting, settings, books, bookRoot, add, addFolder, local }) => {
  if (exporting && !settings.issueUrl) return;
  settings.advanced = exporting ? "issue" : "edit";
  for (const name of ["index.html", "app.js", "library.js", "reader.html", "reader-app.js", "reader-ui.js",
        "reader.css", "titlebar-test-reader.json", "editor-core.js", "git-platform.js", "issue.js", "issue.css",
    "i18n.js", "styles.css", "ui.js", "tag-panel.js", "mewde.css", "titlebar-test.js", "titlebar-test-editor.json"])
    add("editor/" + name);
  for (const name of ["pdf-selection.js", "replacement-review.js", "replacement-review.css"]) add("pdfdiff/" + name);
  addFolder("node_modules/monaco-editor/min");
  add("node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.ttf");
  add("node_modules/monaco-editor/LICENSE");
  add("node_modules/monaco-editor/ThirdPartyNotices.txt");
  const relative = path.relative(import.meta.dirname, bookRoot);
  settings.issueRoot ??= relative.startsWith("..") || path.isAbsolute(relative) ? "" : relative.split(path.sep).join("/");
  if (exporting) return;
  const pages = new Set([...books.values()].flatMap(book => Object.values(book.files)));
  const { createEditor } = await import("./reader-server.js");
  return createEditor(bookRoot, pages, name => local(name, bookRoot));
});
