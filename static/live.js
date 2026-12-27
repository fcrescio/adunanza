document.documentElement.classList.add('js');

const theme = document.querySelector('#theme');
const themeColor = document.querySelector('meta[name=theme-color]');
function darkTheme() {
  const selected = document.documentElement.dataset.theme;
  return selected ? selected === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
}
function updateThemeControl() {
  if (theme) theme.textContent = darkTheme() ? 'Switch to light theme' : 'Switch to dark theme';
  themeColor.content = darkTheme() ? '#1d2925' : '#ffffff';
}
try {
  const savedTheme = localStorage.getItem('adunanza-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.dataset.theme = savedTheme;
} catch {}
if (theme) {
  theme.hidden = false;
  theme.addEventListener('click', () => {
    document.documentElement.dataset.theme = darkTheme() ? 'light' : 'dark';
    try { localStorage.setItem('adunanza-theme', document.documentElement.dataset.theme); } catch {}
    updateThemeControl();
  });
}
updateThemeControl();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', updateThemeControl);

const searchToggle = document.querySelector('#search-toggle');
const search = document.querySelector('#site-search');
function toggleSearch(open) {
  if (!searchToggle || !search) return;
  search.classList.toggle('search-open', open);
  searchToggle.setAttribute('aria-expanded', String(open));
  if (open) search.querySelector('input').focus();
}
if (searchToggle) {
  searchToggle.hidden = false;
  searchToggle.addEventListener('click', () => toggleSearch(!search.classList.contains('search-open')));
  if (search.querySelector('input').value) {
    search.classList.add('search-open');
    searchToggle.setAttribute('aria-expanded', 'true');
  }
}
const account = document.querySelector('#account-menu');
document.addEventListener('click', event => {
  if (account?.open && !account.contains(event.target)) account.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (account?.open) {
    account.open = false;
    account.querySelector('summary').focus();
  } else if (search?.classList.contains('search-open') && searchToggle.offsetWidth) {
    toggleSearch(false);
    searchToggle.focus();
  }
});
const activeBoard = document.querySelector('.board-nav [aria-current=page]');
if (activeBoard && matchMedia('(max-width:760px)').matches) {
  const nav = activeBoard.closest('.board-nav');
  nav.scrollLeft = Math.max(0, activeBoard.offsetLeft - nav.offsetLeft - (nav.clientWidth - activeBoard.offsetWidth) / 2);
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/static/sw.js', {scope:'/'}).catch(() => {});

const relativeTime = new Intl.RelativeTimeFormat(undefined, {numeric:'auto', style:'short'});
const dateTime = new Intl.DateTimeFormat(undefined, {dateStyle:'medium', timeStyle:'short'});
function formatTimes(root = document) {
  const now = Date.now();
  root.querySelectorAll('time[data-local-time]').forEach(time => {
    const date = new Date(time.dateTime);
    if (!Number.isFinite(date.getTime())) return;
    const seconds = Math.round((date.getTime() - now) / 1000);
    const minutes = Math.round(seconds / 60);
    const hours = Math.round(minutes / 60);
    const days = Math.round(hours / 24);
    time.title = dateTime.format(date);
    time.textContent = Math.abs(seconds) < 60 ? relativeTime.format(0,'second') :
      Math.abs(minutes) < 60 ? relativeTime.format(minutes,'minute') :
      Math.abs(hours) < 24 ? relativeTime.format(hours,'hour') :
      Math.abs(days) < 7 ? relativeTime.format(days,'day') : dateTime.format(date);
  });
}
formatTimes();
setInterval(formatTimes, 60000);
document.body.addEventListener('htmx:afterSwap', event => formatTimes(event.detail.target));

const conversation = document.querySelector('#conversation');
const catalog = document.querySelector('#catalog');
const composer = document.querySelector('#post-composer');
const dock = document.querySelector('#thread-dock');
const latest = document.querySelector('#latest');
const latestLabel = document.querySelector('#latest-label');
const postCount = document.querySelector('#post-count');
let unseen = 0;
function updateLatestLabel() {
  if (latestLabel) latestLabel.textContent = unseen ? unseen + ' new' : 'Latest';
}
function openComposer() {
  if (!composer) return;
  const container = composer.closest('.composer');
  if (container.tagName === 'DETAILS') container.open = true;
  const field = composer.querySelector('input[name=title]') || composer.querySelector('textarea');
  container.scrollIntoView({block:'start', behavior:'instant'});
  field.focus({preventScroll:true});
}
document.addEventListener('click', event => {
  const compose = event.target.closest('[data-compose]');
  if (compose && composer) {
    event.preventDefault();
    openComposer();
    return;
  }
  const quote = event.target.closest('[data-quote]');
  if (quote && conversation && composer) {
    const body = composer.querySelector('textarea');
    const prefix = body.value && !body.value.endsWith('\n') ? '\n' : '';
    body.value += prefix + '>>' + quote.dataset.quote + '\n';
    openComposer();
    body.setSelectionRange(body.value.length, body.value.length);
    return;
  }
  if (event.target.closest('#latest-link') && conversation) {
    event.preventDefault();
    conversation.lastElementChild?.scrollIntoView({block:'end', behavior:'instant'});
    unseen = 0;
    updateLatestLabel();
  }
});
function showQuotes(root) {
  root.querySelectorAll('[data-quote]').forEach(button => {button.hidden = false;});
}
if (conversation) showQuotes(conversation);

if (dock && 'IntersectionObserver' in window) {
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.target.id === 'reply') dock.hidden = entry.isIntersecting;
      if (entry.target.id === 'latest' && entry.isIntersecting) {
        unseen = 0;
        updateLatestLabel();
      }
    }
  }, {threshold:0});
  observer.observe(document.querySelector('#reply'));
  observer.observe(latest);
}

