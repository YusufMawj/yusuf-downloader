/* Yusuf Downloader frontend */
(() => {
  const $ = (id) => document.getElementById(id);
  let lang = localStorage.getItem('yd-lang') || 'ar';
  let theme = localStorage.getItem('yd-theme') || 'dark';

  const T = {
    ar: {
      analyzing: 'جارٍ التحليل…', analyzeFail: 'تعذّر تحليل هذا الرابط.',
      invalid: 'الرابط غير صالح.', unreachable: 'لا يمكن الوصول إلى هذا الرابط الآن.',
      notMedia: 'الرابط يعمل لكنه لا يشير إلى ملف فيديو أو صوت مباشر.',
      metaUnavailable: 'معلومات الوسائط غير متاحة حاليًا.',
      ytPolicy: 'لا يتيح YouTube التنزيل المباشر. يمكنك معاينة الفيديو هنا، وتنزيل فيديوهاتك أنت من YouTube Studio، أو استخدام YouTube Premium للمشاهدة دون اتصال.',
      ttPolicy: 'يعتمد تنزيل فيديوهات TikTok على إذن صاحب المحتوى، ولا يتجاوز التطبيق هذا القيد. التحميل المباشر غير متاح هنا.',
      otherPolicy: 'هذه المنصة غير مدعومة للتحميل المباشر حاليًا. جرّب رابط ملف مباشر (MP4/MP3) أو حوّل ملفًا تملكه من الأسفل.',
      startDl: 'بدء التحميل…', downloading: 'جارٍ التحميل…', dlDone: 'اكتمل التحميل. جارٍ تنزيل الملف…',
      dlFail: 'فشل التحميل.', retry: 'إعادة المحاولة', tooLarge: 'الملف أكبر من الحد المسموح.',
      converting: 'جارٍ التحويل…', cvDone: 'تم التحويل بنجاح.', cvFail: 'فشل التحويل. جرّب ملفًا آخر أو جودة مختلفة.',
      noAudio: 'هذا الملف لا يحتوي على مسار صوتي.', badFormat: 'صيغة غير مدعومة.',
      pickFile: 'اختر ملفًا أولًا.', rateLimited: 'طلبات كثيرة — انتظر قليلًا ثم أعد المحاولة.',
      pasteFail: 'تعذّر الوصول إلى الحافظة. الصق الرابط يدويًا.',
      vidQualNote: 'جودة الفيديو المتاحة: الجودة الأصلية فقط (كما يوفرها المصدر).',
    },
    en: {
      analyzing: 'Analyzing…', analyzeFail: 'Could not analyze this link.',
      invalid: 'That link is not valid.', unreachable: 'This link cannot be reached right now.',
      notMedia: 'The link works but does not point to a direct video or audio file.',
      metaUnavailable: 'Media information is currently unavailable.',
      ytPolicy: 'YouTube does not allow direct downloading. Preview the video here, download your own videos from YouTube Studio, or use YouTube Premium for offline viewing.',
      ttPolicy: 'TikTok downloads depend on the creator\'s permission, and this app does not bypass that. Direct download is not available here.',
      otherPolicy: 'This platform is not integrated for direct download yet. Try a direct file link (MP4/MP3), or convert a file you own below.',
      startDl: 'Starting download…', downloading: 'Downloading…', dlDone: 'Done. Saving the file…',
      dlFail: 'Download failed.', retry: 'Retry', tooLarge: 'The file is larger than the allowed limit.',
      converting: 'Converting…', cvDone: 'Conversion complete.', cvFail: 'Conversion failed. Try another file or quality.',
      noAudio: 'This file has no audio track.', badFormat: 'Unsupported format.',
      pickFile: 'Pick a file first.', rateLimited: 'Too many requests — wait a moment and retry.',
      pasteFail: 'Clipboard unavailable. Paste the link manually.',
      vidQualNote: 'Available video quality: original only (as provided by the source).',
    }
  };
  const t = (k) => (T[lang] && T[lang][k]) || T.en[k] || k;

  function applyLang() {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    document.title = lang === 'ar'
      ? 'Yusuf Downloader — محمّل الفيديو ومحوّل MP3'
      : 'Yusuf Downloader — Video Downloader & MP3 Converter';
    document.querySelectorAll('[data-ar]').forEach(el => {
      const v = el.dataset[lang];
      if (v != null) el.textContent = v;
    });
    document.querySelectorAll('[data-ar-ph]').forEach(el => {
      el.placeholder = lang === 'ar' ? el.dataset.arPh : el.dataset.enPh;
    });
    $('langToggle').textContent = lang === 'ar' ? 'EN' : 'ع';
    localStorage.setItem('yd-lang', lang);
  }
  function applyTheme() {
    document.documentElement.dataset.theme = theme;
    $('themeToggle').textContent = theme === 'dark' ? '☾' : '☀';
    document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#0b1220' : '#0ea5e9';
    localStorage.setItem('yd-theme', theme);
  }
  $('langToggle').onclick = () => { lang = lang === 'ar' ? 'en' : 'ar'; applyLang(); };
  $('themeToggle').onclick = () => { theme = theme === 'dark' ? 'light' : 'dark'; applyTheme(); };
  applyLang(); applyTheme();

  // ---------- helpers ----------
  function fmtSize(n) {
    if (n == null || !isFinite(n)) return null;
    const u = ['B', 'KB', 'MB', 'GB']; let i = 0; let v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return v.toFixed(v >= 10 || i === 0 ? 0 : 1) + ' ' + u[i];
  }
  function setStatus(el, msg, cls) { el.textContent = msg || ''; el.className = 'status' + (cls ? ' ' + cls : ''); }
  async function api(path, body) {
    const r = await fetch(path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, ...j };
  }
  function pollJob(id, onUpdate) {
    return new Promise((resolve) => {
      const iv = setInterval(async () => {
        try {
          const r = await fetch('/api/jobs/' + id);
          if (!r.ok) { clearInterval(iv); return resolve(null); }
          const j = await r.json();
          onUpdate && onUpdate(j);
          if (j.status === 'done' || j.status === 'failed') { clearInterval(iv); resolve(j); }
        } catch { /* keep polling */ }
      }, 800);
    });
  }

  // ---------- analyze ----------
  let lastUrl = null;
  $('pasteBtn').onclick = async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) $('urlInput').value = txt.trim();
    } catch { setStatus($('analyzeStatus'), t('pasteFail'), 'err'); }
  };

  $('analyzeBtn').onclick = async () => {
    const url = $('urlInput').value.trim();
    if (!url) { setStatus($('analyzeStatus'), t('invalid'), 'err'); return; }
    lastUrl = url;
    $('preview').classList.add('hidden');
    setStatus($('analyzeStatus'), t('analyzing'));
    const r = await api('/api/media/analyze', { url });
    if (!r.ok) {
      const map = { invalid_url: 'invalid', forbidden_host: 'invalid', dns_failed: 'unreachable', remote_error: 'unreachable', rate_limited: 'rateLimited' };
      setStatus($('analyzeStatus'), t(map[r.error] || 'analyzeFail'), 'err');
      return;
    }
    showPreview(r, url);
  };

  function showPreview(r, url) {
    setStatus($('analyzeStatus'), '');
    $('preview').classList.remove('hidden');
    $('pvThumb').classList.add('hidden'); $('pvEmbed').classList.add('hidden');
    ['pvAuthorRow', 'pvSizeRow', 'pvTypeRow'].forEach(i => $(i).classList.add('hidden'));
    ['dlVideoBtn', 'ytStudioLink'].forEach(i => $(i).classList.add('hidden'));
    $('dlProgress').classList.add('hidden'); setStatus($('dlStatus'), '');

    const title = r.title || t('metaUnavailable');
    $('pvTitle').textContent = title;
    $('pvSource').textContent = r.provider === 'direct' ? (lang === 'ar' ? 'رابط مباشر' : 'Direct link') : r.provider;
    let note = '';

    if (r.provider === 'youtube') {
      if (r.author) { $('pvAuthorRow').classList.remove('hidden'); $('pvAuthor').textContent = r.author; }
      if (r.embedUrl) { $('pvEmbed').src = r.embedUrl; $('pvEmbed').classList.remove('hidden'); }
      else if (r.thumbnail) { $('pvThumb').src = r.thumbnail; $('pvThumb').classList.remove('hidden'); }
      note = t('ytPolicy');
      $('ytStudioLink').classList.remove('hidden');
    } else if (r.provider === 'tiktok') {
      if (r.author) { $('pvAuthorRow').classList.remove('hidden'); $('pvAuthor').textContent = r.author; }
      if (r.thumbnail) { $('pvThumb').src = r.thumbnail; $('pvThumb').classList.remove('hidden'); }
      note = t('ttPolicy');
    } else if (r.provider === 'direct') {
      if (!r.direct) { note = t('notMedia'); }
      else {
        if (r.size) { $('pvSizeRow').classList.remove('hidden'); $('pvSize').textContent = fmtSize(r.size); }
        $('pvTypeRow').classList.remove('hidden');
        $('pvType').textContent = (r.kind === 'video' ? (lang === 'ar' ? 'فيديو' : 'Video') : (lang === 'ar' ? 'صوت' : 'Audio')) + (r.ext ? ' · ' + r.ext.slice(1).toUpperCase() : '');
        note = t('vidQualNote');
        $('dlVideoBtn').classList.remove('hidden');
      }
    } else {
      note = t('otherPolicy');
    }
    $('pvNote').textContent = note;
  }

  // ---------- direct download ----------
  $('dlVideoBtn').onclick = async () => {
    if (!lastUrl) return;
    $('dlVideoBtn').disabled = true;
    setStatus($('dlStatus'), t('startDl'));
    const r = await api('/api/media/download', { url: lastUrl });
    if (!r.ok && !r.id) {
      $('dlVideoBtn').disabled = false;
      setStatus($('dlStatus'), t(r.error === 'rate_limited' ? 'rateLimited' : 'dlFail'), 'err');
      return;
    }
    $('dlProgress').classList.remove('hidden');
    const bar = $('dlProgress').querySelector('.bar'), pct = $('dlProgress').querySelector('.pct');
    setStatus($('dlStatus'), t('downloading'));
    const j = await pollJob(r.id, (j) => { bar.style.width = (j.progress || 0) + '%'; pct.textContent = (j.progress || 0) + '%'; });
    $('dlVideoBtn').disabled = false;
    if (j && j.status === 'done' && j.downloadUrl) {
      bar.style.width = '100%'; pct.textContent = '100%';
      setStatus($('dlStatus'), t('dlDone'), 'ok');
      const a = document.createElement('a'); a.href = j.downloadUrl; a.download = j.fileName || ''; document.body.appendChild(a); a.click(); a.remove();
    } else {
      setStatus($('dlStatus'), t(j && j.error === 'too_large' ? 'tooLarge' : 'dlFail'), 'err');
    }
  };

  // ---------- converter ----------
  let pickedFile = null;
  const dz = $('dropzone');
  function pickFile(f) {
    if (!f) return;
    pickedFile = f;
    $('fileName').textContent = f.name + ' · ' + (fmtSize(f.size) || '');
    $('convertBtn').disabled = false;
    $('cvResult').classList.add('hidden'); setStatus($('cvStatus'), '');
    $('resetBtn').classList.remove('hidden');
  }
  $('browseBtn').onclick = (e) => { e.stopPropagation(); $('fileInput').click(); };
  dz.onclick = () => $('fileInput').click();
  $('fileInput').onchange = () => pickFile($('fileInput').files[0]);
  ['dragover', 'dragenter'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', e => { const f = e.dataTransfer.files && e.dataTransfer.files[0]; pickFile(f); });

  $('resetBtn').onclick = () => {
    pickedFile = null; $('fileInput').value = ''; $('fileName').textContent = '';
    $('convertBtn').disabled = true; $('resetBtn').classList.add('hidden');
    $('cvResult').classList.add('hidden'); $('cvProgress').classList.add('hidden'); setStatus($('cvStatus'), '');
  };

  $('convertBtn').onclick = async () => {
    if (!pickedFile) { setStatus($('cvStatus'), t('pickFile'), 'err'); return; }
    const br = document.querySelector('input[name="br"]:checked').value;
    const fd = new FormData();
    fd.append('file', pickedFile); fd.append('bitrate', br);
    $('convertBtn').disabled = true;
    setStatus($('cvStatus'), t('converting'));
    $('cvProgress').classList.remove('hidden'); $('cvResult').classList.add('hidden');
    const bar = $('cvProgress').querySelector('.bar'), pct = $('cvProgress').querySelector('.pct');
    let jobId = null;
    try {
      const r = await fetch('/api/media/convert', { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        const map = { too_large: 'tooLarge', unsupported_format: 'badFormat', rate_limited: 'rateLimited' };
        setStatus($('cvStatus'), t(map[j.error] || 'cvFail'), 'err');
        $('convertBtn').disabled = false; return;
      }
      jobId = j.id;
    } catch { setStatus($('cvStatus'), t('cvFail'), 'err'); $('convertBtn').disabled = false; return; }
    const j = await pollJob(jobId, (j) => { bar.style.width = (j.progress || 0) + '%'; pct.textContent = (j.progress || 0) + '%'; });
    $('convertBtn').disabled = false;
    if (j && j.status === 'done' && j.downloadUrl) {
      bar.style.width = '100%'; pct.textContent = '100%';
      setStatus($('cvStatus'), t('cvDone'), 'ok');
      const a = $('cvResult');
      a.href = j.downloadUrl; a.setAttribute('download', j.fileName || 'audio.mp3');
      a.textContent = '⬇ ' + (j.fileName || 'MP3') + (j.size ? ' (' + fmtSize(j.size) + ')' : '');
      a.classList.remove('hidden');
    } else {
      setStatus($('cvStatus'), t(j && j.error === 'no_audio_stream' ? 'noAudio' : 'cvFail'), 'err');
    }
  };

  // ---------- PWA ----------
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => { });
  }
})();
