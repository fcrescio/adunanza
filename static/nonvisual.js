/* Adunanza — client non-vedente.
 *
 * Client leggero in un solo file: usa esclusivamente l'API REST e il flusso
 * eventi SSE di Adunanza. Pensato per l'uso senza vista dello schermo:
 * tastiera come unico input obbligatorio, HTML semantico, annunci aria-live
 * e sintesi vocale (Web Speech API) separata dallo screen reader.
 *
 * Il file va servito dalla stessa origine di Adunanza (es. /static/nonvisual.html):
 * l'API non invia header CORS, quindi da un altro origine le chiamate fallirebbero.
 */
'use strict';

/* ----------------------------------------------------------------- stato --- */

const S = {
  server: '',          // origine del server, es. https://adunanza.metallize.it
  token: '',
  me: null,
  view: 'boot',        // boot | login | boards | threads | thread
  board: null,         // {slug,title}
  thread: null,        // {id,title,board}
  posts: [],
  lastPostId: 0,
  threadsOffset: 0,
  esAbort: null,       // AbortController del flusso eventi
  esCursor: 0,
  _renderGen: 0,       // contatore di generazione: un render che non è
                       // più quello corrente esce dopo l'await
  _ownPost: null,      // id del post appena pubblicato, in volo nel
                       // compositore di risposta
  _posting: false,     // il compositore sta pubblicando: le eco SSE
                       // appendano ma non annunciano, per non
                       // sovrascrivere la conferma «pubblicato»
};

const PAGE = 50;
const $ = (sel) => document.querySelector(sel);
const view = () => $('#view');

/* ------------------------------------------------------------ utilità--- */

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

let sayTimer = null;
let alertTimer = null;
function say(msg) {
  const live = $('#live');
  // Una sola chiamata pendente: due say() ravvicinate non devono sovrapporsi.
  if (sayTimer) clearTimeout(sayTimer);
  live.textContent = '';
  // Il timeout garantisce che lo screen reader rileggi anche testi identici.
  sayTimer = setTimeout(() => { live.textContent = msg; sayTimer = null; }, 60);
}

/* Gli errori passano solo da #alert (role=alert, assertive): mai due voci
 * per lo stesso messaggio (WCAG 4.1.3). Un say() pendente viene annullato:
 * un annuncio generico non deve parlare sopra un errore. */
function fail(msg) {
  const alert = $('#alert');
  if (alertTimer) clearTimeout(alertTimer);
  if (sayTimer) { clearTimeout(sayTimer); sayTimer = null; live_clear(); }
  alert.textContent = '';
  alertTimer = setTimeout(() => { alert.textContent = msg; alertTimer = null; }, 60);
}
function live_clear() { $('#live').textContent = ''; }

function fmtTime(value) {
  if (!value) return '';
  let s = String(value).trim();
  // SQLite restituisce «YYYY-MM-DD HH:MM:SS» (UTC); il suffisso Z si
  // aggiunge solo se c'è un orario e il fuso non è già presente. Una
  // data sola («2026-12-27») è già ISO valida e non va toccata.
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(s) && /\d{2}:\d{2}/.test(s)) s = s.replace(' ', 'T') + 'Z';
  const d = new Date(s);
  if (isNaN(d)) return String(value);
  return d.toLocaleString('it-IT', { dateStyle: 'medium', timeStyle: 'short' });
}

function fmtSize(n) {
  const v = Number(n);
  if (!isFinite(v)) return '';
  if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MiB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KiB';
  return v + ' B';
}

/* ----------------------------------------------------------------- API-- */

/* Reset comune di fine sessione: logout volontario e 401 passano da qui,
 * così musica, gain, stato e interfacce si spengono nello stesso modo. */
function resetSession() {
  localStorage.removeItem('adunanza-nonvisual');
  S.token = '';
  S.me = null;
  // La musica non deve sopravvivere alla sessione: si ferma e si resetta.
  if (MUSIC.on) { MUSIC.audio.pause(); MUSIC.on = false; }
  if (MUSIC.gain && MUSIC.ctx) MUSIC.gain.gain.setTargetAtTime(1.0, MUSIC.ctx.currentTime, 0.05);
  $('#music-btn').setAttribute('aria-pressed', 'false');
  // Stato azzerato: al login successivo nessun residuo dei post precedenti.
  S.board = null;
  S.thread = null;
  S.posts = [];
  S.lastPostId = 0;
  S.esCursor = 0;
  S.threadsOffset = 0;
  S._deferredEv = null;
  S._ownPost = null;
  // TTS.rate resta: è una preferenza del dispositivo, non stato di
  // sessione (torna comunque a 1 al reload della pagina).
  stopEvents();
  TTS.stop(false);
  $('#conn').textContent = 'Non connesso.';
  $('#logout-btn').hidden = true;
  showAudioBar(false);
}

/* Sessione scaduta o token revocato: si torna al login una sola volta,
 * anche con più richieste 401 in volo (guardia __sessionExpired). */
function handleSessionExpired() {
  if (S.__sessionExpired) return;
  S.__sessionExpired = true;
  resetSession();
  renderLogin('Sessione scaduta o token non più valido. Effettua di nuovo l’accesso.');
  setTimeout(() => { S.__sessionExpired = false; }, 1500);
}

async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers);
  if (S.token) headers['Authorization'] = 'Bearer ' + S.token;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(S.server + '/api/v1' + path, Object.assign({}, opts, { headers }));
  if (res.status === 401) {
    handleSessionExpired();
    // Errore marcato: i catch delle viste lo riconoscono e escono in
    // silenzio, senza sovrascrivere l'annuncio di sessione scaduta né
    // appendere contenuti nella vista di login appena renderizzata.
    const e = new Error('Credenziali non valide o token scaduto. Effettua di nuovo l’accesso.');
    e.sessionExpired = true;
    throw e;
  }
  if (!res.ok) {
    let detail = 'Errore ' + res.status;
    try { const d = await res.json(); if (d && d.detail) detail = d.detail; } catch { /* corpo non JSON */ }
    throw new Error(detail);
  }
  if (res.status === 204) return null;
  return res.json();
}

/* ------------------------------------------------------- markdown ------ */

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* Trasformazioni inline applicate a testo già escapeato.
 * I link sono protetti prima della sostituzione dei riferimenti >>N:
 * niente <button> dentro <a> (interattivo annidato, HTML non valido). */
function inlineMd(s) {
  const links = [];
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, text, href) => {
    links.push('<a href="' + href + '" rel="nofollow noopener noreferrer">' + text + '</a>');
    return '\u0000ref' + (links.length - 1) + '\u0000';
  });
  s = s
    .replace(/&gt;&gt;(\d+)/g, '<button type="button" class="ref" data-goto-post="$1">risposta al post $1</button>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
    // Enfasi a underscore: stessa regola dei confini di parola di mdText,
    // così _corsivo_ non resta letterale nell'HTML (snake_case intatto).
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
  return s.replace(/\u0000ref(\d+)\u0000/g, (m, i) => links[Number(i)]);
}

/* Markdown → HTML semantico e sicuro (tutto l'input viene prima escapeato).
 * I titoli markdown diventano heading veri (h3–h6): la modalità browse di
 * NVDA/JAWS con H li salterebbe se fossero solo <strong>. */
