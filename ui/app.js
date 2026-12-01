// UI logic. Talks to the Rust backend (src-tauri/src/main.rs) through Tauri commands and events.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const appWindow = window.__TAURI__.window.getCurrentWindow();

const $ = (id) => document.getElementById(id);
const PAGE_SIZE = 60;
const SHELF_SIZE = 18;
const LOG_LIMIT = 200;

const state = {
  library: [], // [{ key, appId, name, exe, isFavorite, rpc, steam?, cover?, icon?, presence? }]
  groups: [], // [{ id, name, keys }]
  running: {}, // key -> { startedAt, stopAt } (ms since epoch)
  assets: new Map(), // image name -> image id, for the game on screen
  autoplay: new Map(), // key -> the auto-played status shown now (null until the first step)
  view: parseView(load('view', '')), // { type: 'discover' | 'game' | 'group', id }
  autoStop: Number(load('autoStop', '0')),
  selecting: false,
  selected: new Set(), // library keys ticked in select mode
  catalog: { query: '', kind: 'all', offset: 0, hasMore: false, loading: false, token: 0 },
  picked: new Map(), // "id::exe" -> Discord list entry ticked on the Find games page
  discover: null // popular shelves, loaded on first visit
};

// The startup sync runs in the background; searching waits for it.
let catalogSync = Promise.resolve(false);
let discoverLoading = false;
// The image field a click in the image picker fills.
let imageField = 'largeImage';

// Remembered settings are only conveniences, so storage errors are ignored.
function load(name, fallback) {
  try { return localStorage.getItem(name) ?? fallback; } catch { return fallback; }
}
function save(name, value) {
  try { localStorage.setItem(name, value); } catch { /* not persisted */ }
}

