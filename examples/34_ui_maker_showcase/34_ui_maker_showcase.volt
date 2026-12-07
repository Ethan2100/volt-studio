// A tour of the UI Maker panel's newer tricks: a background video, two
// holographic card backgrounds (iridescent shimmer + sci-fi glitch), an
// invisible-background button, and all four animation presets (float,
// pulse glow, steam rising, pour-fill) with all four triggers (loop,
// hover, click, scroll into view). This is the same kind of code the UI
// Maker panel's "Copy code" button would hand you - written out by hand
// here, with a comment over every piece, so you can see how each feature
// actually works and copy whichever part you want into your own game.
#html
## html, body { background: #0b0d12; margin: 0; min-height: 2200px; }

// --- 1) VIDEO -----------------------------------------------------------
// `video name = "file"` works just like `image`/`audio`: the real .mp4 is
// read off disk at compile time and packed straight into the finished page
// as a data: URI, so the game still works as one self-contained file. The
// UI Maker's own "Video" button does exactly this when you import a clip.
video bgLoop = "bgclip.mp4"

// bgLoop is a real <video> element (created by Volt's __video() runtime
// helper) that already plays muted, looping and automatically - we just
// have to style it and add it to the page. Full-bleed and dimmed behind
// everything else makes a nice "ambience" background, like the looped
// coffee-shop/lofi clips behind those cozy websites.
# bgLoop.style.cssText = "position:fixed;inset:0;width:100%;height:100%;object-fit:cover;z-index:-1;opacity:.45"; document.body.appendChild(bgLoop);

// --- 2) HOLOGRAPHIC BACKGROUNDS ------------------------------------------
// These two CSS classes are exactly what the UI Maker injects once into
// any compiled game that uses a holographic background (see
// volt-ui-holo-style in plugins/ui-maker/index.html) - copied here so this
// example doesn't depend on the panel. Pick "shimmer" for a soft
// iridescent sheen, or "glitch" for a scanline/hue-shift sci-fi card, the
// look used for things like eFootball's special-card promos.
## @keyframes voltHoloShimmer{0%{background-position:0% 50%}100%{background-position:200% 50%}}
## .holo-shimmer{background:linear-gradient(120deg,#ff6ec7,#ffd23f,#8bc5ff,#7cffcb,#ff6ec7);background-size:300% 300%;animation:voltHoloShimmer 3s linear infinite}
## @keyframes voltHoloGlitch{0%,92%,100%{transform:translate(0,0);filter:none}93%{transform:translate(-2px,1px);filter:hue-rotate(20deg)}95%{transform:translate(2px,-1px);filter:hue-rotate(-20deg)}97%{transform:translate(-1px,0);filter:hue-rotate(10deg)}}
## .holo-glitch{background:repeating-linear-gradient(0deg,rgba(0,255,255,.18) 0 2px,rgba(255,0,255,.12) 2px 4px,transparent 4px 6px),linear-gradient(135deg,rgba(0,255,255,.35),rgba(255,0,255,.35) 50%,rgba(0,255,255,.35));animation:voltHoloGlitch 2.6s steps(1) infinite}
## .card{position:absolute;box-sizing:border-box;display:flex;align-items:center;justify-content:center;color:#1b1600;font:700 16px system-ui;border-radius:10px}

# (() => { const v = document.createElement('div'); v.className = 'card holo-shimmer'; v.textContent = 'Shimmer card'; v.style.cssText = 'left:6%;top:10%;width:26%;height:16%'; document.body.appendChild(v); })();
# (() => { const v = document.createElement('div'); v.className = 'card holo-glitch'; v.textContent = 'Glitch card'; v.style.cssText = 'left:36%;top:10%;width:26%;height:16%'; document.body.appendChild(v); })();

// --- 3) INVISIBLE-BACKGROUND BUTTON --------------------------------------
// Just an ordinary button with background: transparent and no border - the
// "Invisible" button in the UI Maker's properties panel sets exactly this.
// Handy for a click-zone over an image or video with no visible button
// shape of its own (e.g. a big "tap to continue" area over the clip above).
# (() => { const v = document.createElement('button'); v.textContent = 'Invisible button (still clickable)'; v.style.cssText = 'left:66%;top:10%;width:28%;height:16%;position:absolute;box-sizing:border-box;background:transparent;color:#f2f4f8;border:1px dashed rgba(255,255,255,.35);border-radius:10px;cursor:pointer'; v.onclick = () => { v.textContent = 'Clicked!'; v.style.borderStyle = 'solid'; }; document.body.appendChild(v); })();

