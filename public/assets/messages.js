const inbox = (() => {
  const el = id => document.getElementById(id);
  const dialog = el('inbox'), people = el('mailPeople'), log = el('mailLog');
  const search = el('mailSearch'), input = el('mailText'), form = el('mailForm');
  const scroll = el('mailScroll'), older = el('mailOlder'), status = el('mailStatus');
  const drafts = new Map();
  const sendButton = form.querySelector('[type="submit"]');
  const media = el('mailMedia'), video = media.querySelector('video'), fullImage = media.querySelector('img');
  const preview = el('mailPreview'), thumbnail = preview.querySelector('img');
  const picker = el('mailEmojis'), smile = el('mailSmile');
  const imageURLs = new Set();
  let attachment, choosing;

  function showEmoji(open) {
    picker.hidden = !open;
    smile.setAttribute('aria-expanded',String(open));
  }
  for (const emoji of '😀 😊 😍 🤩 😂 😅 🥰 😎 🤔 😢 😮 🙏 👏 👍 👌 💪 ✌️ ❤️ 💚 🌷 ⭐ 🎉 💯 ✅ 📚 ✏️ 🔥 🥳 🙌 🫶'.split(' ')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = emoji;
    button.onclick = () => {
      if (input.value.length - (input.selectionEnd - input.selectionStart) + emoji.length > input.maxLength) return;
      input.setRangeText(emoji,input.selectionStart,input.selectionEnd,'end');
      showEmoji(false);
      input.focus();
    };
    picker.append(button);
  }
  smile.onclick = () => showEmoji(picker.hidden);
  input.onfocus = () => showEmoji(false);
  dialog.addEventListener('click', e => {
    if (!picker.contains(e.target) && !smile.contains(e.target)) showEmoji(false);
  });

  function setAttachment(file) {
    if (thumbnail.src) URL.revokeObjectURL(thumbnail.src);
    thumbnail.removeAttribute('src');
    attachment = file;
    preview.hidden = !file;
    if (file) {
      thumbnail.src = URL.createObjectURL(file);
      status.textContent = '';
    }
  }
  el('mailRemove').onclick = () => setAttachment(null);
  function selectFile(id) {
    choosing = thread;
    el(id).click();
  }
  el('mailUpload').onclick = () => selectFile('mailFile');
  for (const field of [el('mailFile'),el('mailCapture')]) {
    field.onchange = () => {
      const file = field.files[0];
      field.value = '';
      if (!file || thread !== choosing) return;
      if (!['image/jpeg','image/png','image/webp'].includes(file.type) || file.size > 10*1024*1024) {
        status.textContent = 'Chọn ảnh JPG, PNG hoặc WebP tối đa 10 MB.';
        return;
      }
      setAttachment(file);
    };
  }

  let cameraPending = false;
  function stopCamera() {
    video.srcObject?.getTracks().forEach(track => track.stop());
    video.srcObject = null;
    video.hidden = el('mediaShot').hidden = fullImage.hidden = true;
    fullImage.removeAttribute('src');
  }
  media.onclose = stopCamera;
  el('mediaClose').onclick = () => media.close();
  el('mailCamera').onclick = async () => {
    if (cameraPending) return;
    if (!navigator.mediaDevices?.getUserMedia) return selectFile('mailCapture');
    const t = thread;
    cameraPending = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment',width:{ideal:1920}},audio:false});
      if (!dialog.open || t !== thread || media.open) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      video.srcObject = stream;
      video.hidden = false;
      media.showModal();
      await video.play();
      const ready = () => {
        if (media.open && video.srcObject === stream) el('mediaShot').hidden = false;
      };
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) ready();
      else video.addEventListener('loadeddata', ready, {once:true});
    } catch {
      if (video.srcObject) { stopCamera(); media.close(); }
      if (thread === t) status.textContent = 'Không mở được camera. Hãy kiểm tra quyền camera hoặc chọn ảnh có sẵn.';
    } finally {
      cameraPending = false;
    }
  };
  el('mediaShot').onclick = () => {
    if (!video.videoWidth) return;
    const t = thread;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video,0,0);
    stopCamera();
    media.close();
    canvas.toBlob(blob => {
      if (thread === t && blob) setAttachment(blob);
    },'image/jpeg',.9);
  };

  async function sendImage(t, body, file) {
    const payload = new FormData();
    payload.append('image',file,'photo');
    payload.append('body',body);
    const response = await fetch(API_BASE + '/api/messages/' + t.id + '/image', {
      method:'POST', headers:{Authorization:getAuthHeaders().Authorization},
      body:payload, signal:AbortSignal.timeout(45000)
    });
    if (!response.ok) throw new Error(String(response.status));
    const result = await response.json();
    if (!result.id) throw new Error('Missing confirmation');
    return result;
  }

  const images = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting || !entry.target.isConnected) continue;
      images.unobserve(entry.target);
      entry.target.loadPhoto();
    }
  }, {root:scroll,rootMargin:'250px'});

  function photoButton(message) {
    const t = thread;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chat-image';
    const img = document.createElement('img');
    img.alt = 'Ảnh trong tin nhắn';
    button.append(img);
    button.loadPhoto = async () => {
      button.disabled = true;
      try {
        const response = await fetch(API_BASE + '/api/messages/' + t.id + '/image/' + message.id,
          {headers:getAuthHeaders(),signal:AbortSignal.timeout(25000)});
        if (!response.ok) throw new Error();
        const blob = await response.blob();
        if (t !== thread) return;
        img.src = URL.createObjectURL(blob);
        imageURLs.add(img.src);
        button.replaceChildren(img);
      } catch {
        button.textContent = 'Tải lại ảnh';
      } finally { button.disabled = false; }
    };
    button.onclick = () => {
      if (!img.src) return button.loadPhoto();
      fullImage.src = img.src;
      fullImage.hidden = false;
      media.showModal();
    };
    images.observe(button);
    return button;
  }
  let syncTimer, haveSnapshot = false;
  let me, socket, retry, contacts = [], thread, generation = 0, listRequest = 0;
  const connection = el('mailConnection');
  const pageTitle = document.title;
  const sound = el('mailSound'), notify = el('mailNotify');
  let audio, lastTone = -Infinity, lastNotice;
  function preference(key, fallback) {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  }
  let audible = preference('chat.sound','on') === 'on';
  let notices = preference('chat.notify','off') === 'on';
  notify.hidden = !('Notification' in window) || !window.isSecureContext;
  function updateControls() {
    for (const [button, enabled, label, icon] of [
      [sound,audible,'âm báo',audible ? 'volume-2' : 'volume-x'],
      [notify,notices,'thông báo khi chuyển tab',notices ? 'bell' : 'bell-off']
    ]) {
      button.title = (enabled ? 'Tắt ' : 'Bật ') + label;
      button.setAttribute('aria-pressed',String(enabled));
      button.firstElementChild.setAttribute('data-lucide',icon);
    }
    renderNewIcons();
  }
  function unlockAudio() {
    if (!me || !audible || !window.AudioContext || audio?.state === 'running') return;
    try {
      audio ??= new AudioContext();
      audio.resume().catch(() => {});
    } catch { /* Audio may be unavailable on this device. */ }
  }
  document.addEventListener('pointerdown', unlockAudio);
  document.addEventListener('keydown', unlockAudio);
  function playTone(incoming) {
    if (!audible || audio?.state !== 'running' || performance.now() - lastTone < 450) return;
    lastTone = performance.now();
    const start = audio.currentTime;
    const osc = audio.createOscillator(), gain = audio.createGain();
    const duration = incoming ? .32 : .14;
    osc.frequency.setValueAtTime(incoming ? 740 : 380,start);
    osc.frequency.exponentialRampToValueAtTime(incoming ? 988 : 510,start+.065);
    gain.gain.setValueAtTime(.001,start);
    gain.gain.linearRampToValueAtTime(.055,start+.012);
    gain.gain.exponentialRampToValueAtTime(.0001,start+duration);
    osc.connect(gain).connect(audio.destination);
    osc.start(start);
    osc.stop(start+duration);
  }
  sound.onclick = () => {
    audible = !audible;
    try { localStorage.setItem('chat.sound',audible ? 'on' : 'off'); } catch {}
    unlockAudio();
    updateControls();
  };
  notify.onclick = async () => {
    try {
      notices = !notices && await Notification.requestPermission() === 'granted';
      if (!notices && Notification.permission !== 'granted') status.textContent = 'Trình duyệt chưa cấp quyền thông báo.';
      localStorage.setItem('chat.notify',notices ? 'on' : 'off');
    } catch { notices = false; }
    updateControls();
  };
  function incomingNotice() {
    playTone(true);
    if (!document.hidden || !notices || notify.hidden || Notification.permission !== 'granted') return;
    try {
      lastNotice = new Notification('Lớp học Cô Trinh', {
        body:'Bạn có tin nhắn mới.', tag:'classroom-inbox', silent:true
      });
      lastNotice.onclick = () => { window.focus(); if (!dialog.open) el('openInbox')?.click(); };
    } catch { /* Some mobile browsers only support service worker notifications. */ }
  }
  const normalize = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replaceAll('đ','d');
  const dateFormat = new Intl.DateTimeFormat('vi-VN', {day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});

  async function request(path, data) {
    const response = await fetch(API_BASE + '/api/messages' + path, {
      method: data ? 'POST' : 'GET', headers:getAuthHeaders(),
      body:data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error(String(response.status));
    return response.status === 204 ? null : response.json();
  }

  function badge() {
    const count = contacts.reduce((sum,c) => sum + Number(c.unread),0);
    document.title = count ? '(' + count + ') ' + pageTitle : pageTitle;
    if (!count) lastNotice?.close();
    const button = el('openInbox');
    button.querySelector('span').hidden = !count;
    button.querySelector('span').textContent = count > 99 ? '99+' : count;
    button.setAttribute('aria-label', count ? 'Tin nhắn, ' + count + ' chưa đọc' : 'Tin nhắn');
  }

  function avatar(person) {
    const icon = document.createElement('span');
    icon.className = 'mail-avatar';
    icon.setAttribute('aria-hidden','true');
    icon.dataset.tint = person.id % 4;
    icon.textContent = person.full_name.trim().split(/\s+/).slice(-2).map(word => word[0]).join('').toUpperCase();
    return icon;
  }

  function renderPeople() {
    const query = normalize(search.value.trim());
    const selected = document.activeElement?.dataset.person;
    people.replaceChildren();
    for (const person of contacts) {
      if (!normalize(person.full_name + ' ' + person.username).includes(query)) continue;
      const button = document.createElement('button');
      button.dataset.person = person.id;
      button.setAttribute('aria-pressed',String(thread?.id === person.id));
      const name = document.createElement('span');
      name.textContent = person.full_name;
      const account = document.createElement('small');
      account.textContent = '@' + person.username;
      name.append(account);
      button.append(avatar(person),name);
      if (Number(person.unread)) {
        const count = document.createElement('b');
        count.textContent = person.unread;
        button.append(count);
      }
      button.onclick = () => openThread(person);
      people.append(button);
      if (selected === String(person.id)) button.focus({preventScroll:true});
    }
    if (!people.childElementCount) people.textContent = query ? 'Không tìm thấy người phù hợp.' : 'Chưa có người cùng lớp để nhắn tin.';
  }

  function clearThread() {
    showEmoji(false);
    media.close();
    stopCamera();
    images.disconnect();
    imageURLs.forEach(url => URL.revokeObjectURL(url));
    imageURLs.clear();
    setAttachment(null);
    if (thread) drafts.set(thread.id,input.value);
    thread = null;
    input.value = '';
    log.replaceChildren();
    older.hidden = form.hidden = true;
    dialog.classList.remove('chatting');
    el('mailName').replaceChildren();
    el('mailLatest').hidden = true;
    status.textContent = '';
  }

  function openThread(person) {
    if (thread?.id === person.id) return;
    clearThread();
    thread = { id:person.id, first:0, last:0, read:0 };
    dialog.classList.add('chatting');
    const name = document.createElement('strong');
    name.textContent = person.full_name;
    const handle = document.createElement('small');
    handle.textContent = '@' + person.username;
    name.append(handle);
    el('mailName').replaceChildren(avatar(person),name);
    input.value = drafts.get(person.id) || '';
    form.hidden = false;
    sendButton.disabled = false;
    renderPeople();
    load(thread);
    if (matchMedia('(pointer:fine)').matches) input.focus({preventScroll:true});
  }

  async function readVisible(t) {
    if (!t || thread !== t || !dialog.open || document.hidden || t.read >= t.last || t.marking) return;
    if (scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 32) return;
    const through = t.last;
    t.marking = true;
    try {
      await request('/' + t.id + '/read', {through});
      if (t !== thread) return;
      t.read = through;
      const person = contacts.find(c => c.id === t.id);
      if (person && person.latest <= through && Number(person.unread)) {
        person.unread = 0;
        badge();
        renderPeople();
      }
    } catch { retryRefresh(); }
    finally { t.marking = false; }
  }

  function bubble(message) {
    const item = document.createElement('div');
    item.className = message.sender_id === me ? 'mine' : 'theirs';
    const body = document.createElement('button');
    body.type = 'button';
    if (message.has_image) item.append(photoButton(message));
    body.textContent = message.body;
    if (!message.body) {
      body.className = 'photo-time';
      body.setAttribute('aria-label','Xem giờ gửi ảnh');
      body.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></svg>';
    } else if (/^(?:\p{Extended_Pictographic}[\uFE0F\u200D\p{Emoji_Modifier}]*\s*){1,3}$/u.test(message.body)) {
      body.className = 'emoji-only';
    }
    const time = document.createElement('small');
    time.id = 'mailTime-' + message.id;
    time.hidden = true;
    time.textContent = dateFormat.format(Number(message.sent_at));
    body.setAttribute('aria-controls', time.id);
    body.setAttribute('aria-expanded', 'false');
    body.onclick = () => {
      const show = time.hidden;
      const previous = log.querySelector('button[aria-expanded="true"]');
      if (previous) {
        previous.setAttribute('aria-expanded', 'false');
        previous.nextElementSibling.hidden = true;
      }
      if (show) {
        time.hidden = false;
        body.setAttribute('aria-expanded', 'true');
        time.scrollIntoView({block:'nearest', behavior:'instant'});
      }
    };
    item.append(body,time);
    return item;
  }

  async function load(t, previous = false) {
    if (t.loading) { t.refresh = true; return; }
    t.loading = true;
    older.disabled = true;
    try {
      const query = previous ? '?before=' + t.first : t.last ? '?after=' + t.last : '';
      const {items,more} = await request('/' + t.id + query);
      if (thread !== t) return;
      const initial = !t.last;
      const height = scroll.scrollHeight;
      const atEnd = height - scroll.scrollTop - scroll.clientHeight < 48;
      if (previous || initial) older.hidden = !more;
      if (items.length) {
        if (previous || initial) t.first = items[0].id;
        if (previous) {
          scroll.style.overflowAnchor = 'none';
          log.prepend(...items.map(bubble));
          scroll.scrollTop += scroll.scrollHeight - height;
        } else {
          t.last = items.at(-1).id;
          log.append(...items.map(bubble));
          if (initial || atEnd || items.at(-1).sender_id === me) scroll.scrollTop = scroll.scrollHeight;
          if (more && !initial) t.refresh = true;
        }
      }
      t.loaded = true;
      updateJump();
      if (!t.sendFailed) status.textContent = t.last ? '' : 'Hãy gửi lời chào đầu tiên.';
      readVisible(t);
    } catch (error) {
      if (thread !== t) return;
      if (error.message === '403') clearThread();
      else retryRefresh();
      status.textContent = 'Không tải được cuộc trò chuyện. Hãy kiểm tra kết nối hoặc đăng nhập lại.';
    } finally {
      t.loading = false;
      if (thread === t) {
        older.disabled = false;
        if (t.refresh) { t.refresh = false; load(t); }
      }
    }
  }

  function retryRefresh() {
    clearTimeout(retry);
    if (socket?.connected && me) retry = setTimeout(refresh, 5000);
  }

  async function refresh() {
    clearTimeout(syncTimer);
    if (!me) return;
    clearTimeout(retry);
    const run = ++listRequest;
    try {
      const data = await request('');
      if (run !== listRequest) return;
      const changed = JSON.stringify(contacts) !== JSON.stringify(data.people);
      // A peer can be connected to a different function instance.
      if (haveSnapshot && data.people.some(person =>
        Number(person.unread) > Number(contacts.find(c => c.id === person.id)?.unread || 0))) incomingNotice();
      haveSnapshot = true;
      contacts = data.people;
      badge();
      if (!dialog.open) return;
      if (status.dataset.offline) {
        delete status.dataset.offline;
        status.textContent = '';
      }
      const active = contacts.find(c => c.id === thread?.id);
      if (thread && !active) clearThread();
      if (changed || !people.childNodes.length) renderPeople();
      if (thread) {
        if (active.latest > thread.last || !thread.loaded) load(thread);
        else readVisible(thread);
      }
    } catch (error) {
      if (run !== listRequest) return;
      if (['401','403'].includes(error.message)) {
        clearThread();
        status.textContent = 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
        return;
      }
      status.dataset.offline = '1';
      status.textContent = 'Chưa kết nối được hộp thư. Đang thử lại…';
      retryRefresh();
    } finally {
      if (me && run === listRequest) {
        const delay = document.hidden ? 60000 : dialog.open ? (socket?.connected ? 15000 : 4000) : 45000;
        syncTimer = setTimeout(refresh, delay);
      }
    }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    const t = thread, body = input.value.trim();
    if (!t || t.sending) return;
    const file = attachment;
    if (!body && !file) {
      status.textContent = 'Vui lòng nhập nội dung tin nhắn.';
      input.focus();
      return;
    }
    const session = generation;
    const original = input.value;
    t.sending = true;
    sendButton.disabled = true;
    if (file) status.textContent = 'Đang gửi ảnh…';
    try {
      const result = file ? await sendImage(t,body,file)
        : !socket?.connected ? await request('/' + t.id, {body})
        : await socket.timeout(12000).emitWithAck('message:send', {peer:t.id, body});
      if (result.error) throw new Error(String(result.error));
      if (generation !== session) return;
      refresh();
      playTone(false);
      if (drafts.get(t.id) === original) drafts.delete(t.id);
      if (thread?.id !== t.id) return;
      if (attachment === file) setAttachment(null);
      if (input.value === original) input.value = '';
      thread.sendFailed = false;
      status.textContent = '';
    } catch (error) {
      if (t === thread) {
        t.sendFailed = true;
        status.textContent = ['413','415'].includes(error.message)
          ? 'Không đọc được ảnh. Vui lòng chọn JPG, PNG hoặc WebP tối đa 10 MB và 50 megapixel.'
          : error.message === '403'
          ? 'Không còn quyền gửi tin cho tài khoản này.'
          : 'Chưa xác nhận được tin gửi. Kiểm tra lịch sử trước khi gửi lại.';
      }
    } finally {
      t.sending = false;
      if (t === thread) sendButton.disabled = false;
    }
  };

  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && matchMedia('(pointer:fine)').matches) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
  function updateJump() {
    el('mailLatest').hidden = !thread || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 70;
  }
  el('mailLatest').onclick = () => { scroll.scrollTop = scroll.scrollHeight; };
  scroll.onscroll = () => { updateJump(); readVisible(thread); };
  let previousHeight = scroll.clientHeight;
  new ResizeObserver(() => {
    const wasAtEnd = scroll.scrollHeight - scroll.scrollTop - previousHeight < 32;
    previousHeight = scroll.clientHeight;
    if (thread && wasAtEnd) scroll.scrollTop = scroll.scrollHeight;
    updateJump();
  }).observe(scroll);
  search.oninput = renderPeople;
  older.onclick = () => thread && load(thread,true);
  el('mailClose').onclick = () => dialog.close();
  el('mailBack').onclick = () => { clearThread(); renderPeople(); search.focus(); };
  dialog.onclose = clearThread;
  document.addEventListener('visibilitychange', refresh);

  function stop() {
    generation++;
    listRequest++;
    clearTimeout(retry);
    clearTimeout(syncTimer);
    haveSnapshot = false;
    socket?.removeAllListeners();
    socket?.disconnect();
    socket = null;
    document.title = pageTitle;
    lastNotice?.close();
    audio?.close().catch(() => {});
    audio = null;
    me = null;
    dialog.close();
    clearThread();
    contacts = [];
    search.value = '';
    people.replaceChildren();
    drafts.clear();
  }

  return {stop, start(id) {
    stop();
    me = id;
    updateControls();
    el('openInbox').onclick = () => {
      dialog.showModal();
      if (contacts.length) renderPeople();
      else {
        status.dataset.offline = '1';
        status.textContent = 'Đang tải hộp thư…';
      }
      refresh();
    };
    refresh();
    if (!window.io) {
      connection.textContent = '';
      return;
    }
    connection.textContent = 'Đang kết nối…';
    socket = window.io(API_BASE || location.origin, {
      auth:{token}, transports:['websocket'], forceNew:true
    });
    socket.on('connect', () => {
      connection.textContent = '';
      if (!thread?.sendFailed) status.textContent = '';
      refresh();
    });
    socket.on('inbox:changed', refresh);
    socket.on('disconnect', reason => {
      connection.textContent = reason === 'io server disconnect' ? 'Đăng nhập lại' : 'Đang kết nối lại…';
    });
    socket.on('connect_error', () => {
      connection.textContent = socket.active ? '' : 'Đăng nhập lại';
    });
  }};
})();