function parseView(saved) {
  const [type, ...rest] = saved.split(':');
  return type === 'game' || type === 'group' ? { type, id: rest.join(':') } : { type: 'discover', id: '' };
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function runLabel(run) {
  const played = clock(Date.now() - run.startedAt);
  return run.stopAt ? `${played} · stops in ${clock(run.stopAt - Date.now())}` : played;
}

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

function log(message, kind = '') {
  const item = el('li', kind);
  item.append(el('time', '', new Date().toLocaleTimeString([], { hour12: false })), String(message));
  const list = $('log');
  list.append(item);
  while (list.children.length > LOG_LIMIT) list.firstElementChild.remove();
  item.scrollIntoView({ block: 'nearest' });
}

const gameByKey = (key) => state.library.find((g) => g.key === key);
const groupById = (id) => state.groups.find((g) => g.id === id);
const groupGames = (group) => group.keys.map(gameByKey).filter(Boolean);
const entryKey = (entry) => `${entry.id}::${entry.exe}`;
const inLibrary = (entry) => state.library.some((g) => g.key === entryKey(entry));

// ---- Cover art ----

// Steam's header art first, then Discord's cover and icon; initials when none load.
function artSources(game) {
  const id = encodeURIComponent(game.appId ?? game.id);
  const sources = [];
  if (game.steam) sources.push(`https://cdn.cloudflare.steamstatic.com/steam/apps/${encodeURIComponent(game.steam)}/header.jpg`);
  // Custom entries (games missing from Discord's list) carry a full image link instead of a Discord image id.
  if (game.cover?.startsWith('https://')) sources.push(game.cover);
  else if (game.cover) sources.push(`https://cdn.discordapp.com/app-icons/${id}/${encodeURIComponent(game.cover)}.png?size=256`);
  if (game.icon) sources.push(`https://cdn.discordapp.com/app-icons/${id}/${encodeURIComponent(game.icon)}.png?size=128`);
  return sources;
}

function art(game, size) {
  const box = el('div', `art art-${size}`);
  box.dataset.initials = (game.name.match(/[\p{L}\p{N}]+/gu) ?? ['?']).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase();
  let hue = 0;
  for (const c of game.name) hue = (hue * 31 + c.codePointAt(0)) % 360;
  box.style.setProperty('--hue', hue);
  const sources = artSources(game);
  if (!sources.length) return box;
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  let next = 0;
  img.onerror = () => {
    next += 1;
    if (next < sources.length) img.src = sources[next];
    else img.remove();
  };
  // Discord's art is square: show it whole on the tinted background instead of cropping it.
  img.onload = () => box.classList.toggle('square', img.naturalWidth < img.naturalHeight * 1.3);
  img.src = sources[0];
  box.append(img);
  return box;
}

// Library art is reused across re-renders so images don't flicker.
const artCache = new Map();
function cachedArt(game, size) {
  const id = [size, game.key, game.steam, game.cover, game.icon].join('|');
  if (!artCache.has(id)) artCache.set(id, art(game, size));
  return artCache.get(id);
}

// ---- Rendering ----

function render() {
  renderGroups();
  renderLibrary();
  renderSelectionBar();
  renderView();
  tick();
}

function renderGroups() {
  $('groups').replaceChildren(...state.groups.map(groupItem));
  $('groupsEmpty').hidden = state.groups.length > 0;
}

function groupItem(group) {
  const games = groupGames(group);
  const running = games.filter((g) => state.running[g.key]).length;
  const current = state.view.type === 'group' && state.view.id === group.id;
  const item = el('li', `nav-item${current ? ' selected' : ''}${running ? ' running' : ''}`);

  const open = el('button', 'nav-main');
  if (current) open.setAttribute('aria-current', 'true');
  open.append(el('span', 'group-badge', String(games.length)), el('span', 'nav-name', group.name));
  if (running) open.append(el('span', 'nav-meta', `${running} on`));
  open.onclick = () => setView('group', group.id);

  // Launches what isn't running; once everything runs it stops them all.
  const allRunning = games.length > 0 && running === games.length;
  const play = el('button', 'icon-btn', allRunning ? '■' : '▶');
  play.setAttribute('aria-label', `${allRunning ? 'Stop' : 'Launch'} ${group.name}`);
  play.disabled = !games.length;
  play.onclick = () => (allRunning ? stopMany(games) : launchMany(games));

  item.append(open, play);
  return item;
}

function renderLibrary() {
  const term = $('libraryFilter').value.trim().toLowerCase();
  const games = state.library
    .filter((g) => g.name.toLowerCase().includes(term))
    .sort((a, b) => b.isFavorite - a.isFavorite || a.name.localeCompare(b.name));
  $('library').replaceChildren(...games.map(libraryItem));
  $('libraryEmpty').hidden = state.library.length > 0;
  $('launchFavoritesBtn').disabled = !state.library.some((g) => g.isFavorite);
}

function libraryItem(game) {
  const current = !state.selecting && state.view.type === 'game' && state.view.id === game.key;
  const ticked = state.selected.has(game.key);
  const item = el('li', `nav-item${current ? ' selected' : ''}${state.running[game.key] ? ' running' : ''}${ticked ? ' ticked' : ''}`);

  const main = el('button', 'nav-main');
  if (state.selecting) {
    main.setAttribute('role', 'checkbox');
    main.setAttribute('aria-checked', String(ticked));
    main.append(el('span', 'tick', ticked ? '✓' : ''));
  } else if (current) {
    main.setAttribute('aria-current', 'true');
  }
  const time = el('span', 'nav-meta');
  time.dataset.timeFor = game.key;
  main.append(cachedArt(game, 'thumb'), el('span', 'nav-name', game.name), time);
  main.onclick = () => (state.selecting ? toggleSelected(game.key) : setView('game', game.key));

  const star = el('button', 'star', '★');
  star.setAttribute('aria-pressed', String(game.isFavorite));
  star.setAttribute('aria-label', `Favorite ${game.name}`);
  star.onclick = () => toggleFavorite(game.key);

  item.append(main, star);
  return item;
}

function renderSelectionBar() {
  const n = state.selected.size;
  $('selectionBar').hidden = !state.selecting;
  $('selectionCount').textContent = n ? `${n} selected` : 'Tick games below';
  for (const id of ['selLaunchBtn', 'selStopBtn', 'selGroupBtn', 'selRemoveBtn']) $(id).disabled = n === 0;
}

function renderView() {
  const { type } = state.view;
  $('discoverView').hidden = type !== 'discover';
  $('gameView').hidden = type !== 'game';
  $('groupView').hidden = type !== 'group';
  $('discoverBtn').setAttribute('aria-current', String(type === 'discover'));
  if (type === 'game') renderGame();
  if (type === 'group') renderGroup();
  if (type === 'discover' && !state.discover) loadDiscover();
}

function renderGame() {
  const game = gameByKey(state.view.id);
  const run = state.running[game.key];
  $('gameArt').replaceChildren(cachedArt(game, 'hero'));
  $('gameName').textContent = game.name;
  $('gameMode').textContent = game.rpc
    ? 'Shown in Discord through Rich Presence: Discord’s list has no PC exe for it. It won’t count toward play time or badges, and may not count for quests.'
    : 'Discord detects it by its exe name.';
  $('appId').textContent = game.appId || '—';
  $('factExe').textContent = game.rpc ? 'None (Rich Presence)' : game.exe;
  $('status').classList.toggle('on', Boolean(run));
  $('statusText').textContent = run ? 'Playing' : 'Not running';
  $('statusTime').dataset.timeFor = game.key;
  $('launchBtn').textContent = run ? 'Stop' : 'Launch';
  $('launchBtn').classList.toggle('stop', Boolean(run));
  $('favoriteBtn').textContent = game.isFavorite ? '★ Favorited' : '☆ Favorite';
  $('favoriteBtn').setAttribute('aria-pressed', String(game.isFavorite));
  // Filled only when another game is opened, so re-renders don't wipe unsaved edits.
  const form = $('presenceForm');
  if (form.dataset.key !== game.key) {
    form.dataset.key = game.key;
    fillPresence(state.autoplay.get(game.key) ?? game.presence);
    const example = presenceExample(game);
    const last = { ...example.base, ...example.stages.at(-1)[1] };
    for (const input of form.elements) if (input.name && input.type !== 'url') input.placeholder = last[input.name] ?? '';
    // The app's own image names, offered as suggestions in the two image fields.
    $('assetNames').replaceChildren();
    state.assets = new Map();
    renderPresets(game);
    $('assetGrid').replaceChildren();
    $('assetPicker').hidden = true;
    imageField = 'largeImage';
    invoke('app_assets', { id: game.appId }).then((images) => {
      if (form.dataset.key !== game.key) return;
      state.assets = new Map(images.map((a) => [a.name, a.id]));
      renderPreview();
      $('assetNames').replaceChildren(...images.map((a) => Object.assign(el('option'), { value: a.name })));
      $('assetPicker').hidden = !images.length;
      $('assetGrid').replaceChildren(...images.map((a) => {
        const button = el('button');
        button.type = 'button';
        button.title = a.name;
        const img = el('img');
        img.loading = 'lazy';
        img.alt = a.name;
        img.src = `https://cdn.discordapp.com/app-assets/${game.appId}/${a.id}.png?size=64`;
        button.append(img);
        button.onclick = () => {
          form.elements[imageField].value = a.name;
          renderPreview();
        };
        return button;
      }));
    }, () => {});
    $('presenceStages').replaceChildren(...example.stages.map(([label, stage]) => {
      const button = el('button', 'btn small', label);
      button.type = 'button';
      button.onclick = () => useStage({ ...example.base, ...stage });
      return button;
    }));
  }
  $('clockResetBtn').hidden = game.presence?.timer !== 'from';
  renderPreview();
  const now = state.autoplay.get(game.key);
  $('autoplayBtn').textContent = now === undefined ? '▶ Auto-play a session' : '■ Stop auto-play';
  $('autoplayText').textContent = now === undefined
    ? 'Goes through the stages by itself, with the score changing as the match goes on.'
    : `Now showing: ${now ? [now.details, now.state].filter(Boolean).join(' · ') : 'starting…'}`;
}

// ---- Custom Discord status ----

// Stages of a session for the first entry whose `match` is in the game's name. Each stage is laid over `base`.
// "reset" timers restart at that stage, like real games do when a match starts.
// `play` drives auto-play: the stages before the match with [min, max] seconds, then a match whose `score` lines
// ({a}/{b} score, {left} players left, {k}/{d}/{as} kills, deaths, assists) replace the match stage's second line.
const ROUNDS = { kind: 'rounds', won: 'Victory • {a} - {b}', lost: 'Defeat • {a} - {b}' };
// Apps are matched by their Discord app id (`ids`); image names are ones those apps have uploaded to Discord.
// `steady` keeps one timer running across the stages, like an editor that has been open all day.
// `vary` lists what auto-play swaps each round: every group is a list of options, each option the texts that go
// together (a file and its language image; a map). The first option is the one written in the stages.
// `files` are [file name, image name] pairs.
const editor = (id, where, small, files) => ({ ids: [id], base: { state: where, largeImage: files[0][1], ...(small && { smallImage: small }) }, stages: [
  ['Editing', { details: `Editing ${files[0][0]}` }],
  ['Debugging', { details: `Debugging ${files[0][0]}` }],
  ['Idle', { details: 'Idling' }]
], vary: [files], play: { steady: true, pre: [['Editing', 600, 1500], ['Debugging', 120, 600], ['Editing', 300, 900], ['Idle', 60, 300]] } });
// A website or app with a few things you could be doing: [button label, top line, second line].
const site = (id, large, pages) => ({ ids: [id], base: { ...(large && { largeImage: large }) },
  stages: pages.map(([label, details, state = '']) => [label, { details, state }]),
  play: { steady: true, pre: pages.map(([label]) => [label, 300, 1200]) } });
const names = (...list) => list.map((n) => [n]);
const media = (id, activityType, title, line, large, play = 'play', pause = 'pause') => ({ ids: [id], base: { activityType, details: title, state: line, largeImage: large }, stages: [
  ['Playing', { smallImage: play, smallText: 'Playing', timer: 'reset' }],
  ['Paused', { smallImage: pause, smallText: 'Paused' }]
], play: { pre: [['Playing', 1200, 2700], ['Paused', 30, 120]] } });
const PRESENCE_EXAMPLES = [
  editor('383226320970055681', 'Workspace: my-project', 'vscode', [['main.rs', 'rust'], ['app.ts', 'ts'], ['server.py', 'python'], ['index.js', 'js'], ['config.json', 'json'], ['App.tsx', 'tsx']]),
  editor('384215522050572288', 'Project: my-app', '', [['Main.kt', 'kotlin'], ['App.java', 'java'], ['main.py', 'python'], ['index.js', 'javascript'], ['lib.rs', 'rust']]),
  editor('551675228691103796', 'Solution: MyApp', '', [['Program.cs', 'csharp'], ['main.cpp', 'cpp'], ['Startup.cs', 'csharp'], ['Module1.vb', 'visualbasic']]),
  editor('793271441293967371', 'Workspace: dotfiles', 'neovim', [['init.lua', 'lua'], ['main.rs', 'rust'], ['script.py', 'python'], ['plugins.lua', 'lua']]),
  editor('389368374645227520', 'Project: my-project', '', [['main.rs', 'lang-rust'], ['app.ts', 'lang-typescript'], ['main.py', 'lang-python'], ['index.html', 'lang-html'], ['main.go', 'lang-go']]),
  editor('1263505205522337886', 'Project: my-project', '', [['main.rs', 'logo'], ['lib.rs', 'logo'], ['app.ts', 'logo'], ['README.md', 'logo']]),
  editor('700358131481444403', 'Project: MyApp', 'xcode', [['ContentView.swift', 'swift'], ['AppDelegate.m', 'm'], ['Model.swift', 'swift'], ['Bridge.h', 'h']]),
  editor('509465267630374935', 'Project: My Game', '', [['PlayerController.cs', 'logo'], ['GameManager.cs', 'logo'], ['EnemyAI.cs', 'logo']]),
  editor('709526684428271687', 'Repository: my-project', '', [['a merge request', 'logo'], ['an issue', 'logo'], ['the pipeline', 'logo']]),
  editor('607587875122446359', 'Repository: my-project', '', [['a pull request', 'lg'], ['an issue', 'lg'], ['the README', 'lg']]),
  site('768942376403075073', '', [['Designing', 'Editing a design file', 'Landing page v2'], ['Prototyping', 'Building a prototype', 'Landing page v2'], ['Browsing', 'Browsing files']]),
  site('670612134878773297', 'canva', [['Designing', 'Editing a design', 'Instagram post'], ['Browsing', 'Browsing templates']]),
  site('1177802176140156998', 'duolingo', [['Lesson', 'Learning Spanish', '365 day streak'], ['Practice', 'Practicing to keep the streak', '365 day streak'], ['Leaderboard', 'Checking the Diamond League']]),
  site('610123745033584651', 'lg', [['Reading', 'Reading a question', 'Why does my code work?'], ['Searching', 'Searching for an answer']]),
  site('609364070684033044', 'lg', [['Reading', 'Reading an article', 'List of common misconceptions'], ['Searching', 'Searching Wikipedia']]),
  site('701914032541794386', 'meetlogo', [['In a call', 'In a meeting', 'Weekly sync'], ['Presenting', 'Presenting to everyone', 'Weekly sync']]),
  site('765876503161733140', 'zoom_logo', [['In a call', 'In a meeting', 'Weekly sync'], ['Presenting', 'Sharing the screen', 'Weekly sync']]),
  site('846725225219489812', 'icon', [['In a call', 'In a meeting', 'Weekly sync'], ['Chatting', 'Reading the chat']]),
  site('547436289960574977', 'logo', [['Scrolling', 'Scrolling the feed'], ['Reels', 'Watching reels'], ['Messages', 'Reading messages']]),
  media('842112189618978897', 2, 'Song title', 'Artist', 'applemusic-logo'),
  media('669359568391766018', 3, 'Movie night', 'Now playing', 'banner-icon'),
  media('463097721130188830', 3, 'A video you’d never admit to', 'Some Channel', 'yt_lg'),
  media('463151177836658699', 2, 'Song title', 'Artist', 'ytm_lg'),
  media('499981204045430784', 3, 'Stranger Things', 'Season 4 • Episode 9', 'nflix_lg'),
  media('705139844883677224', 3, 'The Boys', 'Season 4 • Episode 8', 'pvid', 'playing', 'paused'),
  media('630236276829716483', 3, 'The Mandalorian', 'Season 3 • Episode 8', 'disneyplus-logo'),
  media('608065709741965327', 3, 'One Piece', 'Episode 1071', 'lg'),
  media('802958789555781663', 3, 'Stream title', 'Streamer', 'twitch'),
  media('802958833214423081', 2, 'Song title', 'Artist', 'soundcloud'),
  media('721748388143562852', 3, 'movie.mkv', 'Now playing', 'vlc'),
  { match: 'valorant', vary: [names('Ascent', 'Bind', 'Haven', 'Split', 'Lotus', 'Sunset', 'Icebox', 'Pearl'), names('Jett', 'Reyna', 'Sage', 'Omen', 'Sova', 'Raze', 'Clove')], base: { partySize: 5, partyMax: 5, smallText: 'Jett • Radiant' }, stages: [
    ['In lobby', { details: 'Competitive', state: 'In Lobby', partySize: 2 }],
    ['In queue', { details: 'Competitive', state: 'In Queue' }],
    ['Agent select', { details: 'Competitive • Ascent', state: 'Agent Select', largeText: 'Ascent' }],
    ['In match', { activityType: 5, details: 'Competitive • Ascent', state: 'In Match • 12 - 3', largeText: 'Ascent', timer: 'reset' }]
  ], play: {
    pre: [['In lobby', 20, 60], ['In queue', 40, 200], ['Agent select', 75, 90]],
    score: { ...ROUNDS, stage: 'In match', to: 13, secs: [85, 125], text: 'In Match • {a} - {b}' }
  } },
  { match: 'league of legends', vary: [names('Yasuo', 'Ahri', 'Lee Sin', 'Jinx', 'Zed', 'Lux')], base: { details: 'Ranked Solo/Duo', partySize: 2, partyMax: 2, smallText: 'Challenger I' }, stages: [
    ['In lobby', { state: 'In Lobby' }],
    ['In queue', { state: 'In Queue' }],
    ['Champion select', { details: 'Summoner’s Rift (Ranked Solo/Duo)', state: 'Champion Select' }],
    ['In game', { details: 'Summoner’s Rift (Ranked Solo/Duo)', state: 'In Game • 21/0/7 Yasuo', largeText: 'Yasuo', timer: 'reset' }]
  ], play: {
    pre: [['In lobby', 20, 60], ['In queue', 60, 240], ['Champion select', 90, 150]],
    score: { kind: 'stats', stage: 'In game', length: [1500, 2200], secs: [60, 150], text: 'In Game • {k}/{d}/{as} Yasuo', won: 'Victory • {k}/{d}/{as}', lost: 'Defeat • {k}/{d}/{as}' }
  } },
  { match: 'counter-strike', vary: [names('Mirage', 'Inferno', 'Dust II', 'Nuke', 'Ancient', 'Anubis')], base: { partySize: 5, partyMax: 5, smallText: 'Rating 32,000' }, stages: [
    ['In lobby', { details: 'Premier', state: 'In Lobby' }],
    ['In queue', { details: 'Premier', state: 'Searching for a match' }],
    ['Warmup', { details: 'Premier • Mirage', state: 'Warmup' }],
    ['In match', { activityType: 5, details: 'Premier • Mirage', state: 'Score 12 : 4', timer: 'reset' }]
  ], play: {
    pre: [['In lobby', 20, 60], ['In queue', 30, 180], ['Warmup', 40, 60]],
    score: { ...ROUNDS, stage: 'In match', to: 13, secs: [90, 130], text: 'Score {a} : {b}' }
  } },
  { match: 'fortnite', base: { details: 'Battle Royale • Squads', partySize: 4, partyMax: 4 }, stages: [
    ['In lobby', { state: 'In Lobby' }],
    ['In queue', { state: 'Matchmaking' }],
    ['In match', { state: '12 players left • 9 eliminations', timer: 'reset' }],
    ['Victory', { state: 'Victory Royale! • 17 eliminations' }]
  ], play: {
    pre: [['In lobby', 20, 60], ['In queue', 15, 60]],
    score: { kind: 'survive', stage: 'In match', from: 100, drop: [3, 9], secs: [40, 90], text: '{left} players left • {k} eliminations', won: 'Victory Royale! • {k} eliminations', lost: 'Eliminated • #{left} • {k} eliminations' }
  } },
  { match: 'rocket league', base: { details: 'Ranked Doubles • Supersonic Legend', partySize: 2, partyMax: 2 }, stages: [
    ['In lobby', { state: 'In Main Menu' }],
    ['In queue', { state: 'Searching' }],
    ['In match', { activityType: 5, state: 'Score 3 - 0', timer: 'left', timerMinutes: 5 }],
    ['Overtime', { activityType: 5, state: 'Overtime • Score 3 - 3', timer: 'reset' }]
  ], play: {
    pre: [['In lobby', 15, 45], ['In queue', 20, 90]],
    score: { ...ROUNDS, stage: 'In match', to: 3, secs: [40, 100], text: 'Score {a} - {b}' }
  } },
  { match: 'overwatch', vary: [names('Kiriko', 'Tracer', 'Ana', 'Genji', 'Mercy'), names('Colosseo', 'New Queen Street', 'Esperança')], base: { partySize: 5, partyMax: 5, smallText: 'Champion 1' }, stages: [
    ['In lobby', { details: 'Competitive', state: 'In Lobby' }],
    ['In queue', { details: 'Competitive', state: 'In Queue' }],
    ['In match', { details: 'Competitive Push • Colosseo', state: 'Winning 1 - 0 • Kiriko', timer: 'reset' }]
  ], play: {
    pre: [['In lobby', 20, 60], ['In queue', 60, 240]],
    score: { ...ROUNDS, stage: 'In match', to: 2, secs: [300, 480], text: 'Score {a} - {b} • Kiriko' }
  } },
  { match: 'apex', base: { details: 'Ranked • Apex Predator', partySize: 3, partyMax: 3 }, stages: [
    ['In lobby', { state: 'In Lobby' }],
    ['In queue', { state: 'Matchmaking' }],
    ['In match', { state: 'Final circle • 20 kills', timer: 'reset' }],
    ['Champion', { state: 'Champion! • 20 kills' }]
  ], play: {
    pre: [['In lobby', 20, 60], ['In queue', 20, 90]],
    score: { kind: 'survive', stage: 'In match', from: 20, drop: [1, 2], secs: [60, 120], text: 'Squads left: {left} • {k} kills', won: 'Champion! • {k} kills', lost: 'Eliminated • #{left} • {k} kills' }
  } },
  { match: 'minecraft', base: {}, stages: [
    ['Main menu', { details: 'Main Menu' }],
    ['Survival', { details: 'Survival • Day 4,096', state: 'Mining diamonds' }],
    ['Ender Dragon', { details: 'Hardcore • Day 4,096', state: 'Fighting the Ender Dragon', timer: 'reset' }]
  ], play: { pre: [['Main menu', 20, 60], ['Survival', 1200, 2400], ['Ender Dragon', 300, 900]] } },
  { match: 'piano tiles', vary: [names('Little Star', 'Canon in D', 'Für Elise', 'Jingle Bells', 'Turkish March', 'Flight of the Bumblebee', 'Croatian Rhapsody')],
    base: { largeImage: 'https://play-lh.googleusercontent.com/f7YcB5_a-gTjR3joD0qijksY2WYP7gcesj5vK3S2Wj5zGrF0H4xR7s_KHalQl9fS-dMJd1tF7dxd_Z1ZsDdh8pY=s512', largeText: 'Piano Tiles 2', smallText: 'Level 120' }, stages: [
    ['Menu', { details: 'Choosing a song', state: 'In the menu' }],
    ['Playing', { details: 'Playing Little Star', state: 'Score 1,024 • ★★★', timer: 'reset' }],
    ['Crowns', { details: 'Playing Little Star', state: '👑👑👑 • Score 2,560' }],
    ['Endless', { details: 'Endless • Little Star', state: 'Speed 9.8 tiles/s', timer: 'reset' }],
    ['Arena', { activityType: 5, details: 'Arena • Little Star', state: 'Winning 3,120 - 2,980', timer: 'reset' }]
  ], play: { pre: [['Menu', 15, 45], ['Playing', 60, 150], ['Crowns', 30, 90], ['Menu', 10, 30], ['Endless', 120, 300], ['Arena', 60, 120]] } },
  { match: 'rise of kingdoms', base: { details: 'Kingdom 1234 • Power 980M', smallText: 'Governor' }, stages: [
    ['In city', { state: 'Upgrading City Hall 25' }],
    ['Rallying', { state: 'Leading a rally on a Pass' }],
    ['KvK', { state: 'Winning the KvK', timer: 'reset' }]
  ], play: { pre: [['In city', 600, 1200], ['Rallying', 300, 900], ['KvK', 900, 1800]] } },
  { match: '', base: { details: 'Ranked match', partySize: 1, partyMax: 4 }, stages: [
    ['In lobby', { state: 'In Lobby' }],
    ['In queue', { state: 'In Queue' }],
    ['In match', { state: 'Winning 3 - 0', timer: 'reset' }]
  ], play: {
    pre: [['In lobby', 20, 60], ['In queue', 30, 150]],
    score: { ...ROUNDS, stage: 'In match', to: 3, secs: [120, 300], text: 'Score {a} - {b}' }
  } }
];

const rand = ([min, max]) => min + Math.floor(Math.random() * (max - min + 1));

// Auto-play settings: the share of rounds and matches you win, and a multiplier for how long each step lasts.
const autoplaySettings = () => ({ win: Number(load('winRate', '60')) / 100, speed: Number(load('autoSpeed', '1')) });

// One match as [second line, seconds] pairs, ending with the result. `win` is your chance per round or match.
function matchLines(score, win = 0.6) {
  const v = { a: 0, b: 0, k: 0, d: 0, as: 0, left: score.from };
  const lines = [];
  const line = (text, seconds) => lines.push([text.replace(/\{(\w+)\}/g, (_, name) => v[name]), seconds]);
  let won;
  if (score.kind === 'rounds') {
    while (v.a < score.to && v.b < score.to) {
      line(score.text, rand(score.secs));
      if (Math.random() < win) v.a++; else v.b++;
    }
    won = v.a === score.to;
  } else if (score.kind === 'survive') {
    won = Math.random() < win * 2 / 3; // one squad of many wins less often than one team of two
    const until = won ? 1 : rand([2, Math.ceil(score.from / 4)]);
    while (v.left > until) {
      line(score.text, rand(score.secs));
      v.left = Math.max(until, v.left - rand(score.drop));
      if (Math.random() < 0.5) v.k++;
    }
  } else {
    for (let time = 0, end = rand(score.length); time < end; time += lines.at(-1)[1]) {
      line(score.text, rand(score.secs));
      const r = Math.random();
      if (r < 0.4) v.k++; else if (r < 0.55) v.d++; else v.as++;
    }
    won = Math.random() < win;
  }
  line(won ? score.won : score.lost, rand([15, 30]));
  return lines;
}

// Sessions back to back for about four hours; stopping the game ends it sooner. `keep` (images, links,
// Ask to Join) is applied to every step.
function sessionPlan(example, keep, clockKept = {}) {
  const { win, speed } = autoplaySettings();
  // This round's map, agent or file: [texts in the stages, texts to show instead] per `vary` group.
  let swaps = [];
  const swap = (text) => swaps.reduce((t, [from, to]) => from.reduce((t2, f, i) => t2.replaceAll(f, to[i]), t), text);
  const stage = (label) => Object.fromEntries(
    Object.entries({ ...keep, ...example.base, ...example.stages.find(([l]) => l === label)[1] })
      .map(([name, value]) => [name, typeof value === 'string' ? swap(value) : value])
  );
  const steps = [];
  let total = 0;
  const add = (presence, seconds, keepTimer = false) => {
    seconds = Math.max(5, Math.round(seconds * speed));
    steps.push({ presence: { ...presence, ...clockKept }, seconds, keepTimer });
    total += seconds;
  };
  while (total < 4 * 3600) {
    swaps = (example.vary ?? []).map((options) => [options[0], options[rand([0, options.length - 1])]]);
    for (const [label, min, max] of example.play.pre) add({ ...stage(label), timer: example.play.steady ? '' : 'reset' }, rand([min, max]));
    const { score } = example.play;
    if (!score) continue;
    const match = stage(score.stage);
    matchLines(score, win).forEach(([state, seconds], i) => add({ ...match, state: swap(state), timer: match.timer || 'reset' }, seconds, i > 0));
  }
  return steps;
}

// +1 to one side of the last "12 - 3" or "12 : 3" in the second line, then saves.
function bumpScore(side) {
  const input = $('presenceForm').elements.state;
  const last = [...input.value.matchAll(/(\d+)(\s*[-:]\s*)(\d+)/g)].at(-1);
  if (last) {
    const [all, a, sep, b] = last;
    const next = side === 0 ? `${Number(a) + 1}${sep}${b}` : `${a}${sep}${Number(b) + 1}`;
    input.value = input.value.slice(0, last.index) + next + input.value.slice(last.index + all.length);
  } else {
    const head = input.value.trim();
    input.value = `${head ? `${head} • ` : 'Score '}${side === 0 ? '1 - 0' : '0 - 1'}`;
  }
  $('presenceForm').requestSubmit();
}

// The fields a stage or auto-play step doesn't set, kept from the form.
function keptFields() {
  const { appName, largeImage, largeText, smallImage, smallText, detailsUrl, stateUrl, askToJoin, askToStream, button1Label, button1Url, button2Label, button2Url } = readPresence();
  return { appName, largeImage, largeText, smallImage, smallText, detailsUrl, stateUrl, askToJoin, askToStream, button1Label, button1Url, button2Label, button2Url };
}

async function toggleAutoplay(game) {
  if (state.autoplay.has(game.key)) {
    state.autoplay.delete(game.key);
    await invoke('play_presence', { key: game.key, steps: [] });
    fillPresence(game.presence);
    log(`Stopped auto-play for ${game.name}; its saved status is back.`);
    render();
    return;
  }
  if (!state.running[game.key]) {
    await warnIfDiscordClosed();
    await launch(game);
    if (!state.running[game.key]) return;
  }
  state.autoplay.set(game.key, null);
  try {
    await invoke('play_presence', { key: game.key, steps: sessionPlan(presenceExample(game), keptFields(), clockFields()) });
    log(`Auto-playing ${game.name}: lobby, queue, then a match. Stop the game or auto-play to end it.`, 'ok');
  } catch (e) {
    state.autoplay.delete(game.key);
    log(`Couldn’t start auto-play: ${e}`, 'error');
  }
  render();
}

const presenceExample = (game) =>
  PRESENCE_EXAMPLES.find((e) => (e.ids ? e.ids.includes(game.appId) : game.name.toLowerCase().includes(e.match)));

function fillPresence(presence = {}) {
  for (const input of $('presenceForm').elements) {
    if (input.type === 'checkbox') input.checked = Boolean(presence[input.name]);
    else if (input.name === 'timerMinutes') input.value = presence.timerMinutes ? formatMinutes(presence.timerMinutes) : '';
    else if (input.name) input.value = presence[input.name] || (input.tagName === 'SELECT' ? input.options[0].value : '');
  }
}

function readPresence() {
  const data = Object.fromEntries(new FormData($('presenceForm')));
  const number = (name) => Number(data[name]) || 0;
  return {
    ...data,
    activityType: number('activityType'),
    partySize: number('partySize'),
    partyMax: number('partyMax'),
    timerMinutes: parseMinutes(data.timerMinutes),
    askToJoin: data.askToJoin === 'on',
    timerAlways: data.timerAlways === 'on',
    askToStream: data.askToStream === 'on'
  };
}

function useStage(stage) {
  fillPresence({ ...keptFields(), ...stage, ...clockFields() });
  $('presenceForm').requestSubmit();
}

// "27:39" (or "27:39:10") is hours:minutes; a plain number is minutes.
function parseMinutes(text = '') {
  const parts = String(text).trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  return Math.floor(parts.length === 1 ? parts[0] : parts[0] * 60 + parts[1]);
}
const formatMinutes = (minutes) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;

// A locked or set-time clock is the user's own choice, so stage buttons and auto-play keep it.
function clockFields() {
  const { timer, timerMinutes, timerAlways } = readPresence();
  return ['ago', 'from'].includes(timer) ? { timer, timerMinutes, timerAlways } : {};
}

// ---- Preview and presets ----

const TYPE_LABEL = { 0: 'Playing', 2: 'Listening to', 3: 'Watching', 5: 'Competing in' };

function previewImage(game, value) {
  const src = /^https?:\/\//.test(value)
    ? value
    : state.assets.has(value) && `https://cdn.discordapp.com/app-assets/${game.appId}/${state.assets.get(value)}.png?size=128`;
  return src ? Object.assign(el('img'), { src, alt: '' }) : null;
}

// What the timer line reads right now, for the form as filled in.
function previewClock(game, p) {
  const set = p.timerMinutes * 60000;
  if (p.timer === 'left') return set ? `${clock(set)} left` : '';
  if (p.timer === 'ago') return set ? `${clock(set)} (locked)` : '';
  if (p.timer === 'reset') return 'restarts at 0:00 when saved';
  if (p.timer === 'from') {
    const saved = game.presence;
    if (saved?.timer !== 'from' || !saved.timerStart || saved.timerMinutes !== p.timerMinutes) return set ? `${clock(set)} (starts when saved)` : '';
    return clock((saved.timerPausedAt || Date.now()) - saved.timerStart) + (saved.timerPausedAt ? ' (paused until launch)' : '');
  }
  const run = state.running[game.key];
  return run ? clock(Date.now() - run.startedAt) : '0:00 (starts at launch)';
}

// A card like the one on a Discord profile, from the form as it is now (saved or not).
function renderPreview() {
  const game = state.view.type === 'game' && gameByKey(state.view.id);
  if (!game) return;
  const p = readPresence();
  const images = el('div', 'preview-art');
  images.append(previewImage(game, p.largeImage) ?? art(game, 'thumb'));
  const small = previewImage(game, p.smallImage);
  if (small) {
    small.className = 'preview-small';
    images.append(small);
  }
  const lines = el('div', 'preview-lines');
  const party = p.partyMax > 0 && p.partySize <= p.partyMax ? ` (${p.partySize} of ${p.partyMax})` : '';
  const timer = el('span', 'subtle', previewClock(game, p));
  timer.id = 'previewClock';
  lines.append(
    el('span', 'preview-kind', TYPE_LABEL[p.askToJoin || p.askToStream ? 0 : p.activityType] ?? 'Playing'),
    el('strong', '', p.appName.trim() || game.name),
    ...[p.details, p.state && p.state + party].filter(Boolean).map((text) => el('span', '', text)),
    timer
  );
  const buttons = [p.askToJoin && 'Ask to Join', !p.askToJoin && p.button1Url && p.button1Label, !p.askToJoin && p.button2Url && p.button2Label].filter(Boolean);
  if (buttons.length) {
    const row = el('div', 'preview-buttons');
    row.append(...buttons.map((text) => el('span', '', text)));
    lines.append(row);
  }
  $('presencePreview').replaceChildren(images, lines);
}

function renderPresets(game) {
  const presets = game.presets ?? [];
  const option = (text, value) => Object.assign(el('option', '', text), { value });
  $('presetSelect').replaceChildren(option(presets.length ? 'Saved statuses…' : 'No saved statuses yet', ''), ...presets.map((p) => option(p.name, p.name)));
  $('presetDeleteBtn').disabled = true;
}

async function savePresets(game, presets) {
  try {
    const updated = await invoke('set_presets', { key: game.key, presets });
    state.library = state.library.map((g) => (g.key === game.key ? updated : g));
    renderPresets(updated);
  } catch (e) {
    log(`Couldn’t save the presets: ${e}`, 'error');
  }
}

async function savePresence(game, presence) {
  try {
    const updated = await invoke('set_presence', { key: game.key, presence });
    state.library = state.library.map((g) => (g.key === game.key ? updated : g));
    if (state.autoplay.delete(game.key)) log(`Stopped auto-play for ${game.name}.`);
    render();
    if (!updated.presence) log(`Cleared the Discord status for ${game.name}.`);
    else log(`Saved the Discord status for ${game.name}; ${state.running[game.key] ? 'Discord shows it within a few seconds' : 'it shows when you launch the game'}.`, 'ok');
  } catch (e) {
    log(`Couldn’t save the status: ${e}`, 'error');
  }
}

function renderGroup() {
  const group = groupById(state.view.id);
  const games = groupGames(group);
  const running = games.filter((g) => state.running[g.key]).length;
  $('groupName').textContent = group.name;
  $('groupStatus').textContent = `${plural(games.length, 'game')}${running ? ` · ${running} running` : ''}`;
  $('groupLaunchBtn').textContent = running === games.length && games.length ? 'Stop all' : 'Launch all';
  $('groupLaunchBtn').classList.toggle('stop', running === games.length && games.length > 0);
  $('groupLaunchBtn').disabled = !games.length;
  $('groupEmpty').hidden = games.length > 0;
  $('groupGames').replaceChildren(...games.map((game) => memberItem(group, game)));
}

function memberItem(group, game) {
  const item = el('li', `member${state.running[game.key] ? ' running' : ''}`);
  const open = el('button', 'member-main');
  const time = el('span', 'nav-meta');
  time.dataset.timeFor = game.key;
  open.append(cachedArt(game, 'member'), el('span', 'member-name', game.name), time);
  open.onclick = () => setView('game', game.key);
  const remove = el('button', 'icon-btn', '✕');
  remove.setAttribute('aria-label', `Remove ${game.name} from ${group.name}`);
  remove.onclick = () => saveGroup({ ...group, keys: group.keys.filter((k) => k !== game.key) });
  item.append(open, remove);
  return item;
}

// Play time and auto-stop countdowns, refreshed every second without re-rendering.
function tick() {
  for (const node of document.querySelectorAll('[data-time-for]')) {
    const run = state.running[node.dataset.timeFor];
    node.textContent = run ? runLabel(run) : '';
  }
  const game = state.view.type === 'game' && gameByKey(state.view.id);
  if (game && $('previewClock')) $('previewClock').textContent = previewClock(game, readPresence());
}

function setView(type, id = '') {
  state.view = { type, id };
  save('view', type === 'discover' ? 'discover' : `${type}:${id}`);
  render();
  if (type === 'discover') $('catalogSearch').focus();
}

// ---- Library ----

async function refresh() {
  let autoplay;
  [state.library, state.running, state.groups, autoplay] = await Promise.all([
    invoke('get_library'),
    invoke('get_running'),
    invoke('get_groups'),
    invoke('get_autoplay')
  ]);
  state.autoplay = new Map(autoplay.map((key) => [key, state.autoplay.get(key) ?? null]));
  const { type, id } = state.view;
  if ((type === 'game' && !gameByKey(id)) || (type === 'group' && !groupById(id))) state.view = { type: 'discover', id: '' };
  for (const key of state.selected) if (!gameByKey(key)) state.selected.delete(key);
  render();
  markCards();
}

async function toggleFavorite(key) {
  const updated = await invoke('toggle_favorite', { key });
  if (updated) state.library = state.library.map((g) => (g.key === key ? updated : g));
  render();
}

async function checkDiscord() {
  const running = await invoke('discord_running');
  $('discordWarning').hidden = running;
  return running;
}

async function warnIfDiscordClosed() {
  if (!(await checkDiscord())) log('Discord isn’t running, so it won’t show the game until you open it.', 'warn');
}

async function launch(game) {
  const minutes = state.autoStop || null;
  const r = await invoke('launch_game', { key: game.key, minutes });
  if (!r.ok) {
    log(`Couldn’t launch ${game.name}: ${r.error}`, 'error');
    return;
  }
  state.running[game.key] = r.run;
  if (game.presence?.timer === 'from') state.library = await invoke('get_library'); // its clock just resumed
  if (r.alreadyRunning) log(`${game.name} is already running.`);
  else log(`Launched ${game.name}${minutes ? `; it stops after ${minutes} min` : ''}.`, 'ok');
  render();
}

async function stop(game) {
  // Cleared first so the game-exited event for this stop isn't logged twice.
  delete state.running[game.key];
  render();
  await invoke('stop_game', { key: game.key });
  if (game.presence?.timer === 'from') {
    state.library = await invoke('get_library'); // its clock just paused
    render();
  }
  log(`Stopped ${game.name}.`);
}

async function launchMany(games) {
  const idle = games.filter((g) => !state.running[g.key]);
  if (!idle.length) {
    log('Those games are already running.');
    return;
  }
  await warnIfDiscordClosed();
  for (const game of idle) await launch(game);
}

async function stopMany(games) {
  for (const game of games.filter((g) => state.running[g.key])) await stop(game);
}

async function addGames(entries) {
  try {
    const added = await invoke('add_games', { games: entries });
    await refresh();
    log(added.length === 1 ? `Added ${added[0].name}.` : `Added ${plural(added.length, 'game')}.`, 'ok');
    return added;
  } catch (e) {
    log(`Couldn’t add games: ${e}`, 'error');
    return [];
  }
}

async function removeGames(games) {
  if (!games.length) return;
  if (games.length > 1 && !(await confirmAction('Remove games?', `Remove ${games.length} games from your library? Running ones are stopped.`, 'Remove'))) return;
  for (const game of games) delete state.running[game.key];
  await invoke('remove_games', { keys: games.map((g) => g.key) });
  state.selected.clear();
  await refresh();
  log(games.length === 1 ? `Removed ${games[0].name} from your library.` : `Removed ${games.length} games from your library.`);
}

async function createShortcut(game) {
  const r = await invoke('create_shortcut', { key: game.key });
  if (r.ok) log(`Created a desktop shortcut for ${game.name}.`, 'ok');
  else log(`Couldn’t create a shortcut: ${r.error}`, 'error');
}

function setSelecting(on) {
  state.selecting = on;
  state.selected.clear();
  $('selectBtn').setAttribute('aria-pressed', String(on));
  $('selectBtn').textContent = on ? 'Done' : 'Select';
  render();
}

function toggleSelected(key) {
  if (state.selected.has(key)) state.selected.delete(key);
  else state.selected.add(key);
  render();
}

const selectedGames = () => [...state.selected].map(gameByKey).filter(Boolean);

// ---- Groups ----

async function saveGroup(group) {
  const saved = await invoke('save_group', { group });
  state.groups = await invoke('get_groups');
  render();
  return saved;
}

async function newGroup(keys = []) {
  const name = await askName('New group', '');
  if (name === null) return null;
  const group = await saveGroup({ id: '', name, keys });
  log(`Created the group ${group.name}.`, 'ok');
  return group;
}

async function addToGroup(keys) {
  if (!keys.length) return;
  const choice = await chooseGroup();
  if (!choice) return;
  let group;
  if (choice === 'new') {
    group = await newGroup(keys);
  } else {
    const existing = groupById(choice);
    group = await saveGroup({ ...existing, keys: [...existing.keys, ...keys] });
  }
  if (group) log(`Added ${keys.length === 1 ? gameByKey(keys[0]).name : plural(keys.length, 'game')} to ${group.name}.`, 'ok');
}

async function addFromLibrary(group) {
  const items = state.library
    .filter((g) => !group.keys.includes(g.key))
    .map((g) => ({ value: g.key, game: g, label: g.name, sub: g.rpc ? 'Rich Presence' : g.exe, checked: false }));
  if (!items.length) {
    log('Every game in your library is already in this group.');
    return;
  }
  const keys = await pickDialog({
    title: `Add to ${group.name}`,
    hint: 'Pick games from your library.',
    items,
    confirm: (n) => (n ? `Add ${plural(n, 'game')}` : 'Add')
  });
  if (keys.length) await saveGroup({ ...group, keys: [...group.keys, ...keys] });
}

async function deleteGroup(group) {
  await invoke('delete_group', { id: group.id });
  state.groups = await invoke('get_groups');
  setView('discover');
  log(`Deleted the group ${group.name}. Its games are still in your library.`);
}

// ---- Dialogs ----

function dialogResult(dialog) {
  return new Promise((resolve) => {
    dialog.returnValue = '';
    dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
    dialog.showModal();
  });
}

async function confirmAction(title, text, action) {
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  $('confirmBtn').textContent = action;
  return (await dialogResult($('confirmDialog'))) === 'confirm';
}

async function askName(title, value) {
  $('nameTitle').textContent = title;
  $('nameInput').value = value;
  const result = dialogResult($('nameDialog'));
  $('nameInput').select();
  return (await result) === 'confirm' ? $('nameInput').value.trim() || 'Group' : null;
}

// Returns a group id, 'new', or null when cancelled.
async function chooseGroup() {
  if (!state.groups.length) return 'new';
  $('groupChoices').replaceChildren(
    ...state.groups.map((group) => {
      const button = el('button', 'group-choice');
      button.value = `g:${group.id}`;
      button.append(el('span', 'group-badge', String(groupGames(group).length)), el('span', 'nav-name', group.name));
      const item = el('li');
      item.append(button);
      return item;
    })
  );
  const result = await dialogResult($('groupDialog'));
  if (result === 'new') return 'new';
  return result.startsWith('g:') ? result.slice(2) : null;
}

// Checklist dialog; resolves with the ticked values ([] when cancelled).
async function pickDialog({ title, hint, items, confirm }) {
  $('pickTitle').textContent = title;
  $('pickHint').textContent = hint;
  const rows = items.map((item) => {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = item.value;
    box.checked = item.checked;
    box.disabled = Boolean(item.disabled);
    const text = el('span', 'pick-text');
    text.append(el('span', 'pick-name', item.label), el('span', 'pick-sub', item.sub));
    const label = el('label', 'pick-item');
    label.append(box, art(item.game, 'pick'), text);
    const li = el('li');
    li.append(label);
    return { li, box };
  });
  $('pickList').replaceChildren(...rows.map((r) => r.li));
  const update = () => {
    const n = rows.filter((r) => r.box.checked).length;
    $('pickConfirmBtn').textContent = confirm(n);
    $('pickConfirmBtn').disabled = n === 0;
  };
  $('pickList').onchange = update;
  $('pickAllBtn').onclick = () => {
    for (const r of rows) if (!r.box.disabled) r.box.checked = true;
    update();
  };
  $('pickNoneBtn').onclick = () => {
    for (const r of rows) r.box.checked = false;
    update();
  };
  update();
  const result = await dialogResult($('pickDialog'));
  return result === 'confirm' ? rows.filter((r) => r.box.checked).map((r) => r.box.value) : [];
}

// ---- Import from this PC ----

async function importFromPc() {
  $('importBtn').disabled = true;
  log('Looking for games installed on this PC…');
  try {
    await catalogSync;
    const found = await invoke('scan_installed');
    if (!found.length) {
      log('No installed games from Discord’s list were found on this PC.');
      return;
    }
    const items = found.map(({ game, source }) => {
      const added = inLibrary(game);
      return { value: entryKey(game), game, label: game.name, sub: added ? `${source} · in your library` : source, checked: !added, disabled: added };
    });
    const keys = await pickDialog({
      title: 'Import installed games',
      hint: `Found ${plural(found.length, 'game')} from Discord’s list on this PC.`,
      items,
      confirm: (n) => (n ? `Add ${plural(n, 'game')}` : 'Add')
    });
    const games = found.map((f) => f.game).filter((g) => keys.includes(entryKey(g)));
    if (games.length) await addGames(games);
  } catch (e) {
    log(`Couldn’t scan this PC: ${e}`, 'error');
  } finally {
    $('importBtn').disabled = false;
  }
}

// ---- Find games (Discover) ----

const showingShelves = () => !state.catalog.query.trim() && state.catalog.kind === 'all';

async function loadDiscover() {
  if (discoverLoading) return;
  discoverLoading = true;
  if (showingShelves()) $('discoverBody').replaceChildren(el('p', 'hint', 'Loading popular games…'));
  try {
    await catalogSync;
    state.discover = await invoke('discover');
  } catch (e) {
    log(`Couldn’t load popular games: ${e}`, 'error');
    state.discover = { mostPlayed: [], topRated: [], beyondSteam: [], mobile: [], apps: [], count: 0 };
  }
  discoverLoading = false;
  const d = state.discover;
  if (d.count) {
    $('listInfo').textContent = `${plural(d.count, 'game')} and apps in Discord’s list${d.updatedAt ? `, updated ${new Date(d.updatedAt).toLocaleDateString()}` : ''}. Every one can be shown in Discord.`;
  }
  if (showingShelves()) renderShelves();
}

function renderShelves() {
  const d = state.discover;
  const shelves = [
    ['Most played on Steam right now', d.mostPlayed],
    ['Top rated on Steam', d.topRated],
    ['Popular beyond Steam', d.beyondSteam],
    ['Mobile games', d.mobile],
    ['Apps with a Discord status (editors, video, music)', d.apps]
  ].filter(([, cards]) => cards.length);
  if (!shelves.length) {
    $('discoverBody').replaceChildren(el('p', 'hint', 'Couldn’t load popular games right now. Search still works.'));
    return;
  }
  $('discoverBody').replaceChildren(
    ...shelves.map(([title, cards]) => {
      const shelf = el('section', 'shelf');
      const grid = el('ul', 'card-grid');
      grid.append(...cards.slice(0, SHELF_SIZE).map((c) => card(c.game, c.note)));
      shelf.append(el('h2', '', title), grid);
      return shelf;
    })
  );
}

function card(entry, note = '') {
  const button = el('button', 'card');
  button.dataset.key = entryKey(entry);
  button.dataset.note = note;
  const badges = el('span', 'badges');
  if (entry.rpc) badges.append(el('span', 'badge', 'Rich Presence'));
  if (entry.mobile) badges.append(el('span', 'badge', 'Mobile'));
  button.append(art(entry, 'tile'), el('span', 'card-name', entry.name), el('span', 'card-meta'), badges);
  button.onclick = () => togglePick(entry);
  markCard(button);
  const item = el('li');
  item.append(button);
  return item;
}

// "In library" cards can't be picked; picked ones show a check.
function markCard(button) {
  const added = state.library.some((g) => g.key === button.dataset.key);
  button.disabled = added;
  button.setAttribute('aria-pressed', String(!added && state.picked.has(button.dataset.key)));
  button.querySelector('.card-meta').textContent = added ? 'In your library' : button.dataset.note;
}

function markCards() {
  for (const button of document.querySelectorAll('.card')) markCard(button);
}

function togglePick(entry) {
  const key = entryKey(entry);
  if (state.picked.has(key)) state.picked.delete(key);
  else state.picked.set(key, entry);
  markCards();
  renderPickBar();
}

function renderPickBar() {
  const n = state.picked.size;
  $('pickBar').hidden = n === 0;
  $('pickCount').textContent = `${n} selected`;
  $('pickAddBtn').textContent = `Add ${plural(n, 'game')}`;
}

async function addPicked() {
  const entries = [...state.picked.values()];
  state.picked.clear();
  renderPickBar();
  await addGames(entries);
}

async function searchCatalog(reset) {
  const c = state.catalog;
  if (reset) {
    Object.assign(c, { offset: 0, hasMore: false, loading: false, token: c.token + 1 });
    if (showingShelves()) {
      if (state.discover) renderShelves();
      else loadDiscover();
      return;
    }
    $('discoverBody').replaceChildren(el('p', 'hint', 'Searching…'), el('ul', 'card-grid results'));
  }
  if (c.loading) return;
  c.loading = true;
  const token = c.token;
  await catalogSync;
  const page = await invoke('search_games', { filter: c.query, kind: c.kind, offset: c.offset, limit: PAGE_SIZE });
  if (token !== c.token) return; // a newer search replaced this one
  const body = $('discoverBody');
  if (c.offset === 0) {
    body.firstElementChild.textContent = page.total ? plural(page.total, 'result') : 'No games found.';
    // Apps missing from Discord's game list can still be shown by their application id.
    const id = c.query.trim();
    if (!page.total && /^\d{15,25}$/.test(id)) body.append(lookupButton(id));
  }
  body.querySelector('.results').append(...page.items.map((g) => card(g)));
  c.offset += page.items.length;
  c.hasMore = page.hasMore;
  c.loading = false;
}

function lookupButton(id) {
  const button = el('button', 'btn', `Look up Discord app ${id}`);
  button.onclick = async () => {
    try {
      const entry = await invoke('lookup_app', { id });
      $('discoverBody').querySelector('.results').append(card(entry, 'Discord app'));
      $('discoverBody').firstElementChild.textContent = '1 result';
      button.remove();
    } catch (e) {
      log(String(e), 'error');
    }
  };
  return button;
}

// ---- Settings ----

async function openSettings() {
  const form = $('settingsForm');
  const settings = await invoke('get_settings');
  form.elements.showAll.checked = settings.showAll;
  form.elements.startWithWindows.checked = settings.startWithWindows;
  form.elements.winRate.value = load('winRate', '60');
  form.elements.autoSpeed.value = load('autoSpeed', '1');
  $('updateStatus').textContent = `You have version ${settings.version}.`;
  const jf = settings.jellyfin;
  form.elements.jfEnabled.checked = jf.enabled;
  form.elements.jfUrl.value = jf.url;
  form.elements.jfUser.value = jf.user;
  form.elements.jfKey.value = '';
  // The saved key never comes back to the window; leaving the box empty keeps it.
  form.elements.jfKey.placeholder = jf.hasKey ? 'Saved (leave empty to keep it)' : 'Dashboard → API Keys → +';
  if ((await dialogResult($('settingsDialog'))) !== 'confirm') return;
  save('winRate', form.elements.winRate.value);
  save('autoSpeed', form.elements.autoSpeed.value);
  try {
    await invoke('set_settings', {
      showAll: form.elements.showAll.checked,
      startWithWindows: form.elements.startWithWindows.checked,
      jellyfin: jellyfinFields()
    });
    log(form.elements.jfEnabled.checked ? 'Saved the settings. The Jellyfin tracker is on.' : 'Saved the settings.', 'ok');
  } catch (e) {
    log(`Couldn’t save the settings: ${e}`, 'error');
  }
}

function jellyfinFields() {
  const f = $('settingsForm').elements;
  return { enabled: f.jfEnabled.checked, url: f.jfUrl.value, apiKey: f.jfKey.value, user: f.jfUser.value };
}

async function testJellyfin() {
  const { url, apiKey, user } = jellyfinFields();
  $('jfStatus').textContent = 'Asking the server…';
  try {
    $('jfStatus').textContent = await invoke('jellyfin_test', { url, apiKey, user });
  } catch (e) {
    $('jfStatus').textContent = String(e);
  }
}

async function checkUpdate() {
  $('updateStatus').textContent = 'Checking…';
  try {
    // A found update opens the update dialog through the "update-available" event.
    $('updateStatus').textContent = (await invoke('check_update')) ? 'An update is available.' : 'You have the latest version.';
  } catch (e) {
    $('updateStatus').textContent = `Couldn’t check for updates: ${e}`;
  }
}

async function exportLibrary() {
  try {
    log(`Saved your library and groups to ${await invoke('export_library')}.`, 'ok');
  } catch (e) {
    log(`Couldn’t export the library: ${e}`, 'error');
  }
}

async function importLibrary(file) {
  try {
    const { games = [], groups = [] } = JSON.parse(await file.text());
    const [addedGames, addedGroups] = await invoke('import_library', { games, groups });
    await refresh();
    log(`Imported ${plural(addedGames, 'game')} and ${plural(addedGroups, 'group')}; ones you already had were skipped.`, 'ok');
  } catch (e) {
    log(`Couldn’t import that file: ${e}`, 'error');
  }
}

// ---- Updates ----

listen('update-available', ({ payload }) => showUpdate(payload));

function showUpdate(payload) {
  if ($('updateDialog').open) return;
  $('updateVersion').textContent = `Version ${payload.version} is ready to install.`;
  $('updateNotes').textContent = payload.notes || 'No release notes.';
  $('updateProgressWrap').hidden = true;
  $('updateInstallBtn').disabled = false;
  $('updateLaterBtn').disabled = false;
  $('updateDialog').showModal();
  log(`Update ${payload.version} available.`, 'ok');
}

listen('update-progress', ({ payload }) => {
  const mb = (bytes) => (bytes / 1048576).toFixed(1);
  $('updateProgress').value = payload.percent;
  $('updateProgressText').textContent = payload.total
    ? `Downloading… ${Math.round(payload.percent)}% (${mb(payload.transferred)} / ${mb(payload.total)} MB)`
    : 'Downloading…';
});

listen('update-downloaded', async () => {
  $('updateProgressText').textContent = 'Download complete. Installing…';
  // Starts the installer, which closes this app.
  await invoke('update_quit_and_install');
});

$('updateInstallBtn').onclick = async () => {
  $('updateInstallBtn').disabled = true;
  $('updateLaterBtn').disabled = true;
  $('updateProgressWrap').hidden = false;
  const r = await invoke('update_install');
  if (!r.ok) {
    log(`Update failed: ${r.error}`, 'error');
    $('updateDialog').close();
  }
};
$('updateLaterBtn').onclick = () => $('updateDialog').close();

// ---- Events and startup ----

listen('presence-step', ({ payload: { key, presence } }) => {
  if (!state.autoplay.has(key)) return;
  state.autoplay.set(key, presence);
  if (state.view.type === 'game' && state.view.id === key) {
    fillPresence(presence);
    renderGame();
  }
});

listen('autoplay-ended', ({ payload: key }) => {
  state.autoplay.delete(key);
  render();
});

// Games launched from the tray menu.
listen('games-changed', refresh);

listen('game-exited', ({ payload: key }) => {
  if (!state.running[key]) return; // stopped from this window, already handled
  delete state.running[key];
  const game = gameByKey(key);
  log(`${game ? game.name : 'A game'} closed.`);
  render();
});

$('minimizeBtn').onclick = () => appWindow.minimize();
$('closeBtn').onclick = () => appWindow.close();
$('discoverBtn').onclick = () => setView('discover');
$('importBtn').onclick = importFromPc;
$('settingsBtn').onclick = openSettings;
$('exportBtn').onclick = exportLibrary;
$('checkUpdateBtn').onclick = checkUpdate;
$('jfTestBtn').onclick = testJellyfin;
$('importFileBtn').onclick = () => $('importFile').click();
$('importFile').onchange = (e) => {
  if (e.target.files[0]) importLibrary(e.target.files[0]);
  e.target.value = '';
};
for (const name of ['largeImage', 'smallImage']) $('presenceForm').elements[name].onfocus = () => { imageField = name; };
$('newGroupBtn').onclick = async () => {
  const group = await newGroup();
  if (group) setView('group', group.id);
};
$('libraryFilter').oninput = renderLibrary;
$('launchFavoritesBtn').onclick = () => launchMany(state.library.filter((g) => g.isFavorite));
$('selectBtn').onclick = () => setSelecting(!state.selecting);
$('selLaunchBtn').onclick = () => launchMany(selectedGames());
$('selStopBtn').onclick = () => stopMany(selectedGames());
$('selGroupBtn').onclick = () => addToGroup([...state.selected]);
$('selRemoveBtn').onclick = () => removeGames(selectedGames());

$('launchBtn').onclick = async () => {
  const game = gameByKey(state.view.id);
  if (state.running[game.key]) return stop(game);
  await warnIfDiscordClosed();
  await launch(game);
};
$('favoriteBtn').onclick = () => toggleFavorite(state.view.id);
$('gameGroupBtn').onclick = () => addToGroup([state.view.id]);
$('shortcutBtn').onclick = () => createShortcut(gameByKey(state.view.id));
$('removeBtn').onclick = () => removeGames([gameByKey(state.view.id)]);
$('presenceForm').onsubmit = (e) => {
  e.preventDefault();
  savePresence(gameByKey(state.view.id), readPresence());
};
$('scoreUsBtn').onclick = () => bumpScore(0);
$('scoreThemBtn').onclick = () => bumpScore(1);
$('autoplayBtn').onclick = () => toggleAutoplay(gameByKey(state.view.id));
$('presenceForm').oninput = renderPreview;
$('presetSelect').onchange = (e) => {
  const preset = (gameByKey(state.view.id).presets ?? []).find((p) => p.name === e.target.value);
  $('presetDeleteBtn').disabled = !preset;
  if (!preset) return;
  fillPresence(preset.presence);
  $('presenceForm').requestSubmit();
};
$('presetSaveBtn').onclick = async () => {
  const game = gameByKey(state.view.id);
  const name = await askName('Name this status', $('presetSelect').value);
  if (!name) return;
  await savePresets(game, [...(game.presets ?? []).filter((p) => p.name !== name), { name, presence: readPresence() }]);
  log(`Saved the preset “${name}” for ${game.name}.`, 'ok');
};
$('presetDeleteBtn').onclick = () => {
  const game = gameByKey(state.view.id);
  return savePresets(game, (game.presets ?? []).filter((p) => p.name !== $('presetSelect').value));
};
$('clockResetBtn').onclick = async () => {
  const game = gameByKey(state.view.id);
  try {
    const updated = await invoke('reset_clock', { key: game.key });
    state.library = state.library.map((g) => (g.key === game.key ? updated : g));
    render();
    log(`Restarted the clock for ${game.name}.`, 'ok');
  } catch (e) {
    log(`Couldn’t restart the clock: ${e}`, 'error');
  }
};
$('presenceClearBtn').onclick = () => {
  fillPresence();
  savePresence(gameByKey(state.view.id), null);
};
$('autoStop').onchange = (e) => {
  state.autoStop = Number(e.target.value);
  save('autoStop', String(state.autoStop));
};

$('groupLaunchBtn').onclick = () => {
  const games = groupGames(groupById(state.view.id));
  return games.every((g) => state.running[g.key]) ? stopMany(games) : launchMany(games);
};
$('groupAddBtn').onclick = () => addFromLibrary(groupById(state.view.id));
$('groupRenameBtn').onclick = async () => {
  const group = groupById(state.view.id);
  const name = await askName('Rename group', group.name);
  if (name !== null) await saveGroup({ ...group, name });
};
$('groupDeleteBtn').onclick = () => deleteGroup(groupById(state.view.id));

// Enter in the name box would otherwise press the form's first button (Cancel).
$('nameInput').onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('nameDialog').close('confirm');
  }
};

