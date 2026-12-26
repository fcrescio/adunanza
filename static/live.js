const conversation = document.querySelector('#conversation');
if (conversation) {
  const events = new EventSource('/api/v1/events?thread=' + conversation.dataset.thread);
  events.addEventListener('post', async event => {
    const post = JSON.parse(event.data);
    if (document.getElementById('p' + post.post)) return;
    const response = await fetch(location.pathname);
    if (!response.ok) return;
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    const fresh = doc.querySelector('#conversation');
    if (fresh) conversation.replaceChildren(...fresh.children);
  });
}
const upload = document.querySelector('#upload');
if (upload) upload.addEventListener('submit', async event => {
  event.preventDefault();
  const response = await fetch(upload.action, {method:'POST', body:new FormData(upload)});
  const result = await response.json();
  upload.querySelector('output').textContent = response.ok ? 'Artifact #' + result.id : result.error;
});