// --- 4) ANIMATION PRESETS + TRIGGERS -------------------------------------
// The four keyframe presets the UI Maker's "Animation" field offers. Each
// has three forms: ".anim-loop" (plays forever - the "automatically, in a
// loop" trigger), a bare ":hover" rule (plays once while the pointer is
// over it - the "while hovered" trigger), and ".anim-play" (plays once and
// holds - added by a click listener or an IntersectionObserver for the
// "once, on click" / "once, scrolled into view" triggers). Real class
// names in a UI-Maker-generated game are "volt-anim-*" - renamed "anim-*"
// here only so this file reads a little shorter.
## @keyframes animFloat{0%,100%{transform:translateY(0)}50%{transform:translateY(-8px)}}
## .anim-float.anim-loop{animation:animFloat 2.4s ease-in-out infinite}
## .anim-float:hover{animation:animFloat 2.4s ease-in-out 1}
## @keyframes animPulse{0%,100%{box-shadow:0 0 0 rgba(255,200,120,0)}50%{box-shadow:0 0 18px 4px rgba(255,200,120,.55)}}
## .anim-pulse.anim-loop{animation:animPulse 1.8s ease-in-out infinite}
## .anim-pulse.anim-play{animation:animPulse 1.8s ease-in-out 1}
## @keyframes animSteam{0%{opacity:0;transform:translateY(0)}20%{opacity:.5}100%{opacity:0;transform:translateY(-30px)}}
## .anim-steam{position:relative}
## .anim-steam::before{content:'';position:absolute;top:-6px;left:35%;width:30%;height:60%;background:radial-gradient(ellipse at center,rgba(255,255,255,.55),transparent 70%);filter:blur(4px);opacity:0}
## .anim-steam.anim-loop::before{animation:animSteam 3s ease-in infinite}
## @keyframes animPour{0%{height:0}100%{height:82%}}
## .anim-pour{position:relative;overflow:hidden}
## .anim-pour::before{content:'';position:absolute;left:0;right:0;bottom:0;height:0;background:linear-gradient(#6f4425,#4a2d18)}
## .anim-pour.anim-play::before{animation:animPour 1.4s ease-out 1 forwards}

// Float: trigger = "automatically, in a loop" - so .anim-loop is in its
// class list from the start (that's what actually starts the keyframes;
// ".anim-float" alone only defines what they'd look like), and it bobs
// the moment the game opens.
# (() => { const v = document.createElement('div'); v.className = 'card anim-float anim-loop'; v.style.background = '#2a3444'; v.textContent = 'Floats forever'; v.style.cssText += ';left:6%;top:34%;width:20%;height:16%'; document.body.appendChild(v); })();

// Pulse glow: trigger = "once, when clicked" - no .anim-play class to
// start with, so it sits still until clicked; the listener removes then
// re-adds the class (with a forced reflow between) so it replays every time.
# (() => { const v = document.createElement('div'); v.className = 'card anim-pulse'; v.style.background = '#2a3444'; v.textContent = 'Click me to pulse'; v.style.cssText += ';left:28%;top:34%;width:20%;height:16%;cursor:pointer'; v.addEventListener('click', () => { v.classList.remove('anim-play'); void v.offsetWidth; v.classList.add('anim-play'); }); document.body.appendChild(v); })();

// Steam rising: trigger = "automatically, in a loop" again - good for
// ambience, e.g. steam over a coffee cup that never needs a reason to play.
# (() => { const v = document.createElement('div'); v.className = 'card anim-steam anim-loop'; v.style.background = '#2a3444'; v.textContent = 'Steam (loops)'; v.style.cssText += ';left:50%;top:34%;width:20%;height:16%'; document.body.appendChild(v); })();

// Pour / fill: trigger = "once, scrolled into view" here - an
// IntersectionObserver watches the element and adds .anim-play (plays the
// fill once, then holds at ~82% full) the moment it scrolls on screen. This
// is the generic "coffee being poured into a cup" effect - swap the two
// colours in the ## .anim-pour::before rule above for any other liquid.
// It's placed well down the page (top: 1400px, in real pixels rather than
// a % of the viewport) so it genuinely starts off-screen and you have to
// scroll to it, the way a real landing-page reveal would work.
# (() => { const v = document.createElement('div'); v.className = 'card anim-pour'; v.style.cssText = 'position:absolute;box-sizing:border-box;left:10%;top:1400px;width:20%;height:150px;color:#f2f4f8'; v.textContent = 'Scroll to pour'; new IntersectionObserver((en, ob) => { if (en[0].isIntersecting) { v.classList.add('anim-play'); ob.disconnect(); } }, { threshold: 0.3 }).observe(v); document.body.appendChild(v); })();
# (() => { const v = document.createElement('div'); v.style.cssText = 'position:absolute;left:5%;top:1200px;color:#93a1b5;font:14px system-ui'; v.textContent = 'Keep scrolling down - the card below fills only once it comes into view.'; document.body.appendChild(v); })();