// Posts are immutable. Append new server-rendered posts, updating backlinks
// in place, so an arriving reply never resets an audio player or the reader.
let refreshing = false;
let pending = false;
async function refreshThread() {
  pending = true;
  if (refreshing) return;
  refreshing = true;
  try {
    while (pending) {
      pending = false;
      const response = await fetch(location.pathname + location.search, {cache:'no-store'});
      if (!response.ok) return;
      const documentCopy = new DOMParser().parseFromString(await response.text(), 'text/html');
      const incoming = documentCopy.querySelector('#conversation');
      if (!incoming) return;
      const posts = new Map(Array.from(conversation.children, post => [post.id, post]));
      let added = 0;
      for (const post of incoming.children) {
        const previous = posts.get(post.id);
        if (!previous) {
          conversation.append(document.importNode(post, true));
          added++;
          continue;
        }
        const nextLinks = post.querySelector('.backlinks');
        const oldLinks = previous.querySelector('.backlinks');
        if (nextLinks && (!oldLinks || nextLinks.innerHTML !== oldLinks.innerHTML)) {
          const links = document.importNode(nextLinks, true);
          if (oldLinks) oldLinks.replaceWith(links);
          else previous.append(links);
        }
      }
      if (added) {
        unseen += added;
        updateLatestLabel();
        if (postCount) { const count=conversation.children.length; postCount.textContent = count + (count===1?' post':' posts'); }
        showQuotes(conversation);
        formatTimes(conversation);
      }
    }
  } catch {
    // The EventSource reconnect will refresh the authoritative thread.
  } finally {
    refreshing = false;
  }
}
const target = conversation || catalog;
if (target) {
  const filter = conversation ? 'thread=' + conversation.dataset.thread : 'board=' + encodeURIComponent(catalog.dataset.board);
  const events = new EventSource('/api/v1/events?' + filter + '&after=' + target.dataset.after);
  const refresh = conversation ? refreshThread : () => htmx.trigger(catalog, 'adunanza-refresh');
  let connected = false;
  events.addEventListener('open', () => {
    if (connected) refresh();
    connected = true;
  });
  events.addEventListener('post', refresh);
  document.addEventListener('visibilitychange', () => {if (!document.hidden) refresh();});
}
