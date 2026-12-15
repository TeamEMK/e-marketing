/* Christmas decoration: gentle snowfall and a string of lights along the top; Santa in his sleigh, pulled by his
   reindeer with Rudolph in front, flying all over the page, dropping gifts as he goes and calling out "Merry
   Christmas, mere pyare bachcho!" and "Ho ho ho!" from a speech bubble (Hinglish on purpose: the user asked
   for this greeting in Hinglish, a festive exception to the English-only UI rule). Along the foot of the page,
   on a floor of snow: a snowman, and a little night-to-morning story (story() below): Santa sneaks down the
   chimney of a snowy cottage, tiptoes round the room, leaves a present under the tree and slips back up the
   chimney; in the morning the children wake, find it and jump for joy; then the wish. All the figures are
   cartoon paintings (public/img/themes/christmas-<name>-<w>.webp); movement is css (css/themes/christmas.css).
   The user's song loops while the festival sound is on. */
ThemeDecor.register('christmas', function (d) {
  d.svg('', 'td-lights');
  d.svg('', 'td-lights td-lights-b');

  // ART: [small width, its height, large width]
  var ART = { sleigh: [400, 143, 800], house: [220, 148, 440], 'santa-sneak': [80, 89, 160], fireplace: [120, 112, 240], tree: [100, 143, 200],
              gifts: [90, 66, 180], 'kids-wake': [140, 130, 280], 'kids-jump': [140, 128, 280], snowman: [130, 166, 260] };
  function art(name, px, cls) {
    var a = ART[name], base = '/img/themes/christmas-' + name;
    return '<img' + (cls ? ' class="' + cls + '"' : '') + ' src="' + base + '-' + a[0] + '.webp" srcset="' + base + '-' + a[0] + '.webp ' + a[0] + 'w, ' + base + '-' + a[2] + '.webp ' + a[2] + 'w"' +
           ' sizes="' + px + 'px" width="' + a[0] + '" height="' + a[1] + '" alt="" draggable="false">';
  }

  // the floor of snow, and room at the end of the page so its last rows scroll clear of it (as Diwali does)
  var band = document.createElement('div');
  band.className = 'td-item xm-band';
  d.layer.insertBefore(band, d.layer.firstChild);
  document.documentElement.classList.add('xm-band-on');
  d.svg(art('snowman', 118), 'xm-snowman td-drag');

  // The stage: the cottage with Santa on its roof (he stands on the chimney and sinks into it: his box is cut
  // off at the chimney's mouth), and beside it the room inside: fireplace, tree, the present, Santa tiptoeing
  // and the children. Everything is shown or hidden by classes on the stage (see story()).
  var stage = document.createElement('div');
  stage.className = 'td-item xm-stage';
  stage.innerHTML =
    '<div class="xm-house">' + art('house', 210) + '</div>' +
    '<div class="xm-chim"><div class="xm-roofsanta">' + art('santa-sneak', 60) + '</div></div>' +
    '<div class="xm-room">' +
      '<div class="xm-p xm-fire">' + art('fireplace', 110) + '</div>' +
      '<div class="xm-p xm-tree">' + art('tree', 80) + '</div>' +
      '<div class="xm-p xm-gift">' + art('gifts', 70) + '</div>' +
      '<div class="xm-p xm-rsanta">' + art('santa-sneak', 60) + '</div>' +
      '<div class="xm-p xm-kids">' + art('kids-wake', 130, 'xm-wake') + art('kids-jump', 130, 'xm-jump') + '</div>' +
    '</div>' +
    '<div class="xm-say xm-say-r"></div><div class="xm-say xm-say-k"></div>';
  d.layer.appendChild(stage);
  var roomEl = stage.querySelector('.xm-room'), giftEl = stage.querySelector('.xm-gift'), kidsEl = stage.querySelector('.xm-kids');
  var chimEl = stage.querySelector('.xm-chim');
  var sayR = stage.querySelector('.xm-say-r'), sayK = stage.querySelector('.xm-say-k');

  // The wish from the E-Marketing family, after the children's joy.
  var wish = document.createElement('div');
  wish.className = 'td-item xm-wish';
  wish.innerHTML = '<b>From the E-Marketing family</b><span>Merry Christmas! 🎄</span>';
  d.layer.appendChild(wish);

  // The sleigh, painted facing right (the reindeer in front); turned round when he flies left. On the painting
  // Santa's head is about 21% along and the sack of gifts about 5% along, a third of the way down.
  var sleighEl = d.svg(art('sleigh', 360), 'td-sleigh');
  var sleighImg = sleighEl.querySelector('img');
  var HEAD_X = 0.21, SACK_X = 0.05, SACK_Y = 0.3;

  // What Santa calls out, in a bubble that rides along by his head.
  var say = document.createElement('div');
  say.className = 'td-item sl-say';
  d.layer.appendChild(say);
  var LINES = ['Merry Christmas, mere pyare bachcho!', 'Ho ho ho!'];

  // Where he is: a slow wander over the page above the floor (two sine waves at unrelated speeds, so the path
  // does not repeat soon). He faces the way he is going and tilts a little with the climb.
  var T = 0, facing = 1, pos = { x: 0, y: 0 }, vel = { x: 0, y: 0 };
  function route(t, w, h) {
    return { x: Math.max(0, w - sleighEl.offsetWidth - 20) * (0.5 + 0.5 * Math.sin(t * 0.17)) + 10,
             y: Math.max(40, (h - 250 - sleighEl.offsetHeight) * (0.5 + 0.5 * Math.sin(t * 0.29 + 1))) };
  }
  function place(w, h) {
    var p = route(T, w, h), q = route(T + 0.05, w, h);
    vel = { x: (q.x - p.x) / 0.05, y: (q.y - p.y) / 0.05 };
    pos = p;
    if (Math.abs(vel.x) > 4) facing = vel.x > 0 ? 1 : -1;
    var tilt = Math.max(-8, Math.min(8, (vel.y / Math.max(30, Math.abs(vel.x))) * 8 * facing));
    sleighEl.style.transform = 'translate(' + p.x.toFixed(1) + 'px,' + p.y.toFixed(1) + 'px) rotate(' + tilt.toFixed(1) + 'deg)';
    sleighImg.style.transform = facing > 0 ? '' : 'scaleX(-1)';
    // the bubble sits above Santa's head, kept on screen near the right edge or the top
    var headX = p.x + (facing > 0 ? HEAD_X : 1 - HEAD_X) * sleighEl.offsetWidth - 16;
    var bx = Math.max(8, Math.min(headX, w - say.offsetWidth - 12)), by = Math.max(6, p.y - 30);
    say.style.transform = 'translate(' + bx.toFixed(1) + 'px,' + by.toFixed(1) + 'px)';
  }
  place(window.innerWidth, window.innerHeight);

  var flakes = [], i;
  for (i = 0; i < 70; i++) flakes.push({ x: Math.random(), y: Math.random(), r: d.rand(1.2, 3.4), vy: d.rand(22, 55), ph: d.rand(0, 6.28) });
  var t = 0;

  // Gifts drop out of the sack, keep a little of the sleigh's speed, bounce once on the floor and fade.
  var gifts = [], giftIn = 1, sayIn = 1.5, sayLeft = 0, line = 0;
  var GIFT = [['#EF4444', '#FDE047'], ['#22C55E', '#FFFFFF'], ['#3B82F6', '#FDE047'], ['#A855F7', '#FFFFFF'], ['#F59E0B', '#DC2626']];
  function dropGift(h) {
    var r = sleighEl.getBoundingClientRect(), c = d.pick(GIFT);
    var sx = r.left + (facing > 0 ? SACK_X : 1 - SACK_X) * r.width, sy = r.top + SACK_Y * r.height;
    gifts.push({ x: sx, y: sy, vx: vel.x * 0.4 + d.rand(-40, 40), vy: d.rand(-120, -40), a: 0, va: d.rand(-6, 6),
                 s: d.rand(18, 26), c: c[0], rb: c[1], floor: h - d.rand(8, 40), bounced: false, life: 1 });
  }
  function drawGift(ctx, g) {
    var s = g.s;
    ctx.save(); ctx.translate(g.x, g.y); ctx.rotate(g.a); ctx.globalAlpha = g.life;
    ctx.fillStyle = g.c; ctx.fillRect(-s / 2, -s / 2, s, s);
    ctx.fillStyle = g.rb; ctx.fillRect(-s * 0.1, -s / 2, s * 0.2, s); ctx.fillRect(-s / 2, -s * 0.1, s, s * 0.2);
    ctx.beginPath(); ctx.ellipse(-s * 0.18, -s / 2 - 3, s * 0.18, s * 0.12, -0.5, 0, 6.2832); ctx.ellipse(s * 0.18, -s / 2 - 3, s * 0.18, s * 0.12, 0.5, 0, 6.2832); ctx.fill();
    ctx.restore();
  }

  // The night-to-morning story, on a loop (story clock S, seconds; STORY is its length):
  //   0     night; the sleigh flies about the page dropping gifts
  //   14    the sleigh fades (bell, whoosh); 15 Santa stands on the chimney: "Shhh… nobody wake up!"
  //   17.5  he sinks into the chimney; 19 he steps out of the fireplace; 20 he tiptoes to the tree
  //   22.5  the present appears (chime, sparkles); 24 he tiptoes back; 26 he is gone up the fireplace
  //   27.5  Santa pops out of the chimney and waves: "Merry Christmas, mere pyare bachcho!"; 31 he goes
  //   31.5  the sleigh flies again; 33 morning: the room is bright
  //   34    the children shuffle in, yawning; 38 they spot the present: "Wow! Santa came!", jump for joy
  //   42    "Thank you, Santa!"; 46 the wish; 54 the children leave; 60 night again
  // The flying sleigh is hidden from 14 to 31.5, so there are never two Santas at once.
  // Under reduced motion nothing moves: the bright room with the children, happy, and the present, shown still.
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var S = 0, STORY = 60, sparkles = [];
  var ALL = 'xm-roof xm-down xm-in xm-walk xm-back xm-moving xm-present xm-day xm-kids-in xm-happy';
  function mark(add, rem) {
    (rem || '').split(' ').forEach(function (c) { if (c) stage.classList.remove(c); });
    (add || '').split(' ').forEach(function (c) { if (c) stage.classList.add(c); });
  }
  function away(on) { sleighEl.classList.toggle('xm-away', on); say.classList.toggle('xm-away', on); }
  if (reduced) { mark('xm-day xm-kids-in xm-happy xm-present'); away(true); }
  function speak(el, text) { el.textContent = text || ''; el.classList.toggle('xm-saying', !!text); }
  // a burst of sparkles from a point fx, fy (fractions) of an element
  function sparkle(el, fx, fy, n) {
    var r = el.getBoundingClientRect();
    for (var k = 0; k < n; k++) {
      var a = d.rand(0, 6.2832), v = d.rand(30, 120);
      sparkles.push({ x: r.left + fx * r.width, y: r.top + fy * r.height, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 40, life: 1,
                      c: d.pick(['#FDE047', '#F87171', '#4ADE80', '#60A5FA', '#FFFFFF']) });
    }
  }
  function snd(k, v) { if (ThemeDecor.sound) ThemeDecor.sound(k, v); }
  function wishOn() { wish.classList.remove('xm-wish-on'); void wish.offsetWidth; wish.classList.add('xm-wish-on'); }
  var BEATS = [
    [0, function () { mark('', ALL); speak(sayR, ''); speak(sayK, ''); away(false); }],
    [14, function () { away(true); snd('bell', 0.3); }],
    [15, function () { mark('xm-roof'); sparkle(chimEl, 0.5, 0.2, 26); speak(sayR, 'Shhh… nobody wake up!'); }],
    [17.5, function () { mark('xm-down'); speak(sayR, ''); snd('whoosh', 0.3); }],
    [19, function () { mark('xm-in'); snd('pop', 0.35); }],
    [20, function () { mark('xm-walk xm-moving'); }],
    [22.5, function () { mark('xm-present', 'xm-moving'); sparkle(giftEl, 0.5, 0.4, 36); snd('chime', 0.4); }],
    [24, function () { mark('xm-back xm-moving', 'xm-walk'); }],
    [26, function () { mark('', 'xm-in xm-back xm-moving'); snd('whoosh', 0.25); }],
    [27.5, function () { mark('', 'xm-down'); speak(sayR, 'Merry Christmas, mere pyare bachcho!'); snd('bell', 0.35); }],
    [31, function () { mark('', 'xm-roof'); speak(sayR, ''); sparkle(chimEl, 0.5, 0.3, 30); }],
    [31.5, function () { away(false); }],
    [33, function () { mark('xm-day'); snd('chime', 0.3); }],
    [34, function () { mark('xm-kids-in'); speak(sayK, 'Yaaawn… 😴'); }],
    [38, function () { mark('xm-happy'); speak(sayK, 'Wow! Santa came!'); sparkle(kidsEl, 0.5, 0.35, 56); snd('giggle', 0.4); }],
    [42, function () { speak(sayK, 'Thank you, Santa!'); sparkle(kidsEl, 0.5, 0.35, 30); }],
    [46, function () { speak(sayK, ''); wishOn(); snd('chime', 0.4); }],
    [54, function () { mark('', 'xm-kids-in xm-happy'); }]
  ];
  function story(ctx, dt) {
    if (reduced) return;
    var was = S;
    S += dt;
    if (S >= STORY) { S = 0; was = -1; }
    BEATS.forEach(function (b) { if (was < b[0] && S >= b[0]) b[1](); });
    for (var k = sparkles.length - 1; k >= 0; k--) {
      var p = sparkles[k];
      p.life -= 1.1 * dt; if (p.life <= 0) { sparkles.splice(k, 1); continue; }
      p.vy += 90 * dt; p.x += p.vx * dt; p.y += p.vy * dt;
      ctx.globalAlpha = p.life; ctx.fillStyle = p.c;
      ctx.fillRect(p.x - 1.5, p.y - 1.5, 3, 3);
    }
    ctx.globalAlpha = 1;
  }
  S = -0.001;

  // The song the user chose (a 9-second clip), looping for as long as the festival sound is on (the 🔊 switch
  // by the dashboard) and the tab is in view. The same player as Diwali's (diwali.js): decoded once ahead in
  // an offline context and looped through Web Audio, so the clip repeats without a gap, with a quick fade in
  // and out. It is fetched as the theme starts when the sound is already on, otherwise quietly a few seconds
  // in (150 KB), so turning the sound on plays it at once. Browsers hold audio back until the page has been
  // clicked: the first click or key wakes it (tuneWake), frame() asks again each second, and a chip says so.
  // The clip is about half as loud as Diwali's, hence the higher gain (TUNE_GAIN), so both sound alike.
  var TUNE_URL = '/audio/themes/christmas-tune.mp3', TUNE_GAIN = 0.65;
  var tune = { ac: null, buf: null, src: null, gain: null, loading: false, failed: false, asked: 0, bytes: null };
  function tuneFetch() { if (!tune.bytes) tune.bytes = fetch(TUNE_URL).then(function (r) { return r.arrayBuffer(); }); return tune.bytes; }
  function tuneDecode() {
    if (tune.buf || tune.loading || tune.failed) return;
    var O = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    var dc = O ? new O(2, 1, 44100) : tune.ac;
    if (!dc) return;
    tune.loading = true;
    tuneFetch().then(function (a) { return dc.decodeAudioData(a); })
      .then(function (b) { tune.buf = b; tune.loading = false; }, function () { tune.loading = false; tune.failed = true; });
  }
  function tuneLoad() {
    var C = window.AudioContext || window.webkitAudioContext;
    if (!C) { tune.failed = true; return false; }
    if (!tune.ac) tune.ac = new C();
    tuneDecode();
    return true;
  }
  if (ThemeDecor.soundOn && ThemeDecor.soundOn()) tuneLoad();
  var tunePrefetch = setTimeout(tuneDecode, 3000);
  function tuneOn() {
    if (!tuneLoad()) return;
    if (tune.ac.state === 'suspended' && Date.now() - tune.asked > 1000) { tune.asked = Date.now(); tune.ac.resume(); }
    if (!tune.buf || tune.src) return;
    var g = tune.ac.createGain(), s = tune.ac.createBufferSource(), now = tune.ac.currentTime;
    s.buffer = tune.buf; s.loop = true;
    g.gain.setValueAtTime(0, now); g.gain.linearRampToValueAtTime(TUNE_GAIN, now + 0.4);
    s.connect(g); g.connect(tune.ac.destination); s.start(now);
    tune.src = s; tune.gain = g;
  }
  function tuneOff() {
    if (!tune.src) return;
    var now = tune.ac.currentTime, gg = tune.gain.gain;
    gg.cancelScheduledValues(now); gg.setValueAtTime(gg.value, now); gg.linearRampToValueAtTime(0, now + 0.6);
    tune.src.stop(now + 0.65); tune.src = null;
  }
  // frame() stops while the tab is hidden, so the song is stopped from here then (frame() starts it again)
  function tuneHidden() { if (document.hidden) tuneOff(); }
  document.addEventListener('visibilitychange', tuneHidden);
  function tuneWake() { if (tune.ac && tune.ac.state === 'suspended') tune.ac.resume(); }
  var tapChip = document.createElement('div');
  tapChip.className = 'td-item xm-tap';
  tapChip.textContent = '🔊 Tap anywhere to play the song';
  d.layer.appendChild(tapChip);
  document.addEventListener('pointerdown', tuneWake, true);
  document.addEventListener('keydown', tuneWake, true);

  return {
    scale: 0.75, // flakes are small and crisp, so this one keeps more resolution
    stop: function () {
      document.documentElement.classList.remove('xm-band-on');
      clearTimeout(tunePrefetch); document.removeEventListener('visibilitychange', tuneHidden);
      document.removeEventListener('pointerdown', tuneWake, true); document.removeEventListener('keydown', tuneWake, true);
      tuneOff(); if (tune.ac) { var ac = tune.ac; setTimeout(function () { ac.close(); }, 800); }
    },
    frame: function (ctx, dt, w, h) {
      t += dt; T += dt;
      place(w, h);
      story(ctx, dt);
      var tuneWant = ThemeDecor.soundOn && ThemeDecor.soundOn() && !document.hidden && !tune.failed;
      if (tuneWant) tuneOn(); else tuneOff();
      tapChip.classList.toggle('xm-tap-on', !!(tuneWant && tune.ac && tune.ac.state === 'suspended'));

      // speech: a line every few seconds, shown for a while, alternating
      if (sayLeft > 0) { sayLeft -= dt; if (sayLeft <= 0) say.classList.remove('sl-show'); }
      else if ((sayIn -= dt) <= 0) {
        say.textContent = LINES[line++ % LINES.length];
        say.classList.add('sl-show');
        sayLeft = 3.2; sayIn = 2.4;
      }

      // gifts only while the sleigh is in the sky
      if ((giftIn -= dt) <= 0) { if (!sleighEl.classList.contains('xm-away')) dropGift(h); giftIn = d.rand(0.9, 1.6); }
      for (var gi = gifts.length - 1; gi >= 0; gi--) {
        var g = gifts[gi];
        g.vy += 900 * dt; g.x += g.vx * dt; g.y += g.vy * dt; g.a += g.va * dt;
        if (g.y > g.floor) { g.y = g.floor; if (!g.bounced) { g.vy *= -0.4; g.vx *= 0.5; g.va *= 0.4; g.bounced = true; } else { g.vy = 0; g.vx *= 0.9; g.va = 0; g.life -= 1.2 * dt; } }
        if (g.life <= 0 || g.x > w + 40 || g.x < -40) { gifts.splice(gi, 1); continue; }
        drawGift(ctx, g);
      }
      ctx.fillStyle = '#fff'; ctx.strokeStyle = 'rgba(100,130,175,.55)'; ctx.lineWidth = 1; ctx.globalAlpha = 0.95;
      for (var j = 0; j < flakes.length; j++) {
        var f = flakes[j];
        f.y += (f.vy * dt) / h;
        if (f.y > 1.02) { f.y = -0.02; f.x = Math.random(); }
        var x = f.x * w + Math.sin(t * 0.9 + f.ph) * 14;
        ctx.beginPath(); ctx.arc(x, f.y * h, f.r, 0, 6.2832); ctx.fill(); ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  };
});
