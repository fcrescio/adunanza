const theme = document.querySelector('#theme');
const savedTheme = localStorage.getItem('adunanza-theme');
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
if (theme) theme.addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme === 'dark' ||
    (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'light' : 'dark';
  localStorage.setItem('adunanza-theme', document.documentElement.dataset.theme);
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/static/sw.js', {scope:'/'}).catch(() => {});
const conversation = document.querySelector('#conversation');
const catalog = document.querySelector('#catalog');
const target = conversation || (catalog && !location.pathname.startsWith('/search') ? catalog : null);
if (target) {
  const filter = conversation ? 'thread=' + conversation.dataset.thread : 'board=' + encodeURIComponent(catalog.dataset.board);
  const events = new EventSource('/api/v1/events?' + filter + '&after=' + target.dataset.after);
  events.addEventListener('post', () => htmx.trigger(target, 'adunanza-refresh'));
}
