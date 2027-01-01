"""SPA with local editing or static Issue proposals."""
from importlib import import_module

import server


def advanced(exporting, settings, books, files, config):
    if exporting and not settings.get("issueUrl"):
        return
    settings["advanced"] = "issue" if exporting else "edit"
    monaco = server.local("node_modules/monaco-editor")
    assets = [server.local("editor/" + name) for name in (
        "index.html", "app.js", "library.js", "reader.html", "reader-app.js", "reader-ui.js",
        "reader.css", "titlebar-test-reader.json", "editor-core.js", "git-platform.js", "issue.js", "issue.css", "i18n.js",
        "styles.css", "ui.js", "tag-panel.js", "mewde.css", "titlebar-test.js", "titlebar-test-editor.json")]
    assets.extend(server.local("pdfdiff/" + name) for name in ("pdf-selection.js", "replacement-review.js", "replacement-review.css"))
    assets.append(monaco / "esm/vs/base/browser/ui/codicons/codicon/codicon.ttf")
    assets.extend([monaco / "LICENSE", monaco / "ThirdPartyNotices.txt"])
    assets.extend(file for file in (monaco / "min").rglob("*") if file.is_file())
    if not (monaco / "min/vs/loader.js").is_file():
        raise FileNotFoundError("Run npm install --omit=optional first")
    for file in assets:
        name = file.relative_to(server.ROOT).as_posix()
        if files.setdefault(name, file) != file:
            raise ValueError(f"资源重名 {name}")
    root = config.parent
    prefix = root.relative_to(server.ROOT).as_posix() if root.is_relative_to(server.ROOT) else ""
    settings.setdefault("issueRoot", "" if prefix == "." else prefix)
    if exporting:
        return
    reader = import_module("reader-server")
    pages = {name: files[name] for book in books.values() for name in book["files"].values()}
    return reader.create_app(reader.Library(config, pages))


if __name__ == "__main__":
    server.main(advanced)
