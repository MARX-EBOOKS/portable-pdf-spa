const natural = new Intl.Collator("en", { numeric: true });
function pageRank(page) {
  if (/^\d+$/.test(page)) return 4000;
  const roman = page.normalize("NFKC").toUpperCase();
  if (!/^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(roman)) return 4001;
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < roman.length; i++) {
    const value = values[roman[i]];
    total += value < values[roman[i + 1]] ? -value : value;
  }
  return total;
}

function comparePages(a, b) {
  return pageRank(a) - pageRank(b) || natural.compare(a, b);
}

export const library = await fetch('../mew-reader.json', { cache: 'no-store' }).then(response => response.json());
const { advanced, issueUrl, issueRoot } = library.settings;
export const pages = new Map();
for (const book of library.volumes) {
  for (const [page, file] of Object.entries(book.files)) pages.set(file, { book, page });
}
export function rawUrl(path, directory = false) {
  const name = path.split('/').map(encodeURIComponent).join('/');
  return new URL('../' + name + (directory && name ? '/' : ''), location.href).href;
}
export const issueMode = advanced === 'issue';
if (issueMode) {
  const url = new URL(issueUrl);
  for (const book of library.volumes) {
    book.pages = Object.keys(book.files).sort(comparePages).map(page => /^\d+$/.test(page) ? Number(page) : page);
    book.pdfUrl = book.pdf ? new URL(book.pdf, new URL('../', location.href)).href : '';
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid Issue URL');
  const provider = /\/-\/(issues|work_items)\/new/.test(url.pathname) ? 'gitlab' : 'github';
  window.MewIssueReader = {
    git: { provider, repository: url.pathname.replace(/\/(?:-\/)?(?:issues|work_items)\/new\/?$/, ''), branch: 'static',
      issueUrl, issueRoot, apiUrl: url.origin },
    volumes: library.volumes,
    settings(patch) {
      const key = 'mew.reader.settings';
      const settings = JSON.parse(localStorage.getItem(key) || '{}');
      if (patch) localStorage.setItem(key, JSON.stringify(Object.assign(settings, patch)));
      return { ...library.settings, ...settings };
    },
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