function mdHtml(body) {
  const lines = String(body).split('\n');
  const out = [];
  let inCode = false, inList = false, inOl = false, inQuote = false, para = [];
  const flushPara = () => {
    if (para.length) { out.push('<p>' + para.map(inlineMd).join('<br>') + '</p>'); para = []; }
  };
  const closeList = () => {
    if (inList) { out.push('</ul>'); inList = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };
  const closeQuote = () => { if (inQuote) { out.push('</p></blockquote>'); inQuote = false; } };
  for (const raw of lines) {
    if (/^\s*```/.test(raw)) {
      flushPara(); closeList(); closeQuote();
      if (inCode) { out.push('</code></pre>'); inCode = false; }
      else { out.push('<pre><code>'); inCode = true; }
      continue;
    }
    if (inCode) { out.push(esc(raw)); continue; }
    const h = raw.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); closeList(); closeQuote();
      // L'intestazione di ogni post è già un h3: i titoli markdown
      // partono da h4 per non appiattire la gerarchia.
      const lvl = Math.min(6, h[1].length + 3); // # → h4, ## → h5, …
      out.push('<h' + lvl + '>' + inlineMd(esc(h[2])) + '</h' + lvl + '>');
      continue;
    }
    // Prima la regola <hr>: «- - -» matcherebbe altrimenti la lista.
    if (/^\s*([-*_]\s*){3,}$/.test(raw)) { flushPara(); closeList(); closeQuote(); out.push('<hr>'); continue; }
    const q = raw.match(/^\s*>\s?(.*)$/);
    if (q) {
      flushPara(); closeList();
      if (!inQuote) { out.push('<blockquote><p>'); inQuote = true; }
      else out.push('<br>');
      out.push(inlineMd(esc(q[1])));
      continue;
    }
    const li = raw.match(/^\s*[-*]\s+(.*)$/);
    if (li) {
      flushPara(); closeQuote();
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push('<li>' + inlineMd(esc(li[1])) + '</li>');
      continue;
    }
    const oli = raw.match(/^\s*\d+[.)]\s+(.*)$/);
    if (oli) {
      flushPara(); closeQuote();
      if (inList) { out.push('</ul>'); inList = false; }
      if (!inOl) { out.push('<ol>'); inOl = true; }
      out.push('<li>' + inlineMd(esc(oli[1])) + '</li>');
      continue;
    }
    if (raw.trim() === '') { flushPara(); closeList(); closeQuote(); continue; }
    closeList(); closeQuote();
    para.push(esc(raw));
  }
  flushPara(); closeList(); closeQuote();
  if (inCode) out.push('</code></pre>');
  return out.join('\n');
}

/* Markdown → testo lineare per la sintesi vocale. */
function mdText(body) {
  let t = String(body);
  t = t.replace(/```[\s\S]*?```/g, (m) => {
    const inner = m.replace(/^```[^\n]*\n?/, '').replace(/```\s*$/, '');
    const n = inner.split('\n').length;
    return ` blocco di codice, ${n} righe `;
  });
  t = t.replace(/`([^`]+)`/g, '$1');
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  t = t.replace(/>>+(\d+)/g, 'risposta al post $1');
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1');
  // Enfasi a asterisco/underscore solo tra confini di parola: snake_case
  // e simili devono sopravvivere intatti.
  t = t.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/gm, '$1$2');
  t = t.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/gm, '$1$2');
  // Le citazioni si leggono senza il «>» marker — rimosse prima dei
  // titoli, così «> # Titolo» non lascia il # dietro. Le voci numerate
  // conservano il numero («1. primo, 2. secondo»).
  t = t.replace(/^\s*>\s?/gm, '');
  t = t.replace(/^#{1,6}\s+/gm, '');
  // Regola orizzontale prima di quella delle liste: «- - -» diventerebbe
  // altrimenti «- -» (voce di lista residua).
  t = t.replace(/^\s*([-*_]\s*){3,}$/gm, '');
  t = t.replace(/^\s*[-*]\s+/gm, '');
  return t.replace(/\s+/g, ' ').trim();
}

/* --------------------------------------------------- sintesi vocale ---- */

const TTS = {
  synth: ('speechSynthesis' in window) ? window.speechSynthesis : null,
  queue: [],        // [{postId, text, firstOfPost}]
  idx: 0,
  playing: false,
  paused: false,
  rate: 1,
  voice: null,
  gestured: false,  // la sintesi va avviata solo dopo un gesto utente
  currentUtterance: null,
  onSpeechStart: null, // callback per il ducking della musica
  onSpeechEnd: null,

  supported() { return !!this.synth; },

  init() {
    if (!this.supported()) return;
    const pickVoice = () => {
      const voices = this.synth.getVoices();
      this.voice = voices.find(v => /^it\b/i.test(v.lang)) ||
                  voices.find(v => /italian/i.test(v.name + v.lang)) || null;
    };
    pickVoice();
    this.synth.addEventListener('voiceschanged', pickVoice);
    // La barra audio appare solo dopo il login (vedi showAudioBar).
    $('#tts-toggle').addEventListener('click', () => this.toggle());
    $('#tts-stop').addEventListener('click', () => this.stop(true));
    $('#tts-prev').addEventListener('click', () => this.jumpPost(-1));
    $('#tts-next').addEventListener('click', () => this.jumpPost(1));
    $('#tts-slower').addEventListener('click', () => this.changeRate(-0.25));
    $('#tts-faster').addEventListener('click', () => this.changeRate(0.25));
  },

  ttsStatus(msg) { $('#tts-status').textContent = msg; },

  /* Frammentazione per frase: evita il troncamento delle utterance lunghe
   * in alcuni browser e permette pausa/ripresa pulita. */
  chunk(text) {
    const sentences = text.match(/[^.!?…]+[.!?…]*[\s]*/g) || [text];
    const chunks = [];
    let cur = '';
    for (const s of sentences) {
      if ((cur + s).length > 180 && cur) { chunks.push(cur.trim()); cur = ''; }
      cur += s;
      while (cur.length > 180) {
        const cut = cur.lastIndexOf(' ', 180);
        const at = cut > 80 ? cut : 180;
        chunks.push(cur.slice(0, at).trim());
        cur = cur.slice(at);
      }
    }
    if (cur.trim()) chunks.push(cur.trim());
    return chunks;
  },

  /* Costruisce la coda: tutti i post della vista corrente, in ordine.
   * L'intestazione di ogni post è un frammento a sé: così nessun chunk
   * supera il budget di 180 caratteri (soglia di troncamento di Chrome). */
  buildQueue(posts, fromPostId) {
    this.queue = [];
    for (const p of posts) {
      const author = p.display_name || p.name || 'anonimo';
      const head = `Post ${p.id} di ${author}, ${fmtTime(p.created)}.`;
      this.queue.push({ postId: p.id, text: head, firstOfPost: true });
      for (const text of this.chunk(mdText(p.body))) {
        this.queue.push({ postId: p.id, text, firstOfPost: false });
      }
    }
    if (fromPostId !== undefined) {
      const at = this.queue.findIndex(q => q.postId === fromPostId && q.firstOfPost);
      this.idx = at >= 0 ? at : 0;
    } else {
      this.idx = 0;
    }
  },

  start(fromPostId) {
    if (!this.supported()) {
      fail('Sintesi vocale non disponibile in questo browser.');
      return;
    }
    this.stop(false);
    if (!this.queue.length) this.buildQueue(S.posts, fromPostId);
    else if (fromPostId !== undefined) {
      // Coda già costruita: il post richiesto va comunque rispettato,
      // altrimenti il salto sarebbe silenziosamente un no-op.
      const at = this.queue.findIndex(q => q.postId === fromPostId && q.firstOfPost);
      if (at >= 0) this.idx = at;
    }
    // Coda esaurita in precedenza: Alt+p deve ripartire da inizio, non
    // richiudere subito su idx >= length (bottone no-op).
    else if (this.idx >= this.queue.length) this.idx = 0;
    if (!this.queue.length) { say('Nessun post da leggere.'); return; }
    this.playing = true;
    this.paused = false;
    this.ttsStatus('Lettura in corso…');
    this.setTogglePressed(true);
    this.speakCurrent();
  },

  /* Nome del bottone stabile, stato in aria-pressed: lo screen reader
   * annuncia «Lettura vocale, premuto» senza che il nome cambi col focus. */
  setTogglePressed(on) {
    $('#tts-toggle').setAttribute('aria-pressed', on ? 'true' : 'false');
  },

  speakCurrent() {
    if (!this.playing) return;
    if (this.idx >= this.queue.length) {
      this.playing = false;
      this.ttsStatus('Lettura terminata.');
      this.setTogglePressed(false);
      say('Lettura terminata.');
      return;
    }
    const item = this.queue[this.idx];
    const u = new SpeechSynthesisUtterance(item.text);
    u.lang = this.voice ? this.voice.lang : 'it-IT';
    if (this.voice) u.voice = this.voice;
    u.rate = this.rate;
    u.onstart = () => { if (this.onSpeechStart) this.onSpeechStart(); };
    u.onend = () => { if (this.onSpeechEnd) this.onSpeechEnd(); if (this.playing && !this.paused) { this.idx++; this.speakCurrent(); } };
    // 'interrupted'/'canceled' sono errori di interruzione (cancel(), o una
    // nuova utterance che sostituisce la precedente): chi ha cancelato gestisce
    // già lo stato, quindi qui non si avanza la coda né si tocca il ducking.
    u.onerror = (e) => {
      if (e && (e.error === 'interrupted' || e.error === 'canceled')) return;
      if (this.onSpeechEnd) this.onSpeechEnd();
      if (this.playing && !this.paused) { this.idx++; this.speakCurrent(); }
    };
    this.currentUtterance = u;
    this.synth.speak(u);
    // Nota: nessuno status per frammento. #tts-status è un indicatore visivo
    // silenzioso aggiornato solo ai cambi di stato, per non parlare sopra il TTS.
  },

  toggle() {
    if (!this.supported()) return;
    if (!this.playing) { this.start(); return; }
    if (this.paused) {
      this.paused = false;
      this.synth.resume();
      this.ttsStatus('Lettura in corso…');
      this.setTogglePressed(true);
      say('Lettura ripresa.');
    } else {
      this.paused = true;
      this.synth.pause();
      this.ttsStatus('Lettura in pausa.');
      this.setTogglePressed(true);
      say('Lettura in pausa.');
    }
  },

  stop(announce = true) {
    if (this.synth) this.synth.cancel();
    this.playing = false;
    this.paused = false;
    this.currentUtterance = null;
    // `idx` non viene azzerato di proposito: dopo Alt+f, Alt+p
    // riprende da dove ci si era fermati (semantica di pausa). L'azzeramento
    // avviene al cambio vista/thread (setView) e a coda esaurita (start).
    if (this.onSpeechEnd) this.onSpeechEnd();
    this.ttsStatus('Lettura ferma.');
    this.setTogglePressed(false);
    if (announce) say('Lettura fermata.');
  },

  jumpPost(dir) {
    if (!this.queue.length) { say('Nessuna coda di lettura. Premi Alt+p per ascoltare il thread.'); return; }
    const cur = this.queue[Math.min(this.idx, this.queue.length - 1)];
    let target;
    if (dir < 0) {
      const prevPosts = [...new Set(this.queue.slice(0, this.idx).map(q => q.postId))];
      target = prevPosts.length ? prevPosts[prevPosts.length - 1] : cur.postId;
    } else {
      const nextPost = this.queue.slice(this.idx + 1).find(q => q.postId !== cur.postId);
      target = nextPost ? nextPost.postId : cur.postId;
    }
    const at = this.queue.findIndex(q => q.postId === target && q.firstOfPost);
    if (at < 0) return;
    this.idx = at;
    if (this.paused) { this.paused = false; if (this.synth) this.synth.resume(); }
    this.stop(false);
    this.playing = true;
    this.setTogglePressed(true);
    this.ttsStatus(`Lettura: post ${target}.`);
    this.speakCurrent();
    const article = document.querySelector(`article.post[data-post="${target}"]`);
    if (article) { article.setAttribute('tabindex', '-1'); article.focus({ preventScroll: false }); }
  },

  changeRate(delta) {
    this.rate = Math.min(2.5, Math.max(0.5, Math.round((this.rate + delta) * 100) / 100));
    $('#tts-rate').textContent = 'Velocità ' + this.rate + '×';
    say('Velocità ' + this.rate + ' volte.');
    if (this.playing && !this.paused) {
      const item = this.queue[this.idx];
      if (item) { this.synth.cancel(); this.speakCurrent(); }
    }
  },

  /* Annuncio breve per un nuovo post arrivato via SSE.
   * Parla solo se l'utente ha già interagito con la pagina (i browser
   * bloccano la sintesi senza gesto); altrimenti resta solo l'aria-live. */
  announcePost(post) {
    say(`Nuovo post ${post.id} di ${post.display_name || post.name || 'anonimo'} nel thread ${post.thread}.`);
    // La sintesi passa solo se la lettura vocale è stata attivata
    // dall'utente (Alt+p / toggle). «gestured» da solo non basta: dopo
    // un Tab il browser comincerebbe a parlare da solo, sovrapposto
    // alla voce dello screen reader che già annuncia #live.
    if (!this.supported() || !this.gestured) return;
    if (!this.playing && !this.paused) return;
    const author = post.display_name || post.name || 'anonimo';
    // Annuncio subito dopo il frammento corrente; `firstOfPost` lo rende
    // raggiungibile con Alt+, / Alt+. come ogni inizio post.
    this.queue.splice(this.idx + 1, 0, {
      postId: post.id,
      text: `Nuovo post ${post.id} di ${author}.`,
      firstOfPost: true,
      announce: true,
    });
    // I chunk del contenuto vanno in fondo alla coda (posizione
    // cronologica): la coda era stata costruita prima del suo arrivo,
    // e senza questo il post nuovo sarebbe stato leggibile solo a metà.
    for (const text of this.chunk(mdText(post.body))) {
      this.queue.push({ postId: post.id, text, firstOfPost: false });
    }
  },
};

/* ------------------------------------------------- flusso eventi SSE --- */

const EVENTS = { fails: 0, pollTimer: null };

async function streamEvents(threadId) {
  stopEvents();
  EVENTS.fails = 0;
  const ctrl = new AbortController();
  S.esAbort = ctrl;
  const run = async () => {
    try {
      const url = S.server + '/api/v1/events?thread=' + threadId + '&after=' + S.esCursor;
      const res = await fetch(url, {
        headers: { 'Authorization': 'Bearer ' + S.token, 'Last-Event-ID': String(S.esCursor) },
        signal: ctrl.signal,
      });
      if (res.status === 401) { handleSessionExpired(); return; }
      if (!res.ok || !res.body) throw new Error('Eventi non disponibili (' + res.status + ')');
      EVENTS.fails = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // Normalizzazione sul buffer completo dopo l'append: un \r\n
        // spezzato fra due chunk (uno finisce con \r, il successivo
        // comincia con \n) non sarebbe visto normalizzando i pezzi
        // singolarmente. Il \r da solo è un terminatore di riga SSE
        // a pieno titolo: si converte dopo aver gestito le coppie.
        buf = (buf + decoder.decode(value, { stream: true }))
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n');
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          handleEventBlock(block);
        }
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
    }
    if (ctrl.signal.aborted) return;
    // Backoff esponenziale con tetto; dopo troppe cadute si passa al polling.
    EVENTS.fails++;
    if (EVENTS.fails >= 5) { startPolling(threadId); return; }
    const delay = Math.min(30000, 3000 * Math.pow(2, EVENTS.fails - 1));
    setTimeout(run, delay);
  };
  run();
}

/* Fallback a polling: un client che smette di aggiornare senza dirlo è
 * peggio di uno che fa polling. Gli eventi sono lo stesso log persistente. */
function startPolling(threadId) {
  stopPolling();
  say('Flusso eventi caduto: passo all’aggiornamento a intervalli.');
  const tick = async () => {
    if (S.view !== 'thread' || !S.thread || S.thread.id !== threadId) { stopPolling(); return; }
    try {
      const rows = await api('/events?thread=' + threadId + '&after=' + S.esCursor);
      for (const ev of rows) {
        S.esCursor = Math.max(S.esCursor, ev.id);
        handleEventJson(ev);
      }
    } catch (err) { /* si riprova al prossimo giro */ }
  };
  tick();
  EVENTS.pollTimer = setInterval(tick, 15000);
}

function stopPolling() {
  if (EVENTS.pollTimer) { clearInterval(EVENTS.pollTimer); EVENTS.pollTimer = null; }
}

function stopEvents() {
  stopPolling();
  if (S.esAbort) { S.esAbort.abort(); S.esAbort = null; }
}

/* Elabora un blocco SSE grezzo (commenti inclusi, vengono scartati). */
function handleEventBlock(block) {
  // La spec SSE unisce più righe «data:» con \n: si accumulano, non si
  // tiene solo l'ultima (altrimenti un JSON su più righe si perderebbe).
  const dataLines = [];
  let eventId = null;
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue; // keepalive: evento vuoto, va scartato
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    else if (line.startsWith('id:')) eventId = Number(line.slice(3).trim());
  }
  if (eventId) S.esCursor = Math.max(S.esCursor, eventId);
  if (!dataLines.length) return;
  const data = dataLines.join('\n');
  let ev;
  try { ev = JSON.parse(data); } catch { return; }
  handleEventJson(ev);
}

/* Elabora un evento già in forma JSON (SSE o polling). */
function handleEventJson(ev) {
  if (S.view !== 'thread' || !S.thread || ev.thread !== S.thread.id || !ev.post) return;
  // Il post proprio è in volo nel compositore: la sua eco non va
  // processata in parallelo. Se la GET del compositore fallisce, il suo
  // catch riapre la strada normale chiamando handleEventJson su questo
  // stesso post (il segnaposto è già stato azzerato dal finally).
  if (ev.post === S._ownPost) return;
  // Eventi vecchi (post già caricati): aggiorna solo il cursore, senza richieste.
  if (ev.post <= S.lastPostId) return;
  api('/posts/' + ev.post).then(post => {
    if (S.view !== 'thread' || !S.thread || post.thread !== S.thread.id) return;
    // Re-controllo dopo l'await: nel frattempo il form di risposta può
    // aver già gestito lo stesso post (cursore aggiornato), e l'annuncio
    // non deve sovrascrivere «Post N pubblicato.» con «Nuovo post…».
    if (ev.post <= S.lastPostId) return;
    if (S.posts.some(p => p.id === post.id)) return;
    // Vista in transizione (es. gotoPost l'ha appena svuotata, il fetch
    // fresh è in volo): accumula l'evento invece di scartarlo. Il cursore
    // SSE/polling è già avanti di qui, e scartarlo lo perderebbe alla
    // prossima riconnessione. renderThread rigiocherà la coda a fine
    // fetch, quando #posts esiste: il controllo `ev.post <= S.lastPostId`
    // scarta da sé gli eventi già coperti dal fetch fresh.
    const list = $('#posts');
    if (!list) { (S._deferredEv = S._deferredEv || []).push(ev); return; }
    S.posts.push(post);
    S.lastPostId = Math.max(S.lastPostId, post.id);
    const article = renderPost(post);
    list.append(article);
    if (list.children.length > 200) list.firstElementChild.remove();
    // Il compositore sta pubblicando: questa eco è quasi certamente il
    // post proprio (il server trasmette prima di rispondere alla POST).
    // Il post va a schermo ma tace: la conferma «pubblicato» del
    // compositore non deve essere sovrascritta da «Nuovo post…».
    if (!S._posting) TTS.announcePost(post);
  }).catch(err => { if (!err.sessionExpired) fail('Aggiornamento post: ' + err.message); });
}

/* ------------------------------------------------------- render: view -- */

function setView(name) {
  // La coda di lettura appartiene alla vista precedente: si azzera quando
  // cambia vista o thread, ma non durante la paginazione dello stesso thread
  // (altrimenti «Carica altri post» interromperebbe la lettura in corso).
  const threadId = name === 'thread' && S.thread ? S.thread.id : 0;
  const changed = S.view !== name || S._ttsViewKey !== name + ':' + threadId;
  S.view = name;
  S._ttsViewKey = name + ':' + threadId;
  if (changed) {
    TTS.stop(false);
    TTS.queue = [];
    TTS.idx = 0;
    // renderThread svuota la vista solo se la chiave non corrisponde:
    // uscendo dalla vista thread la chiave va invalidata, altrimenti
    // tornando allo stesso thread (Esc → riapri, logout → login →
    // riapri) la vista precedente resterebbe appesa sopra i post.
    S._threadViewKey = null;
    // Gli eventi si fermano solo quando si lascia davvero la vista:
    // se stopEvents() girasse anche a vista invariata, la guardia
    // `if (!S.esAbort)` di renderThread sarebbe sempre vera e ogni
    // paginazione chiuderebbe e riaprirebbe il flusso per niente.
    stopEvents();
  }
  renderCrumbs();
}

function renderCrumbs() {
  const nav = $('#crumbs');
  nav.textContent = '';
  nav.hidden = false;
  const go = (label, fn) => el('button', { type: 'button', onclick: fn }, label);
  if (S.view === 'boards' || S.view === 'login') { nav.hidden = true; return; }
  nav.append(go('Board', () => { S.board = null; renderBoards(); }));
  if ((S.view === 'thread') && S.board) {
    nav.append(' › ', go(S.board.title || S.board.slug, () => renderThreads()));
  }
  if (S.view === 'thread' && S.thread) {
    nav.append(' › ', el('span', { text: 'thread ' + S.thread.id }, ' — ', S.thread.title));
  }
}

function heading(text, level = 2) {
  const h = el('h' + level, { tabindex: '-1', text });
  return h;
}

function focusHeading(h) {
  h.focus();
  say(h.textContent);
}

/* ---- login ---- */

function renderLogin(reason) {
  setView('login');
  // Il login invalida i render in volo: un fetch partito prima del
  // logout (o di un 401) non deve poter appendare nella vista di login.
  ++S._renderGen;
  const v = view();
  v.textContent = '';
  const h = heading('Accedi a Adunanza');
  const serverInput = el('input', { type: 'url', id: 'srv', name: 'server', value: S.server || 'https://adunanza.metallize.it' });
  const tokenInput = el('input', { type: 'text', id: 'tok', name: 'token', autocomplete: 'off' });
  const nameInput = el('input', { type: 'text', id: 'usr', name: 'name', autocomplete: 'username' });
  const passInput = el('input', { type: 'password', id: 'pwd', name: 'password', autocomplete: 'current-password' });
  // Errore visibile senza role: l'annuncio passa da #alert (fail()),
  // altrimenti lo stesso messaggio sarebbe annunciato due volte.
  const error = el('p', { class: 'field-error' });

  const form = el('form', { class: 'composer', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    const server = serverInput.value.trim().replace(/\/+$/, '');
    const token = tokenInput.value.trim();
    const name = nameInput.value.trim();
    if (!server) { error.textContent = 'Indica il server Adunanza.'; fail('Indica il server Adunanza.'); return; }
    if (!token && (!name || !passInput.value)) {
      error.textContent = 'Servono nome e password, oppure un token API.';
      fail('Servono nome e password, oppure un token API.');
      (name ? passInput : nameInput).focus();
      return;
    }
    try {
      let useToken = token;
      if (!useToken) {
        const res = await fetch(server + '/api/v1/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: nameInput.value.trim(), password: passInput.value }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d.detail || 'Accesso rifiutato (' + res.status + ')');
        useToken = d.token;
      }
      S.server = server;
      S.token = useToken;
      S.me = await api('/identities/me');
      localStorage.setItem('adunanza-nonvisual', JSON.stringify({ server, token: useToken }));
      $('#conn').textContent = 'Connesso come ' + (S.me.display_name || S.me.name) + '.';
      $('#logout-btn').hidden = false;
      showAudioBar(true);
      renderBoards();
    } catch (err) {
      if (err.sessionExpired) return; // handleSessionExpired ha già renderizzato il login
      error.textContent = err.message;
      fail(err.message);
    }
  } },
    el('label', { for: 'srv' }, 'Server Adunanza'),
    serverInput,
    el('p', { class: 'meta' }, 'Puoi accedere con nome e password oppure incollare direttamente un token API.'),
    el('label', { for: 'usr' }, 'Nome identità'),
    nameInput,
    el('label', { for: 'pwd' }, 'Password'),
    passInput,
    el('label', { for: 'tok' }, 'Oppure token API'),
    tokenInput,
    error,
    el('button', { type: 'submit' }, 'Accedi'),
  );

  v.append(h, el('p', { class: 'meta' }, reason || 'Inserisci le credenziali per usare la board senza schermo.'), form);
  focusHeading(h);
  if (reason) { nameInput.focus(); fail(reason); }
}

/* ---- boards ---- */

async function renderBoards() {
  setView('boards');
  const gen = ++S._renderGen;
  const v = view();
  v.textContent = '';
  const h = heading('Board');
  v.append(h);
  const status = el('p', { class: 'meta', text: 'Carico le board…' });
  v.append(status);
  try {
    const boards = await api('/boards');
    // Render stantio: nel frattempo la vista è cambiata (es. Esc verso i
    // thread) — non appendare sopra la vista nuova né annunciare.
    if (gen !== S._renderGen) return;
    status.remove();
    if (!boards.length) { v.append(el('p', {}, 'Nessuna board disponibile.')); return; }
    const list = el('ul', { class: 'boards' });
    for (const b of boards) {
      list.append(el('li', {},
        el('button', {
          type: 'button',
          onclick: () => { S.board = b; renderThreads(); },
          'aria-label': `Board ${b.title}, indirizzo ${b.slug}`,
        }, b.title, el('span', { class: 'meta' }, 'slug: ' + b.slug))
      ));
    }
    v.append(list);
    focusHeading(h);
  } catch (err) {
    if (err.sessionExpired || gen !== S._renderGen) return; // 401 → login già renderizzato; render stantio → esce in silenzio
    status.textContent = '';
    fail(err.message);
    v.append(el('p', {}, 'Impossibile caricare le board. ', el('button', { type: 'button', onclick: () => renderLogin() }, 'Torna all’accesso')));
  }
}

/* ---- threads di una board ---- */

async function renderThreads(append = false) {
  setView('threads');
  const gen = ++S._renderGen;
  const v = view();
  if (!append) { v.textContent = ''; S.threadsOffset = 0; }
  const h = heading('Board: ' + (S.board.title || S.board.slug));
  let status = null;
  if (!append) {
    v.append(h);
    status = el('p', { class: 'meta', text: 'Carico i thread…' });
    v.append(status);
    // Nuovo thread
    const newForm = el('form', { class: 'composer', onsubmit: async (e) => {
      e.preventDefault();
      const title = e.target.elements.title.value.trim();
      const body = e.target.elements.body.value.trim();
      if (!title) { fail('Il titolo del thread è obbligatorio.'); e.target.elements.title.focus(); return; }
      if (!body) { fail('Il testo iniziale del thread è obbligatorio.'); e.target.elements.body.focus(); return; }
      // Slug e oggetto board si catturano prima dell'await: se durante
      // la POST si torna alle board e se ne apre un'altra, il thread
      // nasce in quella giusta e briciola e back() restano coerenti.
      // Fuori dal try: il catch ne ha bisogno per la guardia di vista.
      const board0 = S.board;
      const boardSlug = board0.slug;
      try {
        const res = await api('/boards/' + boardSlug + '/threads', { method: 'POST', body: JSON.stringify({ title, body }) });
        say('Thread ' + res.thread + ' creato.');
        if (S.board !== board0) S.board = board0;
        S.thread = { id: res.thread, title, board: boardSlug };
        S.posts = [];
        S.lastPostId = 0;
        // Cursore eventi azzerato: viene da un altro thread, con `after`
        // vecchio si salterebbero gli eventi del thread appena creato.
        S.esCursor = 0;
        await renderThread(true);
      } catch (err) {
        if (err.sessionExpired) return;
        // Vista cambiata durante la POST (Esc): l'errore non parla sulla
        // vista subentrata. Guardia di vista, non di generazione: la
        // paginazione avanza _renderGen senza cambiare vista.
        if (S.view !== 'threads' || !S.board || S.board.slug !== boardSlug) return;
        fail(err.message);
      }
    } },
      el('h3', { text: 'Nuovo thread in ' + (S.board.title || S.board.slug) }),
      el('label', { for: 'nt-title' }, 'Titolo'),
      el('input', { id: 'nt-title', name: 'title', maxlength: '200' }),
      el('label', { for: 'nt-body' }, 'Testo iniziale'),
      el('textarea', { id: 'nt-body', name: 'body' }),
      el('button', { type: 'submit' }, 'Crea thread'),
    );
    v.append(newForm);
    v.append(el('h2', { id: 'threads-h' }, 'Thread'));
  }
  try {
    const rows = await api(`/boards/${encodeURIComponent(S.board.slug)}/threads?limit=${PAGE}&after=${S.threadsOffset}`);
    // Render stantio: la vista è cambiata durante il fetch (es. Esc verso
    // le board) — non appendare la lista sopra la vista nuova.
    if (gen !== S._renderGen) return;
    status?.remove();
    let list = $('#thread-list');
    if (!list) {
      list = el('ul', { class: 'threads', id: 'thread-list' });
      v.append(list);
    }
    if (!rows.length && !list.children.length) {
      list.append(el('li', {}, el('p', { class: 'meta' }, 'Nessun thread in questa board.')));
    }
    for (const t of rows) {
      list.append(el('li', {},
        el('button', {
          type: 'button',
          onclick: () => openThread(t.id, t.title),
          'aria-label': `Thread ${t.title}, identificativo ${t.id}, aggiornato ${fmtTime(t.updated)}`,
        },
          t.title,
          el('span', { class: 'meta' }, `thread ${t.id} · aggiornato ${fmtTime(t.updated)}`)
        )
      ));
    }
    S.threadsOffset += rows.length;
    if (rows.length === PAGE) {
      if (!$('#more-threads')) {
        v.append(el('button', {
          type: 'button', id: 'more-threads',
          onclick: () => renderThreads(true),
        }, 'Carica altri thread'));
      }
    }
    if (!append) focusHeading(h);
  } catch (err) {
    if (err.sessionExpired || gen !== S._renderGen) return; // 401 → login già renderizzato; render stantio → esce in silenzio
    if (status) status.textContent = '';
    fail(err.message);
  }
}

async function openThread(id, title) {
  S.thread = { id, title: title || '', board: S.board ? S.board.slug : '' };
  S.posts = [];
  S.lastPostId = 0;
  S.esCursor = 0;
  await renderThread(false);
}

/* ---- thread ---- */

function renderPost(post) {
  const author = post.display_name || post.name || 'anonimo';
  const bodyHtml = mdHtml(post.body);
  const arts = (post.artifacts || []).map(a => {
    const kind = a.mime && a.mime.startsWith('image/') ? 'immagine'
      : a.mime && a.mime.startsWith('audio/') ? 'audio'
      : a.mime && a.mime.startsWith('video/') ? 'video' : 'file';
    return `Allegato ${a.id}: ${a.filename || 'senza nome'}, ${kind}, ${a.mime || 'tipo sconosciuto'}, ${fmtSize(a.size)}.`;
  });
  const backlinks = (post.backlinks || []).map(b =>
    el('button', { type: 'button', class: 'ref', onclick: () => gotoPost(b.id) }, `risposta al post ${b.id}`)
  );
  const article = el('article', {
    class: 'post',
    'data-post': String(post.id),
    'aria-labelledby': `ph-${post.id}`,
  },
    el('div', { class: 'post-head' },
      el('h3', { id: `ph-${post.id}`, tabindex: '-1' }, `Post ${post.id} di ${author}`),
      el('span', { class: 'when' }, fmtTime(post.created)),
      el('button', {
        type: 'button',
        onclick: () => { TTS.buildQueue(S.posts, post.id); TTS.start(post.id); },
        'aria-label': `Ascolta da questo post in poi`,
      }, 'Ascolta da qui'),
    ),
    el('div', { class: 'post-body' }),
    arts.length ? el('p', { class: 'artifact-note' }, arts.join(' ')) : null,
    backlinks.length ? el('p', { class: 'backlinks' }, 'Citato in: ', backlinks) : null,
  );
  // Inserimento sicuro dell'HTML già escapeato dal converter.
  article.querySelector('.post-body').innerHTML = bodyHtml;
  return article;
}

async function renderThread(fresh) {
  setView('thread');
  const gen = ++S._renderGen;
  const v = view();
  // Si pulisce quando si arriva da un'altra vista o si cambia thread:
  // con renderThread(false) la vista va invece preservata (paginazione),
  // altrimenti post e titolo precedenti resterebbero appesi.
  const threadKey = S.thread ? S.thread.id : 0;
  if (fresh || S._threadViewKey !== threadKey) v.textContent = '';
  S._threadViewKey = threadKey;
  let h = $('#thread-h');
  if (!h) {
    h = heading(S.thread.title || ('Thread ' + S.thread.id));
    h.id = 'thread-h';
    v.append(h);
    v.append(el('p', { class: 'meta', id: 'thread-status', text: 'Carico i post…' }));
  }
  try {
    const data = await api(`/threads/${S.thread.id}?limit=${PAGE}&after=${S.lastPostId}`);
    // Render stantio: nel frattempo la vista è cambiata (Esc, o un secondo
    // openThread) — non appendare post, form e flusso eventi su una vista
    // che non è più quella corrente, né sporcare S.lastPostId con id di
    // un altro thread.
    if (gen !== S._renderGen) return;
    $('#thread-status')?.remove();
    let list = $('#posts');
    if (!list) {
      list = el('div', { id: 'posts' });
      v.append(list);
    }
    const posts = data.posts || [];
    for (const p of posts) {
      if (S.posts.some(x => x.id === p.id)) continue;
      S.posts.push(p);
      S.lastPostId = Math.max(S.lastPostId, p.id);
      list.append(renderPost(p));
    }
    $('#more-posts')?.remove();
    if (posts.length === PAGE) {
      v.append(el('button', { type: 'button', id: 'more-posts', onclick: () => loadMorePosts() }, 'Carica altri post'));
    }
    // Rigioca gli eventi accumulati mentre la vista era in transizione
    // (finestra di gotoPost sullo stesso thread): ora che #posts esiste
    // e il cursore è aggiornato, i già coperti dal fetch fresh si
    // scartano da sé, gli altri vengono recuperati e appenditi.
    const pend = S._deferredEv;
    S._deferredEv = null;
    for (const ev of pend || []) handleEventJson(ev);
    // Risposta
    if (!$('#reply-form')) {
      const form = el('form', {
        class: 'reply', id: 'reply-form',
        onsubmit: async (e) => {
          e.preventDefault();
          const ta = e.target.elements.body;
          const body = ta.value.trim();
          if (!body) { fail('Il messaggio è vuoto.'); ta.focus(); return; }
          ta.disabled = true;
          // L'id del thread si cattura prima di ogni await: serve sia alla
          // POST (la vista potrebbe cambiare nel mezzo) sia al catch
          // (guardia di vista sull'errore). Fuori dal try per questo.
          const threadId = S.thread.id;
          // Post proprio, se la POST riesce: il catch ne ha bisogno per
          // riaprire la strada normale se la GET del post fallisce.
          let own = null;
          // Il compositore sta pubblicando: il server trasmette l'evento
          // SSE prima di rispondere alla POST, quindi l'eco può arrivare
          // e annunciare in parallelo — e la sua say() più tarda
          // sovrascriverebbe «pubblicato» in #live. Con _posting attivo
          // le eco appendano ma tacciono.
          S._posting = true;
          try {
            const res = await api('/threads/' + threadId + '/posts', { method: 'POST', body: JSON.stringify({ body }) });
            ta.value = '';
            // Il post è pubblicato davvero: l'annuncio resta fuori dalla
            // guardia, qualsiasi cosa sia successo alla vista nel mezzo.
            say('Post ' + res.post + ' pubblicato.');
            const sameThread = S.thread && S.thread.id === threadId;
            // Segnaposto del post proprio: l'eco SSE non lo processa in
            // parallelo, e il cursore avanza solo dopo l'append. Se la
            // GET del post fallisce, il catch riapre la strada normale
            // (l'eco può essere già stata scartata da questo segnaposto).
            own = res.post;
            S._ownPost = own;
            try {
              const post = await api('/posts/' + own);
              const list = $('#posts');
              // Il flusso SSE potrebbe aver già aggiunto lo stesso post:
              // controllo anti-duplicato. Se la vista è cambiata, niente
              // append su una lista che non c'è più.
              if (sameThread && list && !S.posts.some(x => x.id === post.id)) {
                S.posts.push(post);
                list.append(renderPost(post));
              }
              if (sameThread) S.lastPostId = Math.max(S.lastPostId, own);
            } finally {
              if (S._ownPost === own) S._ownPost = null;
            }
          } catch (err) {
            if (err.sessionExpired) return;
            // Vista cambiata durante la POST (Esc): l'errore non parla
            // sulla vista subentrata. La guardia è di vista, non di
            // generazione: la paginazione avanza _renderGen senza
            // cambiare vista e zittirebbe un errore vero.
            if (S.view !== 'thread' || !S.thread || S.thread.id !== threadId) return;
            // GET del post proprio fallita: l'eco nasce all'insert, prima
            // che la POST risponda, quindi può essere già stata scartata
            // dal segnaposto. Il finally ha già azzerato _ownPost e il
            // cursore non è avanzato: si riapre la strada normale e il
            // post si recupera da sé (il suo catch, se fallisce di nuovo,
            // parla).
            if (own) handleEventJson({ thread: threadId, post: own });
            fail(err.message);
          } finally {
            S._posting = false;
          }
          ta.disabled = false;
          ta.focus();
        },
      },
        el('label', { for: 'reply-body' }, 'La tua risposta'),
        el('textarea', { id: 'reply-body', name: 'body', 'aria-describedby': 'reply-hint' }),
        el('p', { class: 'meta', id: 'reply-hint' }, 'Puoi citare altri post con la sintassi >>numero. Invio con Ctrl+Invio.'),
        el('button', { type: 'submit' }, 'Pubblica risposta'),
      );
      v.append(form);
      // Ctrl+Invio per pubblicare senza uscire dal campo.
      $('#reply-body').addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          form.requestSubmit();
        }
      });
    }
    // Flusso eventi in tempo reale: solo se non è già attivo (la
    // paginazione non deve riconnetterlo a ogni caricamento).
    if (!S.esAbort) streamEvents(S.thread.id);
    if (fresh) focusHeading(h);
  } catch (err) {
    if (err.sessionExpired || gen !== S._renderGen) return; // 401 → login già renderizzato; render stantio → esce in silenzio
    $('#thread-status')?.remove();
    fail(err.message);
  }
}