let searchTimer;
$('catalogSearch').oninput = (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.catalog.query = e.target.value;
    searchCatalog(true);
  }, 200);
};
for (const chip of document.querySelectorAll('.chip')) {
  chip.onclick = () => {
    state.catalog.kind = chip.dataset.kind;
    for (const c of document.querySelectorAll('.chip')) c.setAttribute('aria-pressed', String(c === chip));
    searchCatalog(true);
  };
}
$('discoverBody').onscroll = (e) => {
  const body = e.target;
  if (!showingShelves() && state.catalog.hasMore && body.scrollTop + body.clientHeight > body.scrollHeight - 400) searchCatalog(false);
};
$('pickClearBtn').onclick = () => {
  state.picked.clear();
  markCards();
  renderPickBar();
};
$('pickAddBtn').onclick = addPicked;
window.addEventListener('focus', checkDiscord);
setInterval(tick, 1000);

async function syncCatalog() {
  try {
    const r = await invoke('sync_game_list');
    log(r.updated ? 'Downloaded Discord’s latest game list.' : 'Discord’s game list is up to date.', 'ok');
    return r.updated;
  } catch (e) {
    log(`Couldn’t update Discord’s game list: ${e}`, 'error');
    return false;
  }
}

(async function init() {
  $('autoStop').value = String(state.autoStop);
  catalogSync = syncCatalog();
  await refresh();
  checkDiscord();
  // An update found while the window was closed.
  invoke('pending_update').then((update) => update && showUpdate(update), () => {});
  setInterval(() => invoke('check_update').catch(() => {}), 6 * 60 * 60 * 1000);
  // A fresh list can fill in cover art for games already in the library.
  if (await catalogSync) await refresh();
})();