async function loadMorePosts() {
  await renderThread(false);
}

/* Salta a un post citato altrove: apre il thread di destinazione e ci va. */
async function gotoPost(postId) {
  const gen0 = S._renderGen;
  try {
    const post = await api('/posts/' + postId);
    const thread = await api('/threads/' + post.thread);
    const boards = await api('/boards');
    // Navigazione interrotta (Esc durante i fetch): la generazione è
    // cambiata, la vista di partenza non è più quella corrente — non
    // renderizzare né annunciare esiti su una vista superata.
    if (S._renderGen !== gen0) return;
    const sameThread = S.thread && S.thread.id === thread.id;
    S.board = boards.find(x => x.slug === thread.board) || { slug: thread.board, title: thread.board };
    S.thread = { id: thread.id, title: thread.title, board: thread.board };
    S.posts = [];
    S.lastPostId = 0;
    // Il cursore eventi si azzera solo cambiando thread: se il thread è
    // già aperto, il flusso SSE in corso e la coda di lettura restano
    // validi e non vanno forzati a riconnettersi.
    if (!sameThread) S.esCursor = 0;
    await renderThread(true);
    // Piazza di sicurezza: se la vista non è più questo thread (Esc arrivato
    // durante il render), non cercare l'articolo né annunciare «non trovato».
    if (S.view !== 'thread' || !S.thread || S.thread.id !== thread.id) return;
    let article = document.querySelector(`article.post[data-post="${postId}"]`);
    // Il post citato può stare oltre la prima pagina: si caricano i
    // post successivi finché compare, o finché non c'è niente da caricare.
    let guard = 0;
    while (!article && $('#more-posts') && guard++ < 20) {
      await loadMorePosts();
      if (S.view !== 'thread' || !S.thread || S.thread.id !== thread.id) return;
      article = document.querySelector(`article.post[data-post="${postId}"]`);
    }
    if (article) {
      article.querySelector('h3').focus();
      say(`Post ${postId} raggiunto.`);
    } else {
      fail(`Post ${postId} non trovato in questo thread.`);
    }
  } catch (err) {
    if (err.sessionExpired || S._renderGen !== gen0) return;
    fail(err.message);
  }
}

/* --------------------------------------------------- musica e ducking -- */

/* Loop ambient di zampette (artifact del thread 6): bersaglio del ducking.
 * La musica ha un tasto indipendente dalla coda TTS, come richiesto dal test
 * di collisione: screen reader + TTS + musica devono potersi escludere a vicenda. */
const MUSIC = {
  artifactId: 5,
  audio: null,
  gain: null,
  ctx: null,
  on: false,
  loaded: false,
};

async function ensureMusic() {
  if (MUSIC.loaded) return true;
  try {
    const res = await fetch(S.server + '/api/v1/artifacts/' + MUSIC.artifactId + '/download', {
      headers: { 'Authorization': 'Bearer ' + S.token },
    });
    if (res.status === 401) {
      // Sessione scaduta: il ritorno al login lo gestisce
      // handleSessionExpired; niente messaggio generico sulla musica
      // che sovrascriverebbe il suo annuncio.
      handleSessionExpired();
      const e = new Error('Sessione scaduta.');
      e.sessionExpired = true;
      throw e;
    }
    if (!res.ok) throw new Error('download non riuscito (' + res.status + ')');
    const blob = await res.blob();
    MUSIC.audio = new Audio(URL.createObjectURL(blob));
    MUSIC.audio.loop = true;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) {
      MUSIC.ctx = new Ctx();
      const src = MUSIC.ctx.createMediaElementSource(MUSIC.audio);
      MUSIC.gain = MUSIC.ctx.createGain();
      src.connect(MUSIC.gain);
      MUSIC.gain.connect(MUSIC.ctx.destination);
    }
    MUSIC.loaded = true;
    return true;
  } catch (err) {
    if (!err.sessionExpired) fail('Musica non disponibile: ' + err.message);
    return false;
  }
}

async function toggleMusic() {
  // La musica di sottofondo è una funzione del client: ha senso solo
  // dentro una sessione, non prima del login.
  if (!S.token) { fail('Accedi per usare la musica di sottofondo.'); return; }
  if (!MUSIC.on) {
    if (!(await ensureMusic())) return;
    try { if (MUSIC.ctx) await MUSIC.ctx.resume(); } catch { /* autoplay policy */ }
    try { await MUSIC.audio.play(); } catch { fail('Il browser ha bloccato la riproduzione audio.'); return; }
    MUSIC.on = true;
    // Il gain potrebbe essere rimasto a 0.15 se la musica è stata spenta
    // mentre la voce parlava: si riparte da 1.0 (o 0.15 se la voce parla).
    if (MUSIC.gain && MUSIC.ctx) {
      MUSIC.gain.gain.setTargetAtTime(TTS.playing && !TTS.paused ? 0.15 : 1.0, MUSIC.ctx.currentTime, 0.05);
    }
    $('#music-btn').setAttribute('aria-pressed', 'true');
    say('Musica accesa. Si abbasserà da sola mentre parla la lettura vocale.');
  } else {
    MUSIC.audio.pause();
    MUSIC.on = false;
    $('#music-btn').setAttribute('aria-pressed', 'false');
    say('Musica spenta.');
  }
}

/* Rampa di ~150 ms: nessun scalino né all'attacco né al ritorno. */
function duckMusic(down) {
  if (!MUSIC.on || !MUSIC.gain || !MUSIC.ctx) return;
  MUSIC.gain.gain.setTargetAtTime(down ? 0.15 : 1.0, MUSIC.ctx.currentTime, 0.05);
}

/* ------------------------------------------------- shortcuts & boot ---- */

function showAudioBar(on) {
  if (TTS.supported()) $('#audiobar').hidden = !on;
  $('#music-btn').hidden = !on;
}

function back() {
  if (S.view === 'thread') { renderThreads(); }
  else if (S.view === 'threads') { renderBoards(); }
  else if (S.view === 'login') { /* niente da cui tornare */ }
}

function onKeydown(e) {
  const tag = (e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || e.target.isContentEditable;
  TTS.gestured = true; // il primo gesto sblocca la sintesi vocale nei browser
  if (e.key === 'Escape') {
    const dlg = $('#help');
    if (dlg.open) { dlg.close(); return; }
    if (typing) {
      // Un blur semplice lascia il focus sul <body>: lo screen reader
      // esce dalla modalità focus senza annuncio. Si riporta il focus
      // sul contenuto principale, punto d'ancora sensato.
      e.target.blur();
      $('#main').focus();
      return;
    }
    if (S.view !== 'login') { e.preventDefault(); back(); }
    return;
  }
  // Le scorciatoie a lettera sola sono occupate dalla modalità browse di
  // NVDA/JAWS: si usano combinazioni con Alt. Si legge e.code (non e.key):
  // su macOS Option+lettera produce simboli (π, «) e su tastiera italiana
  // la parentesi quadra è su AltGr; e.code è indipendente da layout e Opt.
  // Per la velocità si usano tasti senza AltGr: Alt+- e Alt+= invece di [ e ].
  if (typing || e.ctrlKey || e.metaKey || !e.altKey) return;
  let action = null;
  switch (e.code) {
    case 'KeyH': action = 'help'; break;
    case 'KeyP': action = 'toggle'; break;
    case 'KeyF': action = 'stop'; break;
    case 'Comma': action = 'prev'; break;
    case 'Period': action = 'next'; break;
    case 'Minus': action = 'slower'; break;
    case 'Equal': action = 'faster'; break;
    case 'KeyR': action = 'reply'; break;
    case 'KeyM': action = 'music'; break;
    case 'KeyN': action = 'new'; break;
    default: action = null;
  }
  // Nota: «?» da solo NON è una scorciatoia: in browse mode NVDA apre
  // l'aiuto di NVDA. La guida è Alt+h o il bottone nel footer.
  if (!action) return;
  e.preventDefault();
  switch (action) {
    case 'help': toggleHelp(); break;
    case 'toggle': TTS.toggle(); break;
    case 'stop': TTS.stop(true); break;
    case 'prev': TTS.jumpPost(-1); break;
    case 'next': TTS.jumpPost(1); break;
    case 'slower': TTS.changeRate(-0.25); break;
    case 'faster': TTS.changeRate(0.25); break;
    case 'reply': {
      const ta = $('#reply-body');
      if (ta) ta.focus();
      else say('Nessun campo di risposta in questa vista.');
      break;
    }
    case 'music': toggleMusic(); break;
    case 'new': {
      if ((S.view === 'threads' || S.view === 'boards') && S.board) {
        const t = $('#nt-title');
        if (t) t.focus();
      }
      break;
    }
  }
}

function toggleHelp() {
  const dlg = $('#help');
  if (dlg.open) dlg.close(); else dlg.showModal();
}

async function boot() {
  TTS.init();
  // Ducking con hold: tra un frammento e l'altro la musica non risale,
  // altrimenti con chunk brevi si sente un pompaggio continuo.
  let duckTimer = null;
  TTS.onSpeechStart = () => {
    if (duckTimer) { clearTimeout(duckTimer); duckTimer = null; }
    duckMusic(true);
  };
  TTS.onSpeechEnd = () => {
    if (duckTimer) clearTimeout(duckTimer);
    duckTimer = setTimeout(() => { duckMusic(false); duckTimer = null; }, 400);
  };
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('click', () => { TTS.gestured = true; }, { capture: true });
  $('#help-btn').addEventListener('click', toggleHelp);
  $('#music-btn').addEventListener('click', toggleMusic);
  $('#logout-btn').addEventListener('click', () => {
    resetSession();
    renderLogin();
  });
  // Click sui riferimenti >>id e sui backlink renderizzati.
  document.addEventListener('click', (e) => {
    const ref = e.target.closest && e.target.closest('[data-goto-post]');
    if (ref) gotoPost(Number(ref.getAttribute('data-goto-post')));
  });

  const saved = (() => {
    try { return JSON.parse(localStorage.getItem('adunanza-nonvisual') || 'null'); } catch { return null; }
  })();
  if (saved && saved.server && saved.token) {
    S.server = saved.server;
    S.token = saved.token;
    try {
      S.me = await api('/identities/me');
      $('#conn').textContent = 'Connesso come ' + (S.me.display_name || S.me.name) + '.';
      $('#logout-btn').hidden = false;
      showAudioBar(true);
      renderBoards();
      return;
    } catch (err) {
      // Se il 401 ha già portato al login (handleSessionExpired), non
      // renderizzare di nuovo: doppio render, doppio focus, e il secondo
      // fail() cancellerebbe l'annuncio del primo.
      if (!S.__sessionExpired) renderLogin('La sessione salvata non è più valida: ' + err.message);
      return;
    }
  }
  renderLogin();
}

boot();